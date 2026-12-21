use axum::{
    Router,
    body::Body,
    extract::{ConnectInfo, DefaultBodyLimit, Request, State},
    handler::Handler,
    http::{
        StatusCode,
        header::{ALLOW, CONTENT_TYPE},
    },
    middleware::{self, Next},
    response::{IntoResponse, Response},
    routing::{MethodRouter, any, delete, get, post, put},
};
use hyper_util::{
    rt::{TokioIo, TokioTimer},
    server::graceful::GracefulShutdown,
};
use std::{io, sync::Arc, time::Duration};
use tokio::{net::TcpListener, time::timeout};
use tower_http::timeout::RequestBodyTimeoutLayer;
use tower_service::Service as _;

use nyanbin::{
    AppState,
    config::Config,
    cors, csp,
    error::ApiError,
    frontend::Frontend,
    note,
    rate_limit::{self, Operation},
    status,
    store::Store,
};

/// Every request body but a commit's is a few dozen bytes of JSON.
const SMALL_BODY_LIMIT: usize = 16 * 1024;
/// How long a client may take to send a request's headers. hyper also
/// starts this clock while a keep-alive connection waits for its next
/// request, so it bounds idle connections too.
const HEADER_READ_TIMEOUT: Duration = Duration::from_secs(30);
/// Longest pause allowed between chunks of a request body.
const BODY_IDLE_TIMEOUT: Duration = Duration::from_secs(30);
/// How long shutdown waits for in-flight requests. `docker stop` sends
/// SIGKILL after ten seconds.
const SHUTDOWN_GRACE: Duration = Duration::from_secs(9);
/// Bound on one storage-ledger maintenance pass.
const MAINTENANCE_TIMEOUT: Duration = Duration::from_secs(300);

#[tokio::main]
async fn main() {
    if let Err(message) = run().await {
        eprintln!("nyanbin backend failed: {message}");
        std::process::exit(1);
    }
}

async fn run() -> Result<(), String> {
    let config = Config::from_env()?;
    let store = Store::connect(&config).await?;
    store
        .ping()
        .await
        .map_err(|_| "Valkey readiness check failed".to_string())?;
    warn_on_memory_headroom(&config, &store).await;
    let frontend = load_frontend(&config)?;
    let body_limit = config.http_body_limit();
    let listen_addr = config.listen_addr;
    let state = Arc::new(AppState {
        config,
        store,
        frontend,
    });
    spawn_meter_resync(state.clone());

    let commit = put(note::commit.layer(DefaultBodyLimit::max(body_limit)));
    let limited = |operation, route: MethodRouter<Arc<AppState>>| {
        let limit = (state.clone(), operation);
        route.route_layer(middleware::from_fn_with_state(limit, rate_limit::enforce))
    };
    let api = Router::new()
        .route("/live", get(status::live))
        .route("/ready", get(status::ready))
        .route("/status", get(status::get_status))
        .route("/openapi.json", get(status::openapi))
        .route(
            "/notes/reserve",
            limited(Operation::Reserve, post(note::reserve)),
        )
        .route(
            "/notes/{id}",
            limited(Operation::Commit, commit)
                .merge(limited(Operation::Info, get(note::info)))
                .merge(limited(Operation::Delete, delete(note::delete_note))),
        )
        .route(
            "/notes/{id}/reveal",
            limited(Operation::Reveal, post(note::reveal)),
        )
        .route(
            "/notes/{id}/short",
            limited(Operation::ShortCreate, post(note::create_short)),
        )
        .route(
            "/short/{code}",
            limited(Operation::ShortResolve, get(note::resolve_short)),
        )
        .fallback(api_not_found);

    let app = Router::new()
        .nest("/api", api)
        // `nest` leaves this one path to the web app.
        .route("/api/", any(api_not_found))
        .fallback(serve_frontend)
        // Commit raises its own limit to the envelope maximum.
        .layer(DefaultBodyLimit::max(SMALL_BODY_LIMIT))
        .layer(RequestBodyTimeoutLayer::new(BODY_IDLE_TIMEOUT))
        .layer(middleware::from_fn(normalize_api_errors))
        .layer(middleware::from_fn_with_state(state.clone(), cors::cors))
        .layer(middleware::from_fn(csp::security_headers))
        .with_state(state);

    let listener = TcpListener::bind(listen_addr)
        .await
        .map_err(|error| format!("could not bind listener: {error}"))?;
    println!(
        "nyanbin listening on {}",
        listener
            .local_addr()
            .map_err(|error| format!("could not inspect listener: {error}"))?
    );
    serve(listener, app).await;
    Ok(())
}

/// Serves HTTP/1.1 the way `axum::serve` does, plus what it cannot be told
/// to do: run hyper's timers, so a client that is slow to send headers or
/// sits idle cannot hold a connection forever, and stop waiting for
/// in-flight requests once the shutdown grace period is over.
async fn serve(listener: TcpListener, app: Router) {
    let mut http = hyper::server::conn::http1::Builder::new();
    http.timer(TokioTimer::new())
        .header_read_timeout(HEADER_READ_TIMEOUT);
    let graceful = GracefulShutdown::new();
    let shutdown = shutdown_signal();
    tokio::pin!(shutdown);
    loop {
        let (stream, remote) = tokio::select! {
            accepted = listener.accept() => match accepted {
                Ok(connection) => connection,
                // A connection that failed on its own needs no pause; anything
                // else, such as running out of file descriptors, gets one.
                Err(error) => {
                    if !is_connection_error(&error) {
                        tokio::time::sleep(Duration::from_secs(1)).await;
                    }
                    continue;
                }
            },
            () = &mut shutdown => break,
        };
        // Responses are written whole; Nagle's algorithm would only delay them.
        let _ = stream.set_nodelay(true);
        let router = app.clone();
        let service = hyper::service::service_fn(
            move |mut request: hyper::Request<hyper::body::Incoming>| {
                request.extensions_mut().insert(ConnectInfo(remote));
                router.clone().call(request)
            },
        );
        let connection = graceful.watch(http.serve_connection(TokioIo::new(stream), service));
        tokio::spawn(async move {
            // A client that goes away mid-request is not worth reporting.
            let _ = connection.await;
        });
    }
    drop(listener);
    let _ = timeout(SHUTDOWN_GRACE, graceful.shutdown()).await;
}

fn is_connection_error(error: &io::Error) -> bool {
    matches!(
        error.kind(),
        io::ErrorKind::ConnectionRefused
            | io::ErrorKind::ConnectionAborted
            | io::ErrorKind::ConnectionReset
    )
}

fn load_frontend(config: &Config) -> Result<Frontend, String> {
    let root = config.frontend_path.display();
    let frontend = Frontend::load(&config.frontend_path)
        .map_err(|error| format!("could not read the web app in {root}: {error}"))?;
    if !frontend.has_shell() {
        eprintln!("warning: no index.html in {root}; only the API is served");
    }
    Ok(frontend)
}

/// The budget is compared with an estimate of the memory notes take.
/// Counters, reservations, and allocator slack need room besides, or
/// Valkey's noeviction limit refuses writes before the brownout begins.
async fn warn_on_memory_headroom(config: &Config, store: &Store) {
    let budget = config.storage_budget_bytes;
    if budget == 0 {
        return;
    }
    match store.max_memory().await {
        Some(0) => eprintln!(
            "warning: Valkey has no maxmemory limit; set one, with maxmemory-policy noeviction, so a full instance refuses writes instead of growing until the host runs out of memory"
        ),
        Some(limit) if budget > limit / 10 * 9 => eprintln!(
            "warning: NYANBIN_STORAGE_BUDGET_BYTES ({budget}) is over 90% of Valkey maxmemory ({limit}); keep it near 80% so counters and reservations still fit"
        ),
        _ => {}
    }
}

/// Resolves on SIGTERM or SIGINT. The container runs this binary as PID 1,
/// where a signal without an installed handler is ignored: without this,
/// `docker stop` waits out its whole grace period and then kills in-flight
/// requests with SIGKILL.
async fn shutdown_signal() {
    let interrupt = async {
        if tokio::signal::ctrl_c().await.is_err() {
            std::future::pending::<()>().await;
        }
    };
    #[cfg(unix)]
    let terminate = async {
        use tokio::signal::unix::{SignalKind, signal};
        match signal(SignalKind::terminate()) {
            Ok(mut stream) => {
                stream.recv().await;
            }
            Err(_) => std::future::pending::<()>().await,
        }
    };
    #[cfg(not(unix))]
    let terminate = std::future::pending::<()>();
    tokio::select! {
        () = interrupt => {}
        () = terminate => {}
    }
}

async fn serve_frontend(State(state): State<Arc<AppState>>, request: Request<Body>) -> Response {
    let path = request.uri().path();
    state
        .frontend
        .respond(request.method(), path, request.headers())
}

/// Keeps the storage ledger in step with the stored notes. Expired notes are
/// already released on every commit, so this only repairs what drifted.
/// Skipped when the budget is disabled.
fn spawn_meter_resync(state: Arc<AppState>) {
    if state.config.storage_budget_bytes == 0 {
        return;
    }
    tokio::spawn(async move {
        let mut ticker = tokio::time::interval(state.config.meter_resync_interval);
        ticker.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
        // At startup, a full pass: it enters notes the ledger is missing and
        // re-measures the rest. It is repeated until it succeeds once.
        // Errors are tolerated and never logged; the next tick retries.
        loop {
            // The first tick fires immediately.
            ticker.tick().await;
            let pass = timeout(MAINTENANCE_TIMEOUT, state.store.resync_meter());
            if matches!(pass.await, Ok(Ok(_))) {
                break;
            }
        }
        // From then on, each pass re-sums the meter from the ledger.
        loop {
            ticker.tick().await;
            let _ = timeout(MAINTENANCE_TIMEOUT, state.store.recount_meter()).await;
        }
    });
}

async fn api_not_found() -> ApiError {
    ApiError::new(
        StatusCode::NOT_FOUND,
        "route_not_found",
        "API route not found",
    )
}

async fn normalize_api_errors(request: Request<Body>, next: Next) -> Response {
    let is_api = request.uri().path().starts_with("/api/") || request.uri().path() == "/api";
    let response = next.run(request).await;
    if !is_api || !response.status().is_client_error() && !response.status().is_server_error() {
        return response;
    }
    let is_json = response
        .headers()
        .get(CONTENT_TYPE)
        .and_then(|value| value.to_str().ok())
        .is_some_and(|value| value.starts_with("application/json"));
    if is_json {
        return response;
    }
    let status = response.status();
    let (code, message) = match status {
        StatusCode::METHOD_NOT_ALLOWED => ("method_not_allowed", "Method not allowed"),
        StatusCode::PAYLOAD_TOO_LARGE => ("payload_too_large", "Request body is too large"),
        StatusCode::NOT_FOUND => ("route_not_found", "API route not found"),
        _ => ("invalid_request", "Request could not be processed"),
    };
    let mut normalized = ApiError::new(status, code, message).into_response();
    // RFC 9110 requires a 405 to name the methods the route does allow.
    if let Some(allow) = response.headers().get(ALLOW) {
        normalized.headers_mut().insert(ALLOW, allow.clone());
    }
    normalized
}

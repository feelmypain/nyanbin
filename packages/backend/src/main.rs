use axum::{
    Router,
    body::Body,
    extract::{ConnectInfo, DefaultBodyLimit, Request, State},
    handler::Handler,
    http::StatusCode,
    middleware::{from_fn, from_fn_with_state, map_response},
    response::Response,
    routing::{MethodRouter, any, delete, get, post, put},
};
use hyper_util::{
    rt::{TokioIo, TokioTimer},
    server::graceful::GracefulShutdown,
};
use std::{io, sync::Arc, time::Duration};
use tokio::{
    net::TcpListener,
    time::{sleep, timeout},
};
use tower_service::Service as _;

use nyanbin::{
    AppState,
    body::finish_request,
    config::Config,
    cors, csp,
    error::ApiError,
    frontend::Frontend,
    note,
    rate_limit::{self, Operation},
    status,
    store::Store,
    stream::ClientStream,
};

/// Every request body but a commit's is a few dozen bytes of JSON.
const SMALL_BODY_LIMIT: usize = 16 * 1024;
/// How long a client may take to send a request's headers. hyper also
/// starts this clock while a keep-alive connection waits for its next
/// request, so it bounds idle connections too.
const HEADER_READ_TIMEOUT: Duration = Duration::from_secs(30);
/// How long shutdown waits for in-flight requests. `docker stop` sends
/// SIGKILL after ten seconds.
const SHUTDOWN_GRACE: Duration = Duration::from_secs(9);
/// Bound on one storage-ledger maintenance pass.
const MAINTENANCE_TIMEOUT: Duration = Duration::from_secs(300);
/// How soon a first pass that failed is repeated. Each further failure
/// doubles the pause, up to the normal interval.
const FIRST_RETRY: Duration = Duration::from_secs(5);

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
    for warning in config.warnings() {
        eprintln!("warning: {warning}");
    }
    warn_on_memory_headroom(&config, &store).await;
    let frontend = load_frontend(&config);
    let body_limit = config.http_body_limit();
    let listen_addr = config.listen_addr;
    let state = Arc::new(AppState {
        config,
        store,
        frontend,
    });
    // The ledger only serves the storage guard.
    if state.config.storage_budget_bytes != 0 {
        tokio::spawn(keep_ledger(state.clone()));
    }

    let commit = put(note::commit.layer(DefaultBodyLimit::max(body_limit)));
    let limited = |operation, route: MethodRouter<Arc<AppState>>| {
        let limit = (state.clone(), operation);
        route.route_layer(from_fn_with_state(limit, rate_limit::enforce))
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
        .fallback(api_not_found)
        .method_not_allowed_fallback(method_not_allowed)
        // Commit raises its own limit to the envelope maximum.
        .layer(DefaultBodyLimit::max(SMALL_BODY_LIMIT));

    let app = Router::new()
        .nest("/api", api)
        // `nest` leaves this one path to the web app.
        .route("/api/", any(api_not_found))
        // Up to here, layers are for the API alone.
        .layer(from_fn_with_state(state.clone(), cors::cors))
        .layer(map_response(csp::never_store))
        .fallback(serve_frontend)
        .layer(map_response(csp::security_headers))
        .layer(from_fn(finish_request))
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
                        sleep(Duration::from_secs(1)).await;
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
        let stream = TokioIo::new(ClientStream::new(stream));
        let connection = graceful.watch(http.serve_connection(stream, service));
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

fn load_frontend(config: &Config) -> Frontend {
    let (frontend, left_out) = Frontend::load(&config.frontend_path);
    for file in left_out {
        eprintln!("warning: left out of the web app: {file}");
    }
    if !frontend.has_shell() {
        let root = config.frontend_path.display();
        eprintln!("warning: no index.html in {root}; only the API is served");
    }
    frontend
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

/// Where the storage ledger stands with this server.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Ledger {
    /// No full pass has succeeded since the start, so notes may be missing
    /// from it. The next try, should this one fail, comes after the pause.
    Unmeasured { pause: Duration },
    /// It holds every note. Each change to a note keeps it that way, and
    /// what may drift is only the total.
    Measured,
}

impl Ledger {
    /// The state after a pass, and how long to wait for the next one.
    fn after(self, succeeded: bool, interval: Duration) -> (Self, Duration) {
        match self {
            Self::Unmeasured { pause } if !succeeded => {
                let pause = pause.min(interval);
                (Self::Unmeasured { pause: pause * 2 }, pause)
            }
            _ => (Self::Measured, interval),
        }
    }
}

/// Keeps the storage ledger in step with the stored notes. Expired notes are
/// already released on every commit, so this only repairs what drifted.
async fn keep_ledger(state: Arc<AppState>) {
    let first = Ledger::Unmeasured { pause: FIRST_RETRY };
    let mut ledger = first;
    loop {
        let store = &state.store;
        let pass = async {
            match ledger {
                // Unless Valkey has lost its data since, or a resync by hand
                // broke off.
                Ledger::Measured if store.is_measured().await? => store.recount_meter().await,
                // Enters notes the ledger is missing and re-measures the rest.
                _ => store.resync_meter().await,
            }
        };
        let succeeded = matches!(timeout(MAINTENANCE_TIMEOUT, pass).await, Ok(Ok(_)));
        if ledger == first && !succeeded {
            eprintln!(
                "warning: could not measure the stored notes; until a retry succeeds, the storage guard may count too few of them (see storage_measured in nyanbin-admin stats)"
            );
        }
        let (next, pause) = ledger.after(succeeded, state.config.meter_resync_interval);
        ledger = next;
        sleep(pause).await;
    }
}

async fn api_not_found() -> ApiError {
    ApiError::new(
        StatusCode::NOT_FOUND,
        "route_not_found",
        "API route not found",
    )
}

/// The router adds the `Allow` header that RFC 9110 asks for.
async fn method_not_allowed() -> ApiError {
    ApiError::new(
        StatusCode::METHOD_NOT_ALLOWED,
        "method_not_allowed",
        "Method not allowed",
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_failed_first_pass_is_repeated_soon_and_then_less_often() {
        let interval = Duration::from_secs(60);
        let mut ledger = Ledger::Unmeasured { pause: FIRST_RETRY };
        let mut pauses = Vec::new();
        for _ in 0..100 {
            let (next, pause) = ledger.after(false, interval);
            ledger = next;
            pauses.push(pause.as_secs());
        }
        assert_eq!(pauses[..6], [5, 10, 20, 40, 60, 60]);
        assert_eq!(pauses[99], 60);
        assert_eq!(ledger.after(true, interval), (Ledger::Measured, interval));
    }

    #[test]
    fn a_measured_ledger_stays_measured_when_a_recount_fails() {
        let interval = Duration::from_secs(60);
        let measured = Ledger::Measured;
        assert_eq!(measured.after(false, interval), (measured, interval));
    }
}

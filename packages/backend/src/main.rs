use axum::{
    Router,
    body::Body,
    extract::{ConnectInfo, DefaultBodyLimit, Request, State},
    handler::Handler,
    http::{
        Extensions, HeaderMap, HeaderValue, Method, StatusCode, Uri, Version,
        header::{ALLOW, CACHE_CONTROL, CONTENT_TYPE},
    },
    middleware::{self, Next},
    response::{IntoResponse, Response},
    routing::{get, post, put},
};
use hyper_util::{
    rt::{TokioIo, TokioTimer},
    server::graceful::GracefulShutdown,
};
use std::{io, path::Path, sync::Arc, time::Duration};
use tokio::{net::TcpListener, time::timeout};
use tower_http::{
    compression::{
        CompressionLayer, Predicate,
        predicate::{NotForContentType, SizeAbove},
    },
    services::ServeDir,
    timeout::RequestBodyTimeoutLayer,
};
use tower_service::Service as _;

use nyanbin::{
    AppState, config::Config, cors, csp, error::ApiError, health, note, status, store::Store,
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
    let store = Store::connect(
        &config.redis_url,
        config.redis_prefix.clone(),
        config.redis_timeout,
    )
    .await?;
    store
        .ping()
        .await
        .map_err(|_| "Valkey readiness check failed".to_string())?;
    warn_on_memory_headroom(&config, &store).await;
    let body_limit = config.http_body_limit();
    let listen_addr = config.listen_addr;
    let state = Arc::new(AppState { config, store });
    spawn_meter_resync(state.clone());

    let notes = Router::new()
        .route(
            "/reserve",
            post(note::reserve).route_layer(middleware::from_fn_with_state(
                state.clone(),
                note::write_rate_limit,
            )),
        )
        .route(
            "/{id}",
            put(note::commit.layer(DefaultBodyLimit::max(body_limit)))
                .get(note::info)
                .delete(note::delete_note)
                .route_layer(middleware::from_fn_with_state(
                    state.clone(),
                    note::note_rate_limit,
                )),
        )
        .route(
            "/{id}/reveal",
            // An envelope is base64 of ciphertext. Compression can only win
            // back part of the base64 overhead, and it would run over
            // megabytes on every reveal.
            post(note::reveal)
                .route_layer(middleware::from_fn_with_state(
                    state.clone(),
                    note::reveal_rate_limit,
                ))
                .route_layer(middleware::map_response(uncompressed)),
        )
        .route(
            "/{id}/short",
            post(note::create_short).route_layer(middleware::from_fn_with_state(
                state.clone(),
                note::short_rate_limit,
            )),
        );
    let api = Router::new()
        .nest("/notes", notes)
        .route("/live", get(health::live))
        .route("/ready", get(health::ready))
        .route("/status", get(status::get_status))
        .route("/openapi.json", get(status::openapi))
        .route(
            "/short/{code}",
            get(note::resolve_short).route_layer(middleware::from_fn_with_state(
                state.clone(),
                note::short_rate_limit,
            )),
        )
        .fallback(api_not_found);

    let app = Router::new()
        .nest("/api", api)
        .fallback(serve_frontend)
        // Commit raises its own limit to the envelope maximum.
        .layer(DefaultBodyLimit::max(SMALL_BODY_LIMIT))
        .layer(RequestBodyTimeoutLayer::new(BODY_IDLE_TIMEOUT))
        .layer(
            CompressionLayer::new()
                .br(true)
                .deflate(true)
                .gzip(true)
                .zstd(true)
                .compress_when(compression_predicate()),
        )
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

/// tower-http's default predicate with a higher floor: a response under
/// 1 KiB gains little from compression. Fonts are left alone, since WOFF and
/// WOFF2 are compressed already, and so is anything marked `Uncompressed`.
fn compression_predicate() -> impl Predicate {
    SizeAbove::new(1024)
        .and(NotForContentType::GRPC)
        .and(NotForContentType::IMAGES)
        .and(NotForContentType::SSE)
        .and(NotForContentType::const_new("font/woff"))
        .and(compressible)
}

/// Response marker: the compression layer passes such a response through.
#[derive(Clone, Copy)]
struct Uncompressed;

async fn uncompressed(mut response: Response) -> Response {
    response.extensions_mut().insert(Uncompressed);
    response
}

fn compressible(_: StatusCode, _: Version, _: &HeaderMap, extensions: &Extensions) -> bool {
    extensions.get::<Uncompressed>().is_none()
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

/// Serves the static frontend. Content-hashed build output is cacheable
/// forever; everything else must revalidate, so a deploy can never pair a
/// heuristically cached shell with chunks that no longer exist.
async fn serve_frontend(State(state): State<Arc<AppState>>, request: Request<Body>) -> Response {
    let immutable = request.uri().path().starts_with("/_app/immutable/");
    let mut response = resolve_frontend(&state.config.frontend_path, request).await;
    if response.status().is_success() || response.status() == StatusCode::NOT_MODIFIED {
        let policy = if immutable {
            "public, max-age=31536000, immutable"
        } else {
            "no-cache"
        };
        response
            .headers_mut()
            .insert(CACHE_CONTROL, HeaderValue::from_static(policy));
    }
    response
}

/// Static frontend resolution: exact file, then the SvelteKit-prerendered
/// `{path}.html` for extensionless routes, then the SPA shell at 200 so
/// client-side routes (`/note/{id}`) hydrate instead of surfacing a 404.
async fn resolve_frontend(root: &Path, request: Request<Body>) -> Response {
    let method = request.method().clone();
    let headers = request.headers().clone();
    let path = request.uri().path().trim_end_matches('/').to_owned();
    if let Some(exact) = try_static(root, request).await {
        return exact;
    }
    // A missing build asset is a real 404: the shell would hand HTML to a
    // script, style, or font request.
    if path.starts_with("/_app/") {
        return StatusCode::NOT_FOUND.into_response();
    }
    let last_segment = path.rsplit('/').next().unwrap_or("");
    if !path.is_empty() && !last_segment.is_empty() && !last_segment.contains('.') {
        // Delegate to ServeDir again so its path sanitization applies.
        if let Ok(uri) = Uri::try_from(format!("{path}.html")) {
            if let Some(page) = try_static(root, request_for(&method, &headers, uri)).await {
                return page;
            }
        }
    }
    let shell = request_for(&method, &headers, Uri::from_static("/index.html"));
    try_static(root, shell)
        .await
        .unwrap_or_else(|| StatusCode::NOT_FOUND.into_response())
}

/// The same request for another file. Its headers carry over, so pages and
/// the shell are served precompressed and revalidate to 304 like any file.
fn request_for(method: &Method, headers: &HeaderMap, uri: Uri) -> Request<Body> {
    let mut request = Request::new(Body::empty());
    *request.method_mut() = method.clone();
    *request.uri_mut() = uri;
    *request.headers_mut() = headers.clone();
    request
}

/// Runs one request through `ServeDir`, returning `None` on 404 so callers
/// can chain fallbacks. Filesystem failures surface as 500 rather than
/// falling through to a misleading page. The build writes `.br` and `.gz`
/// next to each compressible file, served when the client accepts them, so
/// nothing is compressed per request.
async fn try_static(root: &Path, request: Request<Body>) -> Option<Response> {
    let mut files = ServeDir::new(root).precompressed_br().precompressed_gzip();
    let response = match files.try_call(request).await {
        Ok(response) => response.map(Body::new),
        Err(_) => return Some(StatusCode::INTERNAL_SERVER_ERROR.into_response()),
    };
    (response.status() != StatusCode::NOT_FOUND).then_some(response)
}

/// Keeps the storage ledger in step with the stored notes. Expired notes are
/// already released on every commit. The first pass, at startup, is the full
/// one: it enters notes the ledger is missing and re-measures the rest, and
/// it repeats until it succeeds once. After that each pass only repairs a
/// meter that drifted. Skipped when the budget is disabled.
fn spawn_meter_resync(state: Arc<AppState>) {
    if state.config.storage_budget_bytes == 0 {
        return;
    }
    let interval = state.config.meter_resync_interval;
    tokio::spawn(async move {
        let mut ticker = tokio::time::interval(interval);
        ticker.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
        let mut measured = false;
        loop {
            // The first tick fires immediately.
            ticker.tick().await;
            // Errors are tolerated; the next tick retries. Never log details.
            if measured {
                let _ = timeout(MAINTENANCE_TIMEOUT, state.store.recount_meter()).await;
            } else {
                let pass = timeout(MAINTENANCE_TIMEOUT, state.store.resync_meter()).await;
                measured = matches!(pass, Ok(Ok(_)));
            }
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
    match response.status() {
        StatusCode::METHOD_NOT_ALLOWED => {
            let mut normalized = ApiError::new(
                StatusCode::METHOD_NOT_ALLOWED,
                "method_not_allowed",
                "Method not allowed",
            )
            .into_response();
            // RFC 9110 requires the methods the route does allow.
            if let Some(allow) = response.headers().get(ALLOW) {
                normalized.headers_mut().insert(ALLOW, allow.clone());
            }
            normalized
        }
        StatusCode::PAYLOAD_TOO_LARGE => ApiError::new(
            StatusCode::PAYLOAD_TOO_LARGE,
            "payload_too_large",
            "Request body is too large",
        )
        .into_response(),
        StatusCode::NOT_FOUND => ApiError::new(
            StatusCode::NOT_FOUND,
            "route_not_found",
            "API route not found",
        )
        .into_response(),
        _ => ApiError::new(
            response.status(),
            "invalid_request",
            "Request could not be processed",
        )
        .into_response(),
    }
}

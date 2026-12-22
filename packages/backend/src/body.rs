//! Request bodies, and what happens to one that its answer did not wait for.
//!
//! An answer can be ready while its request is still arriving. The limiter,
//! for one, never looks at a body. If the server answered at once and closed
//! the connection, a client that is still sending would see it break and
//! never read the answer.

use axum::{
    BoxError,
    body::{Body, Bytes, HttpBody},
    extract::Request,
    http::{
        HeaderValue,
        header::{CONNECTION, EXPECT},
    },
    middleware::Next,
    response::Response,
};
use hyper::body::{Frame, SizeHint};
use std::{
    future::poll_fn,
    pin::Pin,
    sync::{Arc, Mutex, MutexGuard, PoisonError},
    task::{Context, Poll, ready},
    time::Duration,
};
use tokio::time::Instant;

use crate::{rate_limit::SLOWEST_UPLOAD, stream::Patience};

/// How long a client may pause while it sends a body.
const LONGEST_PAUSE: Duration = Duration::from_secs(30);
/// The most that is read of a body only to throw it away. The largest upload
/// that any setting allows, 16 MiB in base64, fits.
const MOST_DISCARDED: u64 = 24 << 20;

/// How far a request body has come.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Progress {
    /// The client asked whether to send it (`Expect: 100-continue`). hyper
    /// says yes as soon as somebody wants to read it.
    OnHold,
    /// The client is sending it, and some may be left to read.
    Unread,
    /// All of it has been read.
    Read,
    /// It will not arrive in full: the client stalled or broke off.
    Abandoned,
}

struct RequestBody {
    body: Body,
    progress: Progress,
    patience: Patience,
}

type Piece = Option<Result<Frame<Bytes>, BoxError>>;

impl RequestBody {
    fn poll_piece(&mut self, context: &mut Context<'_>) -> Poll<Piece> {
        if self.progress == Progress::OnHold {
            self.progress = Progress::Unread;
        }
        let piece = Pin::new(&mut self.body).poll_frame(context);
        let piece = match ready!(self.patience.watch(context, piece)) {
            Ok(piece) => piece.map(|piece| piece.map_err(BoxError::from)),
            Err(stalled) => Some(Err(stalled.into())),
        };
        match piece {
            Some(Ok(_)) => {}
            Some(Err(_)) => self.progress = Progress::Abandoned,
            None => self.progress = Progress::Read,
        }
        Poll::Ready(piece)
    }

    /// Reads what is left and throws it away. True when that leaves the
    /// connection ready for another request.
    async fn discard_rest(&mut self) -> bool {
        let start = Instant::now();
        let mut discarded = 0;
        // The hint is what a client that announced a length has yet to send,
        // so a body that is too long costs nothing. A client that was refused
        // cannot hold on to its connection by sending a byte now and then.
        while self.progress == Progress::Unread
            && discarded + self.body.size_hint().lower() <= MOST_DISCARDED
            && start.elapsed() < LONGEST_PAUSE + Duration::from_secs(discarded / SLOWEST_UPLOAD)
        {
            if let Some(Ok(piece)) = poll_fn(|context| self.poll_piece(context)).await {
                discarded += piece.data_ref().map_or(0, |data| data.len() as u64);
            }
        }
        self.progress == Progress::Read
    }
}

/// The body as the handler gets it. `finish_request` holds it as well, for
/// what the handler leaves.
struct Shared(Arc<Mutex<RequestBody>>);

impl Shared {
    fn lock(&self) -> MutexGuard<'_, RequestBody> {
        self.0.lock().unwrap_or_else(PoisonError::into_inner)
    }
}

impl HttpBody for Shared {
    type Data = Bytes;
    type Error = BoxError;

    fn poll_frame(self: Pin<&mut Self>, context: &mut Context<'_>) -> Poll<Piece> {
        self.lock().poll_piece(context)
    }

    fn is_end_stream(&self) -> bool {
        self.lock().body.is_end_stream()
    }

    fn size_hint(&self) -> SizeHint {
        self.lock().body.size_hint()
    }
}

/// Middleware that holds an answer back until its request has arrived. When
/// that is not worth the wait, the answer says that the connection ends.
pub async fn finish_request(request: Request, next: Next) -> Response {
    if request.body().is_end_stream() {
        return next.run(request).await;
    }
    let expects = request.headers().get(EXPECT).map(HeaderValue::as_bytes);
    let progress = if expects.is_some_and(|value| value.eq_ignore_ascii_case(b"100-continue")) {
        Progress::OnHold
    } else {
        Progress::Unread
    };
    let (head, body) = request.into_parts();
    let body = Arc::new(Mutex::new(RequestBody {
        body,
        progress,
        patience: Patience::new(LONGEST_PAUSE),
    }));
    let request = Request::from_parts(head, Body::new(Shared(body.clone())));
    let mut response = next.run(request).await;
    // The handler is done, so this is the only hold left.
    let rest = Arc::into_inner(body).and_then(|rest| rest.into_inner().ok());
    let finished = match rest {
        Some(mut rest) => rest.discard_rest().await,
        None => false,
    };
    if !finished {
        let close = HeaderValue::from_static("close");
        response.headers_mut().insert(CONNECTION, close);
    }
    response
}

#[cfg(test)]
mod tests {
    use super::*;
    use axum::{
        Json, Router,
        body::to_bytes,
        extract::rejection::JsonRejection,
        http::{StatusCode, header::CONTENT_TYPE},
        middleware::from_fn,
        routing::post,
    };
    use serde_json::Value;
    use std::sync::atomic::{AtomicUsize, Ordering};
    use tokio::time::{Sleep, sleep};
    use tower_service::Service as _;

    use crate::error::ApiError;

    const MEBIBYTE: Bytes = Bytes::from_static(&[b' '; 1 << 20]);

    /// A body that arrives piece by piece, then ends or stalls.
    struct Upload {
        pieces: Vec<Bytes>,
        announced: bool,
        stalls: bool,
        read: Arc<AtomicUsize>,
        /// Time before each piece, and what is left of it.
        pace: Duration,
        next: Option<Pin<Box<Sleep>>>,
    }

    impl HttpBody for Upload {
        type Data = Bytes;
        type Error = BoxError;

        fn poll_frame(mut self: Pin<&mut Self>, context: &mut Context<'_>) -> Poll<Piece> {
            if !self.pace.is_zero() {
                let pace = self.pace;
                let next = self.next.get_or_insert_with(|| Box::pin(sleep(pace)));
                ready!(next.as_mut().poll(context));
                self.next = None;
            }
            match self.pieces.pop() {
                Some(piece) => {
                    self.read.fetch_add(1, Ordering::Relaxed);
                    Poll::Ready(Some(Ok(Frame::data(piece))))
                }
                None if self.stalls => Poll::Pending,
                None => Poll::Ready(None),
            }
        }

        fn size_hint(&self) -> SizeHint {
            let left = self.pieces.iter().map(|piece| piece.len() as u64).sum();
            match self.announced {
                true => SizeHint::with_exact(left),
                false => SizeHint::default(),
            }
        }
    }

    #[derive(Debug, PartialEq, Eq)]
    struct Outcome {
        status: StatusCode,
        ends_connection: bool,
        pieces_read: usize,
    }

    fn upload(pieces: Vec<Bytes>) -> Upload {
        Upload {
            pieces,
            announced: true,
            stalls: false,
            read: Arc::default(),
            pace: Duration::ZERO,
            next: None,
        }
    }

    async fn send(path: &str, headers: &[(&str, &str)], upload: Upload) -> (Outcome, Bytes) {
        let refuse = || async { StatusCode::TOO_MANY_REQUESTS };
        let parse = |body: Result<Json<Value>, JsonRejection>| async {
            body.map(|_| StatusCode::CREATED).map_err(ApiError::from)
        };
        let mut app = Router::new()
            .route("/refuse", post(refuse))
            .route("/parse", post(parse))
            .layer(from_fn(finish_request));
        let read = upload.read.clone();
        let mut request = Request::post(path).header(CONTENT_TYPE, "application/json");
        for (name, value) in headers {
            request = request.header(*name, *value);
        }
        let request = request.body(Body::new(upload)).unwrap();
        let response = app.call(request).await.unwrap();
        let outcome = Outcome {
            status: response.status(),
            ends_connection: response.headers().get(CONNECTION).is_some(),
            pieces_read: read.load(Ordering::Relaxed),
        };
        let body = to_bytes(response.into_body(), 1000).await.unwrap();
        (outcome, body)
    }

    fn refused(ends_connection: bool, pieces_read: usize) -> Outcome {
        Outcome {
            status: StatusCode::TOO_MANY_REQUESTS,
            ends_connection,
            pieces_read,
        }
    }

    #[tokio::test]
    async fn an_answer_waits_until_the_request_has_arrived() {
        let (outcome, _) = send("/refuse", &[], upload(vec![MEBIBYTE; 24])).await;
        assert_eq!(outcome, refused(false, 24));
        let (outcome, _) = send("/parse", &[], upload(vec!["1".into(), "2".into()])).await;
        assert_eq!(outcome.status, StatusCode::CREATED);
        assert!(!outcome.ends_connection);
    }

    #[tokio::test]
    async fn a_body_too_long_to_discard_ends_the_connection() {
        let announced = upload(vec![MEBIBYTE; 25]);
        let (outcome, _) = send("/refuse", &[], announced).await;
        assert_eq!(outcome, refused(true, 0));
        let chunked = Upload {
            announced: false,
            ..upload(vec![MEBIBYTE; 100])
        };
        let (outcome, _) = send("/refuse", &[], chunked).await;
        assert_eq!(outcome, refused(true, 25));
    }

    #[tokio::test]
    async fn a_client_that_asks_first_is_not_told_to_send() {
        let expect = [("expect", "100-continue")];
        let (outcome, _) = send("/refuse", &expect, upload(vec![MEBIBYTE])).await;
        assert_eq!(outcome, refused(true, 0));
        let (outcome, _) = send("/parse", &expect, upload(vec!["1".into()])).await;
        assert_eq!(outcome.status, StatusCode::CREATED);
        assert!(!outcome.ends_connection);
    }

    #[tokio::test(start_paused = true)]
    async fn a_client_that_stalls_is_answered_after_half_a_minute() {
        let stalled = || Upload {
            stalls: true,
            ..upload(vec!["1".into()])
        };
        let start = Instant::now();
        let (outcome, _) = send("/refuse", &[], stalled()).await;
        assert_eq!(outcome, refused(true, 1));
        assert_eq!(start.elapsed().as_secs(), 30);

        let (outcome, body) = send("/parse", &[], stalled()).await;
        assert_eq!(outcome.status, StatusCode::BAD_REQUEST);
        assert!(outcome.ends_connection);
        assert_eq!(start.elapsed().as_secs(), 60);
        let error: Value = serde_json::from_slice(&body).unwrap();
        assert_eq!(error["code"], "invalid_request");
    }

    #[tokio::test(start_paused = true)]
    async fn a_refused_client_is_waited_for_only_while_it_gets_on() {
        let start = Instant::now();
        let trickle = Upload {
            pace: Duration::from_secs(2),
            ..upload(vec!["1".into(); 1000])
        };
        let (outcome, _) = send("/refuse", &[], trickle).await;
        assert_eq!(outcome, refused(true, 15));
        assert_eq!(start.elapsed(), LONGEST_PAUSE);

        let slow = Upload {
            pace: Duration::from_secs(4),
            ..upload(vec![MEBIBYTE.slice(..32_000); 50])
        };
        let (outcome, _) = send("/refuse", &[], slow).await;
        assert_eq!(outcome, refused(false, 50));
        assert!(start.elapsed().as_secs() > 200);
    }
}

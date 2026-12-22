use axum::{
    Json,
    extract::rejection::JsonRejection,
    http::{HeaderValue, StatusCode, header::RETRY_AFTER},
    response::{IntoResponse, Response},
};
use serde_json::json;
use std::{error::Error, iter::successors};

use crate::{store::StoreError, stream::Stalled};

#[derive(Debug)]
pub struct ApiError {
    pub status: StatusCode,
    pub code: &'static str,
    pub message: &'static str,
    pub retry_after: Option<u64>,
}

impl ApiError {
    pub const fn new(status: StatusCode, code: &'static str, message: &'static str) -> Self {
        Self {
            status,
            code,
            message,
            retry_after: None,
        }
    }

    pub const fn invalid_request(message: &'static str) -> Self {
        Self::new(StatusCode::BAD_REQUEST, "invalid_request", message)
    }

    pub const fn payload_too_large() -> Self {
        Self::new(
            StatusCode::PAYLOAD_TOO_LARGE,
            "payload_too_large",
            "Request body is too large",
        )
    }

    pub const fn storage() -> Self {
        Self::new(
            StatusCode::SERVICE_UNAVAILABLE,
            "storage_unavailable",
            "Storage is temporarily unavailable",
        )
    }

    pub const fn not_found() -> Self {
        Self::new(StatusCode::NOT_FOUND, "note_not_found", "Note not found")
    }

    pub const fn reservation_mismatch(message: &'static str) -> Self {
        Self::new(StatusCode::CONFLICT, "reservation_mismatch", message)
    }

    pub const fn invalid_delete_token() -> Self {
        Self::new(
            StatusCode::FORBIDDEN,
            "invalid_delete_token",
            "Delete capability is invalid",
        )
    }

    /// 429 with a mandatory Retry-After header (clamped to at least 1s).
    pub const fn rate_limited(retry_after: u64) -> Self {
        let mut error = Self::new(
            StatusCode::TOO_MANY_REQUESTS,
            "rate_limited",
            "Too many requests for this operation; try again later",
        );
        error.retry_after = Some(if retry_after == 0 { 1 } else { retry_after });
        error
    }

    pub const fn writes_disabled() -> Self {
        Self::new(
            StatusCode::SERVICE_UNAVAILABLE,
            "writes_disabled",
            "Note writes are temporarily paused by the operator",
        )
    }

    pub const fn short_disabled() -> Self {
        Self::new(
            StatusCode::SERVICE_UNAVAILABLE,
            "short_disabled",
            "Short links are temporarily paused by the operator",
        )
    }

    pub const fn storage_pressure() -> Self {
        Self::new(
            StatusCode::INSUFFICIENT_STORAGE,
            "storage_pressure",
            "Storage is under pressure; retry later or with a smaller note",
        )
    }
}

impl From<StoreError> for ApiError {
    fn from(_: StoreError) -> Self {
        Self::storage()
    }
}

impl IntoResponse for ApiError {
    fn into_response(self) -> Response {
        let body = json!({ "code": self.code, "message": self.message });
        let mut response = (self.status, Json(body)).into_response();
        if let Some(seconds) = self.retry_after {
            response
                .headers_mut()
                .insert(RETRY_AFTER, HeaderValue::from(seconds));
        }
        response
    }
}

impl From<JsonRejection> for ApiError {
    fn from(rejection: JsonRejection) -> Self {
        let first: Option<&dyn Error> = Some(&rejection);
        let mut causes = successors(first, |&error| error.source());
        if rejection.status() == StatusCode::PAYLOAD_TOO_LARGE {
            Self::payload_too_large()
        } else if causes.any(|cause| cause.is::<Stalled>()) {
            Self::invalid_request("Request body stopped arriving before it was complete")
        } else {
            Self::new(
                StatusCode::BAD_REQUEST,
                "invalid_json",
                "Request body must be valid JSON matching the API schema",
            )
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_limit_alone_says_when_to_come_back_and_never_at_once() {
        for (error, retry_after) in [
            (ApiError::rate_limited(42), Some(HeaderValue::from(42))),
            (ApiError::rate_limited(0), Some(HeaderValue::from(1))),
            (ApiError::not_found(), None),
        ] {
            let response = error.into_response();
            assert_eq!(response.headers().get(RETRY_AFTER), retry_after.as_ref());
        }
    }
}

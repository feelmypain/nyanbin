//! What the server says about itself: whether it runs, what it allows, and
//! the description of its API.

use axum::{
    Json,
    extract::State,
    http::header::CONTENT_TYPE,
    response::{IntoResponse, Response},
};
use serde_json::{Value, json};
use std::sync::Arc;

use crate::{AppState, config::PROTOCOL_VERSION, error::ApiError};

/// The frozen v1 contract, embedded at compile time so the served spec can
/// never drift from the binary.
const OPENAPI_JSON: &str = include_str!("../openapi.json");

pub async fn live() -> Json<Value> {
    Json(json!({ "status": "ok" }))
}

pub async fn ready(State(state): State<Arc<AppState>>) -> Result<Json<Value>, ApiError> {
    state.store.ping().await?;
    Ok(live().await)
}

pub async fn get_status(State(state): State<Arc<AppState>>) -> Json<Value> {
    let config = &state.config;
    let mut defaults = json!({ "expiresIn": config.default_expires_in });
    if let Some(reads) = config.default_max_reads {
        defaults["maxReads"] = reads.into();
    }
    Json(json!({
        "protocol": PROTOCOL_VERSION,
        "version": env!("CARGO_PKG_VERSION"),
        "limits": {
            "maxEnvelopeBytes": config.max_envelope_bytes,
            "maxExpiresIn": config.max_expires_in,
            "maxReads": config.max_reads,
        },
        "defaults": defaults,
        "capabilities": {
            "files": true,
            "passwords": true,
            "formats": ["plain", "source", "markdown"],
        },
        "branding": {
            "name": config.branding.name,
            "description": config.branding.description,
            "logoUrl": config.branding.logo_url,
            "imprintUrl": config.branding.imprint_url,
            // Required by the frozen contract; always empty.
            "abuseContact": "",
        },
    }))
}

pub async fn openapi() -> Response {
    let content_type = [(CONTENT_TYPE, "application/json; charset=utf-8")];
    (content_type, OPENAPI_JSON).into_response()
}

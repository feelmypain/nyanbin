use axum::{
    Extension, Json,
    extract::{Path, State, rejection::JsonRejection},
    http::StatusCode,
};
use ring::rand::SystemRandom;
use std::sync::Arc;

use crate::{
    AppState,
    error::{ApiError, json_rejection},
    note::{
        CommitRequest, CreateResponse, DeleteTokenRequest, InfoResponse, Lifecycle, ReserveRequest,
        ReserveResponse, RevealResponse, ShortResolveResponse, ShortResponse,
        generate_delete_token, generate_id, generate_short_code, sha256_hex, validate_commit,
        validate_delete_token, validate_id, validate_reserve, validate_short_code,
    },
    rate_limit::ClientBucket,
    store::{CommitResult, DeleteResult, ShortCreateResult},
};

const MAX_ID_ATTEMPTS: usize = 16;

type JsonBody<T> = Result<Json<T>, JsonRejection>;

pub async fn reserve(
    State(state): State<Arc<AppState>>,
    payload: JsonBody<ReserveRequest>,
) -> Result<(StatusCode, Json<ReserveResponse>), ApiError> {
    let Json(request) = payload.map_err(json_rejection)?;
    let max_reads = validate_reserve(&request, &state.config)?;
    let random = SystemRandom::new();
    let (delete_token_bytes, delete_token) = generate_delete_token(&random)?;
    let delete_hash = sha256_hex(&delete_token_bytes);
    let reservation_ttl = state.config.reservation_ttl;

    for _ in 0..MAX_ID_ATTEMPTS {
        let id = generate_id(&random)?;
        if let Some(expires_at) = state
            .store
            .reserve(
                &id,
                request.expires_in,
                max_reads,
                &delete_hash,
                reservation_ttl,
            )
            .await?
        {
            let response = ReserveResponse {
                id,
                delete_token,
                lifecycle: Lifecycle {
                    expires_at,
                    max_reads,
                },
            };
            return Ok((StatusCode::CREATED, Json(response)));
        }
    }
    Err(ApiError::new(
        StatusCode::SERVICE_UNAVAILABLE,
        "id_space_exhausted",
        "Could not allocate a note ID",
    ))
}

pub async fn commit(
    State(state): State<Arc<AppState>>,
    Extension(ClientBucket(client_bucket)): Extension<ClientBucket>,
    Path(id): Path<String>,
    payload: JsonBody<CommitRequest>,
) -> Result<(StatusCode, Json<CreateResponse>), ApiError> {
    validate_id(&id)?;
    let Json(request) = payload.map_err(json_rejection)?;
    validate_commit(&id, &request, &state.config)?;
    let mismatch = |message| ApiError::new(StatusCode::CONFLICT, "reservation_mismatch", message);
    match state
        .store
        .commit(&id, &request, &client_bucket, &state.config)
        .await?
    {
        CommitResult::Created => Ok((StatusCode::CREATED, Json(CreateResponse { id }))),
        CommitResult::Missing => Err(ApiError::new(
            StatusCode::NOT_FOUND,
            "reservation_not_found",
            "Reservation not found or expired",
        )),
        CommitResult::Mismatch => Err(mismatch("Commit does not match the reservation")),
        CommitResult::Collision => Err(mismatch("A note already exists for this reservation")),
        CommitResult::Pressure => Err(ApiError::storage_pressure()),
        CommitResult::QuotaExceeded { retry_after } => Err(ApiError::rate_limited(retry_after)),
    }
}

pub async fn info(
    State(state): State<Arc<AppState>>,
    Path(id): Path<String>,
) -> Result<Json<InfoResponse>, ApiError> {
    validate_id(&id)?;
    let info = state.store.info(&id).await?;
    info.map(Json).ok_or_else(ApiError::not_found)
}

pub async fn reveal(
    State(state): State<Arc<AppState>>,
    Path(id): Path<String>,
) -> Result<Json<RevealResponse>, ApiError> {
    validate_id(&id)?;
    let envelope = state.store.reveal(&id).await?;
    Ok(Json(RevealResponse {
        protocol: crate::config::PROTOCOL_VERSION,
        envelope: envelope.ok_or_else(ApiError::not_found)?,
    }))
}

/// The hash the store compares with the one the note was reserved with.
fn offered_hash(payload: JsonBody<DeleteTokenRequest>) -> Result<String, ApiError> {
    let Json(request) = payload.map_err(json_rejection)?;
    validate_delete_token(&request.delete_token).map(|token| sha256_hex(&token))
}

pub async fn delete_note(
    State(state): State<Arc<AppState>>,
    Path(id): Path<String>,
    payload: JsonBody<DeleteTokenRequest>,
) -> Result<StatusCode, ApiError> {
    validate_id(&id)?;
    match state.store.delete(&id, &offered_hash(payload)?).await? {
        DeleteResult::Deleted => Ok(StatusCode::NO_CONTENT),
        DeleteResult::Missing => Err(ApiError::not_found()),
        DeleteResult::Forbidden => Err(ApiError::invalid_delete_token()),
    }
}

pub async fn create_short(
    State(state): State<Arc<AppState>>,
    Path(id): Path<String>,
    payload: JsonBody<DeleteTokenRequest>,
) -> Result<(StatusCode, Json<ShortResponse>), ApiError> {
    validate_id(&id)?;
    let offered_hash = offered_hash(payload)?;
    let random = SystemRandom::new();
    for _ in 0..MAX_ID_ATTEMPTS {
        let code = generate_short_code(&random)?;
        return match state.store.create_short(&id, &offered_hash, &code).await? {
            ShortCreateResult::Collision => continue,
            ShortCreateResult::Created => Ok((StatusCode::CREATED, Json(ShortResponse { code }))),
            ShortCreateResult::Exists { code } => {
                Ok((StatusCode::OK, Json(ShortResponse { code })))
            }
            ShortCreateResult::Missing => Err(ApiError::not_found()),
            ShortCreateResult::Forbidden => Err(ApiError::invalid_delete_token()),
            ShortCreateResult::Unprotected => Err(ApiError::new(
                StatusCode::CONFLICT,
                "short_link_requires_password",
                "Short links are only available for password-protected notes",
            )),
        };
    }
    Err(ApiError::new(
        StatusCode::SERVICE_UNAVAILABLE,
        "short_code_space_exhausted",
        "Could not allocate a short code",
    ))
}

pub async fn resolve_short(
    State(state): State<Arc<AppState>>,
    Path(code): Path<String>,
) -> Result<Json<ShortResolveResponse>, ApiError> {
    validate_short_code(&code)?;
    let id = state.store.resolve_short(&code).await?;
    let id = id.ok_or_else(ApiError::not_found)?;
    Ok(Json(ShortResolveResponse { id }))
}

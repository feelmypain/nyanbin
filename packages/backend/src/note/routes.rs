use axum::{
    Extension, Json,
    extract::{FromRequest, FromRequestParts, Path, Request, State},
    http::{StatusCode, request::Parts},
};
use ring::rand::SystemRandom;
use serde::{Deserialize, Deserializer, de::DeserializeOwned};
use std::sync::Arc;

use crate::{
    AppState,
    error::ApiError,
    note::{
        CommitRequest, CreateResponse, DeleteTokenRequest, InfoResponse, Lifecycle, ReserveRequest,
        ReserveResponse, RevealResponse, ShortResolveResponse, ShortResponse,
        generate_delete_token, generate_id, generate_short_code, is_note_id, is_short_code, object,
        sha256_hex, validate_commit, validate_delete_token, validate_reserve,
    },
    rate_limit::Admission,
    store::{CommitResult, DeleteResult, ShortCreateResult},
};

const MAX_ID_ATTEMPTS: usize = 16;

/// The note a request is about, as its path names it.
pub struct NoteId(pub String);

/// The short code to resolve, as the path names it.
pub struct ShortCode(String);

/// The request body: a JSON object with the fields of `T`.
pub struct JsonObject<T>(T);

/// What stands in the variable part of a path. Nothing does if that is not
/// text, as `%FF` is not.
async fn path_text(parts: &mut Parts) -> Option<String> {
    let path = Path::from_request_parts(parts, &()).await;
    path.ok().map(|Path(text)| text)
}

impl<S: Sync> FromRequestParts<S> for NoteId {
    type Rejection = ApiError;

    async fn from_request_parts(parts: &mut Parts, _: &S) -> Result<Self, ApiError> {
        let id = path_text(parts).await.filter(|text| is_note_id(text));
        id.map(Self).ok_or(ApiError::new(
            StatusCode::BAD_REQUEST,
            "invalid_id",
            "Note ID must be 32 base62 characters",
        ))
    }
}

impl<S: Sync> FromRequestParts<S> for ShortCode {
    type Rejection = ApiError;

    async fn from_request_parts(parts: &mut Parts, _: &S) -> Result<Self, ApiError> {
        let code = path_text(parts).await.filter(|text| is_short_code(text));
        code.map(Self).ok_or(ApiError::new(
            StatusCode::BAD_REQUEST,
            "invalid_short_code",
            "Short code must be 6 digits",
        ))
    }
}

impl<'de, T: Deserialize<'de>> Deserialize<'de> for JsonObject<T> {
    fn deserialize<D: Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        object(deserializer).map(Self)
    }
}

impl<T: DeserializeOwned, S: Send + Sync> FromRequest<S> for JsonObject<T> {
    type Rejection = ApiError;

    async fn from_request(request: Request, state: &S) -> Result<Self, ApiError> {
        let Json(object) = Json::from_request(request, state).await?;
        Ok(object)
    }
}

pub async fn reserve(
    State(state): State<Arc<AppState>>,
    JsonObject(request): JsonObject<ReserveRequest>,
) -> Result<(StatusCode, Json<ReserveResponse>), ApiError> {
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
    Extension(admission): Extension<Admission>,
    NoteId(id): NoteId,
    JsonObject(request): JsonObject<CommitRequest>,
) -> Result<(StatusCode, Json<CreateResponse>), ApiError> {
    validate_commit(&id, &request, &state.config)?;
    let mismatch = |message| ApiError::new(StatusCode::CONFLICT, "reservation_mismatch", message);
    match state
        .store
        .commit(&id, &request, &admission, &state.config)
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
    NoteId(id): NoteId,
) -> Result<Json<InfoResponse>, ApiError> {
    let info = state.store.info(&id).await?;
    info.map(Json).ok_or_else(ApiError::not_found)
}

pub async fn reveal(
    State(state): State<Arc<AppState>>,
    Extension(Admission { clock, .. }): Extension<Admission>,
    NoteId(id): NoteId,
) -> Result<Json<RevealResponse>, ApiError> {
    let envelope = state.store.reveal(&id, clock).await?;
    Ok(Json(RevealResponse {
        protocol: crate::config::PROTOCOL_VERSION,
        envelope: envelope.ok_or_else(ApiError::not_found)?,
    }))
}

/// The hash the store compares with the one the note was reserved with.
fn offered_hash(request: &DeleteTokenRequest) -> Result<String, ApiError> {
    validate_delete_token(&request.delete_token).map(|token| sha256_hex(&token))
}

pub async fn delete_note(
    State(state): State<Arc<AppState>>,
    Extension(Admission { clock, .. }): Extension<Admission>,
    NoteId(id): NoteId,
    JsonObject(request): JsonObject<DeleteTokenRequest>,
) -> Result<StatusCode, ApiError> {
    let offered_hash = offered_hash(&request)?;
    match state.store.delete(&id, &offered_hash, clock).await? {
        DeleteResult::Deleted => Ok(StatusCode::NO_CONTENT),
        DeleteResult::Missing => Err(ApiError::not_found()),
        DeleteResult::Forbidden => Err(ApiError::invalid_delete_token()),
    }
}

pub async fn create_short(
    State(state): State<Arc<AppState>>,
    Extension(Admission { clock, .. }): Extension<Admission>,
    NoteId(id): NoteId,
    JsonObject(request): JsonObject<DeleteTokenRequest>,
) -> Result<(StatusCode, Json<ShortResponse>), ApiError> {
    let offered_hash = offered_hash(&request)?;
    let random = SystemRandom::new();
    for _ in 0..MAX_ID_ATTEMPTS {
        let code = generate_short_code(&random)?;
        let store = &state.store;
        return match store.create_short(&id, &offered_hash, &code, clock).await? {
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
    ShortCode(code): ShortCode,
) -> Result<Json<ShortResolveResponse>, ApiError> {
    let id = state.store.resolve_short(&code).await?;
    let id = id.ok_or_else(ApiError::not_found)?;
    Ok(Json(ShortResolveResponse { id }))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn request_bodies_are_objects_all_the_way_down() {
        let reserve = serde_json::from_str::<JsonObject<ReserveRequest>>;
        assert!(reserve(r#"{"expiresIn": 60, "maxReads": 1}"#).is_ok());
        assert!(reserve("[60, 1]").is_err());

        let commit = |lifecycle: &str| {
            let fields = r#""protocol": 1, "envelope": "", "deleteTokenHash": """#;
            let body = format!(r#"{{{fields}, "lifecycle": {lifecycle}}}"#);
            serde_json::from_str::<JsonObject<CommitRequest>>(&body)
        };
        assert!(commit(r#"{"expiresAt": 1, "maxReads": 1}"#).is_ok());
        // What a client may make of the lifecycle of a note without a limit.
        assert!(commit(r#"{"expiresAt": 1, "maxReads": null}"#).is_ok());
        assert!(commit("[1, 1]").is_err());
        assert!(commit(r#"{"expiresAt": 1, "expiresAt": 1}"#).is_err());
        assert!(commit(r#"{"expiresAt": 1, "other": 1}"#).is_err());
    }
}

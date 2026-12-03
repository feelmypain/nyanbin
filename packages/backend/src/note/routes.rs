use axum::{
    Json,
    extract::{ConnectInfo, Path, Request, State, rejection::JsonRejection},
    http::{HeaderMap, Method, StatusCode},
    middleware::Next,
    response::{IntoResponse, Response},
};
use ring::{hmac, rand::SystemRandom};
use std::{
    net::{IpAddr, Ipv6Addr, SocketAddr},
    sync::Arc,
};

use crate::{
    AppState,
    config::{OpLimit, SMALL_NOTE_BYTES},
    error::{ApiError, json_rejection},
    note::{
        CommitRequest, CreateResponse, DeleteRequest, InfoLifecycle, InfoResponse, ReserveRequest,
        ReserveResponse, RevealResponse, ShortRequest, ShortResolveResponse, ShortResponse,
        decoded_len, generate_delete_token, generate_id, generate_short_code, hex, sha256_hex,
        validate_commit, validate_delete_token, validate_id, validate_reserve, validate_short_code,
    },
    store::{
        CommitQuota, CommitResult, DeleteResult, RateCheck, RateDecision, ReserveResult,
        ShortCreateResult, stored_footprint,
    },
};

const MAX_ID_ATTEMPTS: usize = 16;

pub async fn reserve(
    State(state): State<Arc<AppState>>,
    payload: Result<Json<ReserveRequest>, JsonRejection>,
) -> Result<impl IntoResponse, ApiError> {
    let Json(request) = payload.map_err(json_rejection)?;
    let max_reads = validate_reserve(&request, &state.config)?;
    let expires_in = std::time::Duration::from_secs(request.expires_in);
    let random = SystemRandom::new();
    let (delete_token_bytes, delete_token) = generate_delete_token(&random)?;
    let delete_hash = sha256_hex(&delete_token_bytes);

    for _ in 0..MAX_ID_ATTEMPTS {
        let id = generate_id(&random)?;
        match state
            .store
            .reserve(
                &id,
                expires_in,
                max_reads,
                &delete_hash,
                state.config.reservation_ttl,
            )
            .await
            .map_err(|_| ApiError::storage())?
        {
            ReserveResult::Created { expires_at } => {
                return Ok((
                    StatusCode::CREATED,
                    Json(ReserveResponse {
                        id,
                        delete_token: delete_token.clone(),
                        lifecycle: crate::note::Lifecycle {
                            expires_at,
                            max_reads,
                        },
                    }),
                ));
            }
            ReserveResult::Collision => continue,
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
    ConnectInfo(peer): ConnectInfo<SocketAddr>,
    Path(id): Path<String>,
    headers: HeaderMap,
    payload: Result<Json<CommitRequest>, JsonRejection>,
) -> Result<impl IntoResponse, ApiError> {
    validate_id(&id)?;
    let Json(request) = payload.map_err(json_rejection)?;
    validate_commit(&id, &request, &state.config)?;
    let envelope_chars = request.envelope.len() as u64;
    let budget = state.config.storage_budget_bytes;
    let quota = CommitQuota {
        envelope_bytes: decoded_len(envelope_chars),
        stored_bytes: stored_footprint(envelope_chars),
        budget_bytes: budget,
        soft_bytes: budget / 10 * 9,
        hard_bytes: budget / 50 * 49,
        small_bytes: SMALL_NOTE_BYTES as u64,
        bucket_quota: state.config.bucket_bytes_per_hour,
        client_bucket: request_bucket(&state, peer, &headers),
    };
    match state
        .store
        .commit(
            &id,
            &request.lifecycle,
            &request.delete_token_hash,
            &request.envelope,
            request.password_protected,
            &quota,
        )
        .await
        .map_err(|_| ApiError::storage())?
    {
        CommitResult::Created => Ok((StatusCode::CREATED, Json(CreateResponse { id }))),
        CommitResult::Missing => Err(ApiError::new(
            StatusCode::NOT_FOUND,
            "reservation_not_found",
            "Reservation not found or expired",
        )),
        CommitResult::Mismatch => Err(ApiError::new(
            StatusCode::CONFLICT,
            "reservation_mismatch",
            "Commit does not match the reservation",
        )),
        CommitResult::Collision => Err(ApiError::new(
            StatusCode::CONFLICT,
            "reservation_mismatch",
            "A note already exists for this reservation",
        )),
        CommitResult::Pressure => Err(ApiError::storage_pressure()),
        CommitResult::QuotaExceeded { retry_after } => Err(ApiError::rate_limited(retry_after)),
    }
}

pub async fn info(
    State(state): State<Arc<AppState>>,
    Path(id): Path<String>,
) -> Result<Json<InfoResponse>, ApiError> {
    validate_id(&id)?;
    let info = state
        .store
        .info(&id)
        .await
        .map_err(|_| ApiError::storage())?
        .ok_or_else(ApiError::not_found)?;
    Ok(Json(InfoResponse {
        protocol: crate::config::PROTOCOL_VERSION,
        lifecycle: InfoLifecycle {
            expires_at: info.expires_at,
            max_reads: info.max_reads,
            remaining_reads: info.remaining_reads,
        },
        password_protected: info.password_protected,
    }))
}

pub async fn reveal(
    State(state): State<Arc<AppState>>,
    Path(id): Path<String>,
) -> Result<Json<RevealResponse>, ApiError> {
    validate_id(&id)?;
    let envelope = state
        .store
        .reveal(&id)
        .await
        .map_err(|_| ApiError::storage())?
        .ok_or_else(ApiError::not_found)?;
    Ok(Json(RevealResponse {
        protocol: crate::config::PROTOCOL_VERSION,
        envelope,
    }))
}

pub async fn delete_note(
    State(state): State<Arc<AppState>>,
    Path(id): Path<String>,
    payload: Result<Json<DeleteRequest>, JsonRejection>,
) -> Result<StatusCode, ApiError> {
    validate_id(&id)?;
    let Json(request) = payload.map_err(json_rejection)?;
    let token = validate_delete_token(&request.delete_token)?;
    let candidate = sha256_hex(&token);
    match state
        .store
        .delete(&id, &candidate)
        .await
        .map_err(|_| ApiError::storage())?
    {
        DeleteResult::Deleted => Ok(StatusCode::NO_CONTENT),
        DeleteResult::Missing => Err(ApiError::not_found()),
        DeleteResult::Invalid => Err(ApiError::new(
            StatusCode::FORBIDDEN,
            "invalid_delete_token",
            "Delete capability is invalid",
        )),
    }
}

pub async fn create_short(
    State(state): State<Arc<AppState>>,
    Path(id): Path<String>,
    payload: Result<Json<ShortRequest>, JsonRejection>,
) -> Result<Response, ApiError> {
    validate_id(&id)?;
    let Json(request) = payload.map_err(json_rejection)?;
    let token = validate_delete_token(&request.delete_token)?;
    let candidate = sha256_hex(&token);
    let random = SystemRandom::new();
    for _ in 0..MAX_ID_ATTEMPTS {
        let code = generate_short_code(&random)?;
        match state
            .store
            .create_short(&id, &candidate, &code)
            .await
            .map_err(|_| ApiError::storage())?
        {
            ShortCreateResult::Created => {
                return Ok((StatusCode::CREATED, Json(ShortResponse { code })).into_response());
            }
            ShortCreateResult::Exists { code } => {
                return Ok((StatusCode::OK, Json(ShortResponse { code })).into_response());
            }
            ShortCreateResult::Collision => continue,
            ShortCreateResult::Missing => return Err(ApiError::not_found()),
            ShortCreateResult::Invalid => {
                return Err(ApiError::new(
                    StatusCode::FORBIDDEN,
                    "invalid_delete_token",
                    "Delete capability is invalid",
                ));
            }
            ShortCreateResult::Unprotected => {
                return Err(ApiError::new(
                    StatusCode::CONFLICT,
                    "short_link_requires_password",
                    "Short links are only available for password-protected notes",
                ));
            }
        }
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
    let id = state
        .store
        .resolve_short(&code)
        .await
        .map_err(|_| ApiError::storage())?
        .ok_or_else(ApiError::not_found)?;
    Ok(Json(ShortResolveResponse { id }))
}

/// Reserve: per-client write bucket, per-op global cap, and the `writes_off`
/// kill switch.
pub async fn write_rate_limit(
    State(state): State<Arc<AppState>>,
    ConnectInfo(peer): ConnectInfo<SocketAddr>,
    request: Request,
    next: Next,
) -> Result<Response, ApiError> {
    if *request.method() != Method::POST {
        return Err(unsupported_rate_limit_operation());
    }
    let limit = state.config.rate_limits.reserve;
    enforce(
        &state,
        peer,
        request.headers(),
        "reserve",
        limit,
        Some("writes_off"),
        None,
    )
    .await?;
    Ok(next.run(request).await)
}

/// Commit, info, and delete share the `/notes/{id}` route, so one middleware
/// dispatches on the method: commits are writes (own bucket plus the
/// `writes_off` switch), info and delete are reads.
pub async fn note_rate_limit(
    State(state): State<Arc<AppState>>,
    ConnectInfo(peer): ConnectInfo<SocketAddr>,
    request: Request,
    next: Next,
) -> Result<Response, ApiError> {
    let (operation, limit, switch) = match *request.method() {
        Method::PUT => (
            "commit",
            state.config.rate_limits.commit,
            Some("writes_off"),
        ),
        Method::GET | Method::HEAD => ("info", state.config.rate_limits.info, None),
        Method::DELETE => ("delete", state.config.rate_limits.delete, None),
        _ => return Err(unsupported_rate_limit_operation()),
    };
    enforce(
        &state,
        peer,
        request.headers(),
        operation,
        limit,
        switch,
        None,
    )
    .await?;
    Ok(next.run(request).await)
}

/// Consuming reveals get their own bucket: reading a note must never be
/// starved by write floods, and vice versa.
pub async fn reveal_rate_limit(
    State(state): State<Arc<AppState>>,
    ConnectInfo(peer): ConnectInfo<SocketAddr>,
    request: Request,
    next: Next,
) -> Result<Response, ApiError> {
    if *request.method() != Method::POST {
        return Err(unsupported_rate_limit_operation());
    }
    let limit = state.config.rate_limits.reveal;
    enforce(&state, peer, request.headers(), "reveal", limit, None, None).await?;
    Ok(next.run(request).await)
}

/// Short create/resolve: `short_off` kill switch; resolve additionally
/// tightens its limits to a tenth while the enumeration tripwire
/// (`resolve_hardened`) is armed.
pub async fn short_rate_limit(
    State(state): State<Arc<AppState>>,
    ConnectInfo(peer): ConnectInfo<SocketAddr>,
    request: Request,
    next: Next,
) -> Result<Response, ApiError> {
    let (operation, limit, hardened) = match *request.method() {
        Method::POST => ("short_create", state.config.rate_limits.short_create, None),
        Method::GET | Method::HEAD => {
            let limit = state.config.rate_limits.short_resolve;
            ("short_resolve", limit, Some(hardened_limit(limit)))
        }
        _ => return Err(unsupported_rate_limit_operation()),
    };
    enforce(
        &state,
        peer,
        request.headers(),
        operation,
        limit,
        Some("short_off"),
        hardened,
    )
    .await?;
    Ok(next.run(request).await)
}

/// Short-resolve limits while the enumeration tripwire is armed: a tenth of
/// each configured cap, but never zero (which would mean unlimited in the
/// limiter script). The per-client cap shrinks too, or one client could
/// spend the whole reduced global allowance and lock everyone else out.
fn hardened_limit(limit: OpLimit) -> OpLimit {
    OpLimit {
        address: (limit.address / 10).max(1),
        global: (limit.global / 10).max(1),
    }
}

fn unsupported_rate_limit_operation() -> ApiError {
    ApiError::new(
        StatusCode::INTERNAL_SERVER_ERROR,
        "internal_error",
        "Rate limiter applied to an unsupported operation",
    )
}

async fn enforce(
    state: &AppState,
    peer: SocketAddr,
    headers: &HeaderMap,
    operation: &'static str,
    limit: OpLimit,
    disable_switch: Option<&'static str>,
    hardened: Option<OpLimit>,
) -> Result<(), ApiError> {
    let bucket = request_bucket(state, peer, headers);
    let decision = state
        .store
        .rate_limit(RateCheck {
            operation,
            bucket: &bucket,
            window: state.config.rate_limit_window,
            limit,
            disable_switch,
            hardened,
        })
        .await
        .map_err(|_| ApiError::storage())?;
    match decision {
        RateDecision::Allowed => Ok(()),
        RateDecision::Limited { retry_after } => Err(ApiError::rate_limited(retry_after)),
        RateDecision::Disabled => Err(match disable_switch {
            Some("short_off") => ApiError::short_disabled(),
            _ => ApiError::writes_disabled(),
        }),
    }
}

/// Pseudonymous per-client bucket shared by rate limits and byte quotas.
pub fn request_bucket(state: &AppState, peer: SocketAddr, headers: &HeaderMap) -> String {
    let ip = client_ip(peer.ip(), headers, &state.config.trusted_proxy_cidrs);
    pseudonymous_bucket(
        &state.config.bucket_key,
        normalize_client_ip(ip, state.config.rate_limit_ipv6_prefix_bits),
    )
}

/// The address a request is bucketed under. Behind trusted proxies that is
/// the nearest untrusted hop in `X-Forwarded-For`, read from the right: the
/// proxies appended those entries, while everything left of the client was
/// sent by the client and is never parsed, so junk there cannot move it to
/// another bucket. A malformed entry among the trusted hops leaves nothing
/// to attribute the request to, and the peer is used.
fn client_ip(peer: IpAddr, headers: &HeaderMap, trusted: &[ipnet::IpNet]) -> IpAddr {
    // A dual-stack listener reports IPv4 peers as IPv4-mapped IPv6, which
    // would never match an IPv4 CIDR.
    let peer = peer.to_canonical();
    let is_trusted = |address: &IpAddr| trusted.iter().any(|network| network.contains(address));
    if !is_trusted(&peer) {
        return peer;
    }
    // Repeated header lines are one list, in order. A proxy that adds its own
    // line instead of appending must not be skipped, or the client-supplied
    // first line would choose the bucket.
    for line in headers.get_all("x-forwarded-for").iter().rev() {
        for entry in line.as_bytes().rsplit(|&byte| byte == b',') {
            let entry = entry.trim_ascii();
            // An empty list element is allowed and carries nothing.
            if entry.is_empty() {
                continue;
            }
            let Some(address) = parse_forwarded_address(entry) else {
                return peer;
            };
            if !is_trusted(&address) {
                return address;
            }
        }
    }
    peer
}

/// One `X-Forwarded-For` entry: a bare address, or the `ip:port` and
/// `[ipv6]:port` forms some proxies write.
fn parse_forwarded_address(entry: &[u8]) -> Option<IpAddr> {
    let entry = std::str::from_utf8(entry).ok()?;
    let address = entry
        .parse::<IpAddr>()
        .or_else(|_| entry.parse::<SocketAddr>().map(|socket| socket.ip()))
        .ok()?;
    Some(address.to_canonical())
}

fn normalize_client_ip(ip: IpAddr, ipv6_prefix_bits: u8) -> IpAddr {
    let IpAddr::V6(address) = ip else {
        return ip;
    };
    if let Some(address) = address.to_ipv4_mapped() {
        return IpAddr::V4(address);
    }
    let mask = if ipv6_prefix_bits == 0 {
        0
    } else {
        u128::MAX << (128 - ipv6_prefix_bits)
    };
    IpAddr::V6(Ipv6Addr::from(u128::from(address) & mask))
}

/// HMAC under the instance secret, truncated to 128 bits. Without the secret
/// a bucket cannot be turned back into an address by hashing candidates,
/// which a plain digest of the small IPv4 space would allow.
fn pseudonymous_bucket(key: &hmac::Key, ip: IpAddr) -> String {
    let tag = hmac::sign(key, ip.to_string().as_bytes());
    hex(&tag.as_ref()[..16])
}

#[cfg(test)]
mod tests {
    use super::*;
    use axum::http::HeaderValue;
    use std::str::FromStr;

    #[test]
    fn ignores_forwarded_header_from_untrusted_peer() {
        let mut headers = HeaderMap::new();
        headers.insert("x-forwarded-for", "203.0.113.2".parse().unwrap());
        let peer: IpAddr = "192.0.2.4".parse().unwrap();
        assert_eq!(client_ip(peer, &headers, &[]), peer);
    }

    #[test]
    fn uses_forwarded_header_from_trusted_peer() {
        let mut headers = HeaderMap::new();
        headers.insert(
            "x-forwarded-for",
            "198.51.100.9, 203.0.113.2".parse().unwrap(),
        );
        let trusted = [ipnet::IpNet::from_str("10.0.0.0/8").unwrap()];
        assert_eq!(
            client_ip("10.1.2.3".parse().unwrap(), &headers, &trusted),
            "203.0.113.2".parse::<IpAddr>().unwrap()
        );
    }

    fn bucket_key(secret: &str) -> hmac::Key {
        hmac::Key::new(hmac::HMAC_SHA256, secret.as_bytes())
    }

    #[test]
    fn buckets_ipv6_clients_by_configured_prefix() {
        let key = bucket_key("0123456789abcdef0123456789abcdef");
        let first: IpAddr = "2001:db8:1234:5678::1".parse().unwrap();
        let second: IpAddr = "2001:db8:1234:5678:ffff::2".parse().unwrap();
        assert_eq!(
            normalize_client_ip(first, 64),
            normalize_client_ip(second, 64)
        );
        assert_eq!(
            pseudonymous_bucket(&key, normalize_client_ip(first, 64)),
            pseudonymous_bucket(&key, normalize_client_ip(second, 64))
        );
    }

    #[test]
    fn bucket_is_a_truncated_hmac_under_the_instance_secret() {
        let ip: IpAddr = "203.0.113.7".parse().unwrap();
        // First 16 bytes of HMAC-SHA-256(secret, "203.0.113.7"). A change
        // here orphans every stored rate-limit counter and operator block.
        assert_eq!(
            pseudonymous_bucket(&bucket_key("0123456789abcdef0123456789abcdef"), ip),
            "55a7c9ba39c762e973ffcf294361c78f"
        );
        assert_ne!(
            pseudonymous_bucket(&bucket_key("0123456789abcdef0123456789abcdef"), ip),
            pseudonymous_bucket(&bucket_key("fedcba9876543210fedcba9876543210"), ip)
        );
    }

    #[test]
    fn configurable_ipv6_prefix_distinguishes_other_networks() {
        let first: IpAddr = "2001:db8:1234:5600::1".parse().unwrap();
        let second: IpAddr = "2001:db8:1234:5700::2".parse().unwrap();
        assert_eq!(
            normalize_client_ip(first, 48),
            normalize_client_ip(second, 48)
        );
        assert_ne!(
            normalize_client_ip(first, 56),
            normalize_client_ip(second, 56)
        );
    }

    #[test]
    fn junk_left_of_the_client_cannot_move_the_bucket() {
        let trusted = [ipnet::IpNet::from_str("10.0.0.0/8").unwrap()];
        let peer: IpAddr = "10.1.2.3".parse().unwrap();
        let client: IpAddr = "203.0.113.2".parse().unwrap();
        for sent in [
            &b"198.51.100.9, invalid, 203.0.113.2"[..],
            b"\xff\xfe, 203.0.113.2",
            b"unknown,203.0.113.2, 10.0.0.5",
        ] {
            let mut headers = HeaderMap::new();
            headers.insert("x-forwarded-for", HeaderValue::from_bytes(sent).unwrap());
            assert_eq!(client_ip(peer, &headers, &trusted), client);
        }
    }

    #[test]
    fn malformed_trusted_hop_falls_back_to_peer() {
        let mut headers = HeaderMap::new();
        headers.insert(
            "x-forwarded-for",
            "203.0.113.2, invalid, 10.0.0.5".parse().unwrap(),
        );
        let peer: IpAddr = "10.1.2.3".parse().unwrap();
        let trusted = [ipnet::IpNet::from_str("10.0.0.0/8").unwrap()];
        assert_eq!(client_ip(peer, &headers, &trusted), peer);
    }

    #[test]
    fn forwarded_entries_may_carry_ports_and_empty_elements() {
        let trusted = [ipnet::IpNet::from_str("10.0.0.0/8").unwrap()];
        let peer: IpAddr = "10.1.2.3".parse().unwrap();
        for (sent, expected) in [
            ("203.0.113.2:51234", "203.0.113.2"),
            ("[2001:db8::7]:443, 10.0.0.5", "2001:db8::7"),
            ("203.0.113.2, ,", "203.0.113.2"),
        ] {
            let mut headers = HeaderMap::new();
            headers.insert("x-forwarded-for", sent.parse().unwrap());
            assert_eq!(
                client_ip(peer, &headers, &trusted),
                expected.parse::<IpAddr>().unwrap(),
                "{sent}"
            );
        }
    }

    #[test]
    fn ipv4_mapped_addresses_match_ipv4_networks() {
        let trusted = [ipnet::IpNet::from_str("172.16.0.0/12").unwrap()];
        let mut headers = HeaderMap::new();
        headers.insert("x-forwarded-for", "::ffff:203.0.113.2".parse().unwrap());
        // A dual-stack listener reports the proxy as ::ffff:172.18.0.1.
        let peer: IpAddr = "::ffff:172.18.0.1".parse().unwrap();
        assert_eq!(
            client_ip(peer, &headers, &trusted),
            "203.0.113.2".parse::<IpAddr>().unwrap()
        );
        let untrusted: IpAddr = "::ffff:198.51.100.4".parse().unwrap();
        assert_eq!(
            client_ip(untrusted, &headers, &trusted),
            "198.51.100.4".parse::<IpAddr>().unwrap()
        );
    }

    #[test]
    fn repeated_forwarded_headers_form_one_chain() {
        let mut headers = HeaderMap::new();
        // Client-supplied line first, then the line the trusted proxy added.
        headers.append("x-forwarded-for", "198.51.100.9".parse().unwrap());
        headers.append("x-forwarded-for", "203.0.113.2".parse().unwrap());
        let trusted = [ipnet::IpNet::from_str("10.0.0.0/8").unwrap()];
        assert_eq!(
            client_ip("10.1.2.3".parse().unwrap(), &headers, &trusted),
            "203.0.113.2".parse::<IpAddr>().unwrap()
        );
    }

    #[test]
    fn hardened_resolve_limits_are_a_tenth_with_floor_one() {
        let limit = |address, global| OpLimit { address, global };
        assert_eq!(hardened_limit(limit(60, 600)), limit(6, 60));
        assert_eq!(hardened_limit(limit(5, 5)), limit(1, 1));
        assert_eq!(hardened_limit(limit(0, 0)), limit(1, 1));
    }
}

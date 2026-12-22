use axum::{
    extract::{Request, State},
    http::{
        HeaderValue, Method, StatusCode,
        header::{
            ACCESS_CONTROL_ALLOW_HEADERS, ACCESS_CONTROL_ALLOW_METHODS,
            ACCESS_CONTROL_ALLOW_ORIGIN, ACCESS_CONTROL_EXPOSE_HEADERS, ACCESS_CONTROL_MAX_AGE,
            ORIGIN, VARY,
        },
    },
    middleware::Next,
    response::{IntoResponse, Response},
};
use std::sync::Arc;

use crate::{AppState, config::CorsPolicy};

/// Cross-origin access for `/api/*` per `NYANBIN_CORS_ORIGINS`. Credentials
/// are never allowed; the only request header the API needs is content-type.
pub async fn cors(State(state): State<Arc<AppState>>, request: Request, next: Next) -> Response {
    let policy = &state.config.cors;
    if *policy == CorsPolicy::Off {
        return next.run(request).await;
    }
    let allowed = allowed_origin(policy, request.headers().get(ORIGIN));
    let (mut response, granted) = if request.method() == Method::OPTIONS {
        let granted: &[_] = &[
            (
                ACCESS_CONTROL_ALLOW_METHODS,
                "GET, POST, PUT, DELETE, OPTIONS",
            ),
            (ACCESS_CONTROL_ALLOW_HEADERS, "content-type"),
            // Ten minutes: long enough to collapse preflights, short enough
            // that tightening the allowlist takes effect quickly.
            (ACCESS_CONTROL_MAX_AGE, "600"),
        ];
        (StatusCode::NO_CONTENT.into_response(), granted)
    } else {
        let granted: &[_] = &[(ACCESS_CONTROL_EXPOSE_HEADERS, "retry-after")];
        (next.run(request).await, granted)
    };
    let headers = response.headers_mut();
    // CORP describes the resource, not the requester: on a CORS-enabled
    // instance every API response is a cross-origin-fetchable resource.
    headers.insert(
        "cross-origin-resource-policy",
        HeaderValue::from_static("cross-origin"),
    );
    if let Some(origin) = allowed {
        headers.insert(ACCESS_CONTROL_ALLOW_ORIGIN, origin);
        for (name, value) in granted {
            headers.insert(name, HeaderValue::from_static(value));
        }
    }
    // Origin-dependent responses must not be cached across origins.
    if matches!(policy, CorsPolicy::List(_)) {
        headers.append(VARY, HeaderValue::from_static("origin"));
    }
    response
}

fn allowed_origin(policy: &CorsPolicy, origin: Option<&HeaderValue>) -> Option<HeaderValue> {
    match policy {
        CorsPolicy::Off => None,
        CorsPolicy::Any => Some(HeaderValue::from_static("*")),
        CorsPolicy::List(origins) => {
            let value = origin?.to_str().ok()?;
            origins
                .iter()
                .any(|allowed| allowed == value)
                .then(|| origin.cloned())?
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn origin(value: &str) -> HeaderValue {
        HeaderValue::from_str(value).unwrap()
    }

    #[test]
    fn off_policy_never_allows() {
        assert!(allowed_origin(&CorsPolicy::Off, Some(&origin("https://a.example"))).is_none());
    }

    #[test]
    fn any_policy_uses_wildcard_without_echo() {
        let value = allowed_origin(&CorsPolicy::Any, Some(&origin("https://evil.example")));
        assert_eq!(value.unwrap(), HeaderValue::from_static("*"));
        // Wildcard applies even without an Origin header (e.g. curl).
        assert!(allowed_origin(&CorsPolicy::Any, None).is_some());
    }

    #[test]
    fn list_policy_echoes_exact_match_only() {
        let policy = CorsPolicy::List(vec!["https://a.example".into()]);
        assert_eq!(
            allowed_origin(&policy, Some(&origin("https://a.example"))).unwrap(),
            origin("https://a.example")
        );
        assert!(allowed_origin(&policy, Some(&origin("https://a.example.evil"))).is_none());
        assert!(allowed_origin(&policy, Some(&origin("http://a.example"))).is_none());
        assert!(allowed_origin(&policy, None).is_none());
    }
}

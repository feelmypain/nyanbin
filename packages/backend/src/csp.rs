use axum::{
    http::{HeaderName, HeaderValue, header::CACHE_CONTROL},
    response::Response,
};

const HEADERS: &[(&str, &str)] = &[
    (
        "content-security-policy",
        "base-uri 'none'; form-action 'self'; frame-ancestors 'none'; object-src 'none'",
    ),
    ("cross-origin-opener-policy", "same-origin"),
    ("cross-origin-resource-policy", "same-origin"),
    (
        "permissions-policy",
        "camera=(), geolocation=(), microphone=(), payment=(), usb=()",
    ),
    ("referrer-policy", "no-referrer"),
    (
        "strict-transport-security",
        "max-age=31536000; includeSubDomains",
    ),
    ("x-content-type-options", "nosniff"),
    ("x-frame-options", "DENY"),
];

pub async fn security_headers(mut response: Response) -> Response {
    for (name, value) in HEADERS {
        // CORS may have set one of them on purpose, which these defaults keep.
        let header = response.headers_mut().entry(HeaderName::from_static(name));
        header.or_insert(HeaderValue::from_static(value));
    }
    response
}

/// No cache may keep what the API answers: a reveal is only good once.
pub async fn never_store(mut response: Response) -> Response {
    let no_store = HeaderValue::from_static("no-store");
    response.headers_mut().insert(CACHE_CONTROL, no_store);
    response
}

use axum::http::StatusCode;
use base64::{Engine as _, engine::general_purpose::URL_SAFE_NO_PAD};
use ring::{
    digest::{SHA256, digest},
    rand::{SecureRandom, SystemRandom},
};
use serde::{
    Deserialize, Deserializer, Serialize,
    de::{MapAccess, Visitor, value::MapAccessDeserializer},
};
use std::{fmt, marker::PhantomData};

use crate::{
    config::{
        Config, DELETE_TOKEN_BYTES, MIN_ENVELOPE_BYTES, NOTE_ID_LENGTH, PROTOCOL_VERSION,
        SHORT_CODE_LENGTH,
    },
    error::ApiError,
};

/// Reads a value that JSON has to spell as an object. Left to itself, serde
/// also fills a struct from an array, taking its fields in order.
pub fn object<'de, D, T>(deserializer: D) -> Result<T, D::Error>
where
    D: Deserializer<'de>,
    T: Deserialize<'de>,
{
    struct Fields<T>(PhantomData<T>);

    impl<'de, T: Deserialize<'de>> Visitor<'de> for Fields<T> {
        type Value = T;

        fn expecting(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
            formatter.write_str("an object")
        }

        fn visit_map<A: MapAccess<'de>>(self, fields: A) -> Result<T, A::Error> {
            T::deserialize(MapAccessDeserializer::new(fields))
        }
    }

    deserializer.deserialize_map(Fields(PhantomData))
}

#[derive(Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Lifecycle {
    pub expires_at: u64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub max_reads: Option<u32>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ReserveRequest {
    pub expires_in: u64,
    pub max_reads: Option<u32>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ReserveResponse {
    pub id: String,
    pub delete_token: String,
    pub lifecycle: Lifecycle,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct CommitRequest {
    pub protocol: u8,
    pub envelope: String,
    #[serde(deserialize_with = "object")]
    pub lifecycle: Lifecycle,
    pub delete_token_hash: String,
    #[serde(default)]
    pub password_protected: bool,
}

#[derive(Debug, Serialize)]
pub struct CreateResponse {
    pub id: String,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct InfoLifecycle {
    pub expires_at: u64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub max_reads: Option<u32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub remaining_reads: Option<u32>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct InfoResponse {
    pub protocol: u8,
    pub lifecycle: InfoLifecycle,
    pub password_protected: bool,
}

#[derive(Debug, Serialize)]
pub struct RevealResponse {
    pub protocol: u8,
    pub envelope: String,
}

/// What proves the right to delete a note or to give it a short code.
#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct DeleteTokenRequest {
    pub delete_token: String,
}

#[derive(Debug, Serialize)]
pub struct ShortResponse {
    pub code: String,
}

#[derive(Debug, Serialize)]
pub struct ShortResolveResponse {
    pub id: String,
}

pub fn is_note_id(text: &str) -> bool {
    text.len() == NOTE_ID_LENGTH && text.bytes().all(|byte| byte.is_ascii_alphanumeric())
}

pub fn is_short_code(text: &str) -> bool {
    text.len() == SHORT_CODE_LENGTH && text.bytes().all(|byte| byte.is_ascii_digit())
}

pub fn validate_reserve(
    request: &ReserveRequest,
    config: &Config,
) -> Result<Option<u32>, ApiError> {
    if request.expires_in == 0 || request.expires_in > config.max_expires_in {
        return Err(invalid_lifecycle("expiresIn is outside the allowed range"));
    }
    normalize_max_reads(
        request.max_reads,
        config.default_max_reads,
        config.max_reads,
    )
}

fn invalid_lifecycle(message: &'static str) -> ApiError {
    ApiError::new(StatusCode::BAD_REQUEST, "invalid_lifecycle", message)
}

fn normalize_max_reads(
    requested: Option<u32>,
    default: Option<u32>,
    maximum: u32,
) -> Result<Option<u32>, ApiError> {
    let normalized = match requested {
        Some(0) => None,
        Some(reads) => Some(reads),
        None => default,
    };
    if normalized.is_some_and(|reads| reads > maximum) {
        return Err(invalid_lifecycle("maxReads is outside the allowed range"));
    }
    Ok(normalized)
}

pub fn validate_commit(id: &str, request: &CommitRequest, config: &Config) -> Result<(), ApiError> {
    if request.protocol != PROTOCOL_VERSION {
        return Err(ApiError::invalid_request("Unsupported protocol version"));
    }
    if !is_lower_hex_hash(&request.delete_token_hash) {
        return Err(ApiError::invalid_request(
            "deleteTokenHash must be a lowercase SHA-256 hex digest",
        ));
    }
    if request
        .lifecycle
        .max_reads
        .is_some_and(|reads| reads == 0 || reads > config.max_reads)
    {
        return Err(invalid_lifecycle("maxReads is outside the allowed range"));
    }
    validate_envelope(id, request, config)
}

/// Base64url characters that encode the envelope header fields the server
/// checks: version, id, expiry, and read limit (45 bytes).
const CHECKED_HEADER_CHARS: usize = 60;

/// The envelope is validated without decoding it: it can be many megabytes,
/// and only its first 45 bytes mean anything to the server. A scan proves
/// the whole string is canonical unpadded base64url, which fixes the decoded
/// length, then only the header is decoded.
fn validate_envelope(id: &str, request: &CommitRequest, config: &Config) -> Result<(), ApiError> {
    let encoded = request.envelope.as_bytes();
    if !is_canonical_base64url(encoded) {
        return Err(invalid_envelope());
    }
    let length = decoded_len(encoded.len() as u64);
    if length < MIN_ENVELOPE_BYTES as u64 {
        return Err(invalid_envelope());
    }
    let header = URL_SAFE_NO_PAD
        .decode(&encoded[..CHECKED_HEADER_CHARS])
        .map_err(|_| invalid_envelope())?;
    if header[0] != PROTOCOL_VERSION || &header[1..33] != id.as_bytes() {
        return Err(invalid_envelope());
    }
    let expires_at = u64::from_be_bytes(header[33..41].try_into().map_err(|_| invalid_envelope())?);
    let encoded_reads =
        u32::from_be_bytes(header[41..45].try_into().map_err(|_| invalid_envelope())?);
    let max_reads = (encoded_reads != 0).then_some(encoded_reads);
    if expires_at != request.lifecycle.expires_at || max_reads != request.lifecycle.max_reads {
        return Err(ApiError::new(
            StatusCode::CONFLICT,
            "reservation_mismatch",
            "Envelope header does not match the reserved lifecycle",
        ));
    }
    if length > config.max_envelope_bytes as u64 {
        return Err(ApiError::payload_too_large());
    }
    Ok(())
}

/// Decoded size of canonical unpadded base64url text of this length.
pub fn decoded_len(encoded_chars: u64) -> u64 {
    encoded_chars / 4 * 3 + (encoded_chars % 4).saturating_sub(1)
}

/// Value of each byte in the base64url alphabet; 0xff marks the others.
const BASE64URL_VALUES: [u8; 256] = {
    let alphabet = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";
    let mut values = [u8::MAX; 256];
    let mut index = 0;
    while index < alphabet.len() {
        values[alphabet[index] as usize] = index as u8;
        index += 1;
    }
    values
};

/// True when `encoded` is unpadded base64url that decodes and re-encodes to
/// itself: alphabet characters only, no length that leaves a lone character,
/// and zero bits in whatever the last character carries past the data.
fn is_canonical_base64url(encoded: &[u8]) -> bool {
    let unused_bits = match encoded.len() % 4 {
        0 => 0,
        2 => 4,
        3 => 2,
        _ => return false,
    };
    encoded
        .iter()
        .all(|&byte| BASE64URL_VALUES[byte as usize] != u8::MAX)
        && encoded
            .last()
            .is_none_or(|&last| BASE64URL_VALUES[last as usize] & ((1 << unused_bits) - 1) == 0)
}

fn invalid_envelope() -> ApiError {
    ApiError::new(
        StatusCode::BAD_REQUEST,
        "invalid_envelope",
        "Envelope is not canonical protocol v1 data",
    )
}

pub fn validate_delete_token(token: &str) -> Result<[u8; DELETE_TOKEN_BYTES], ApiError> {
    // The decoder refuses padding, other alphabets, and stray trailing bits.
    let decoded = URL_SAFE_NO_PAD.decode(token).ok();
    decoded
        .and_then(|bytes| bytes.try_into().ok())
        .ok_or_else(ApiError::invalid_delete_token)
}

pub fn sha256_hex(bytes: &[u8]) -> String {
    hex(digest(&SHA256, bytes).as_ref())
}

pub fn hex(bytes: &[u8]) -> String {
    const HEX: &[u8; 16] = b"0123456789abcdef";
    let mut output = String::with_capacity(bytes.len() * 2);
    for byte in bytes {
        output.push(HEX[(byte >> 4) as usize] as char);
        output.push(HEX[(byte & 15) as usize] as char);
    }
    output
}

fn fill(random: &SystemRandom, bytes: &mut [u8]) -> Result<(), ApiError> {
    random.fill(bytes).map_err(|_| {
        ApiError::new(
            StatusCode::INTERNAL_SERVER_ERROR,
            "internal_error",
            "Secure random generation failed",
        )
    })
}

pub fn generate_delete_token(
    random: &SystemRandom,
) -> Result<([u8; DELETE_TOKEN_BYTES], String), ApiError> {
    let mut bytes = [0_u8; DELETE_TOKEN_BYTES];
    fill(random, &mut bytes)?;
    let encoded = URL_SAFE_NO_PAD.encode(bytes);
    Ok((bytes, encoded))
}

pub fn generate_id(random: &SystemRandom) -> Result<String, ApiError> {
    let alphabet = b"0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz";
    random_text(random, alphabet, NOTE_ID_LENGTH)
}

pub fn generate_short_code(random: &SystemRandom) -> Result<String, ApiError> {
    random_text(random, b"0123456789", SHORT_CODE_LENGTH)
}

/// Text of `length` characters, each of the alphabet's equally likely.
fn random_text(random: &SystemRandom, alphabet: &[u8], length: usize) -> Result<String, ApiError> {
    // A byte past the last whole run of the alphabet would favour the
    // characters at its start, and is thrown away.
    let usable = 256 - 256 % alphabet.len();
    let mut text = String::with_capacity(length);
    let mut bytes = [0_u8; 64];
    while text.len() < length {
        fill(random, &mut bytes)?;
        let values = bytes.iter().map(|&byte| usize::from(byte));
        let characters = values
            .filter(|&value| value < usable)
            .map(|value| char::from(alphabet[value % alphabet.len()]))
            .take(length - text.len());
        text.extend(characters);
    }
    Ok(text)
}

fn is_lower_hex_hash(value: &str) -> bool {
    value.len() == 64
        && value
            .bytes()
            .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_the_canonical_spelling_of_a_delete_token_is_taken() {
        let token = URL_SAFE_NO_PAD.encode([7_u8; DELETE_TOKEN_BYTES]);
        assert_eq!(
            validate_delete_token(&token).unwrap(),
            [7; DELETE_TOKEN_BYTES]
        );
        assert!(token.ends_with('c'));
        for other in [
            format!("{token}="),
            // Decodes to the same bytes with a stray bit after them.
            token.replace('c', "d"),
            token.replace('c', ""),
            format!("{token}AA"),
        ] {
            assert!(validate_delete_token(&other).is_err(), "{other}");
        }
    }

    #[test]
    fn ids_are_fixed_base62() {
        let id = generate_id(&SystemRandom::new()).unwrap();
        assert_eq!(id.len(), 32);
        assert!(is_note_id(&id));
    }

    #[test]
    fn hash_is_lowercase_sha256() {
        assert_eq!(
            sha256_hex(b"abc"),
            "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad"
        );
    }

    #[test]
    fn explicit_zero_read_cap_means_unlimited_but_omission_uses_default() {
        assert_eq!(normalize_max_reads(Some(0), Some(1), 100).unwrap(), None);
        assert_eq!(normalize_max_reads(None, Some(1), 100).unwrap(), Some(1));
        assert!(normalize_max_reads(Some(101), Some(1), 100).is_err());
    }

    #[test]
    fn canonical_scan_agrees_with_the_decoder() {
        // Every string of one to three symbols, alone and after a full group,
        // covers each length class and every trailing-bit pattern.
        let symbols = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_=+ \xff";
        let mut tails: Vec<Vec<u8>> = vec![Vec::new()];
        let mut previous = tails.clone();
        for _ in 0..3 {
            previous = previous
                .iter()
                .flat_map(|tail| {
                    symbols
                        .iter()
                        .map(move |&symbol| [tail.as_slice(), &[symbol]].concat())
                })
                .collect();
            tails.extend(previous.iter().cloned());
        }
        for tail in &tails {
            for encoded in [tail.clone(), [b"AAAA".as_slice(), tail].concat()] {
                let decoded = URL_SAFE_NO_PAD.decode(&encoded);
                assert_eq!(
                    is_canonical_base64url(&encoded),
                    decoded.is_ok(),
                    "{encoded:?}"
                );
                if let Ok(bytes) = decoded {
                    assert_eq!(decoded_len(encoded.len() as u64), bytes.len() as u64);
                }
            }
        }
    }

    #[test]
    fn short_codes_are_fixed_six_digits() {
        let code = generate_short_code(&SystemRandom::new()).unwrap();
        assert_eq!(code.len(), 6);
        assert!(is_short_code(&code));
        assert!(!is_short_code("12345"));
        assert!(!is_short_code("12345a"));
    }
}

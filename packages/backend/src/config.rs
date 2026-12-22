use ipnet::{IpNet, Ipv4Net};
use ring::hmac;
use std::{
    env, fmt::Display, net::SocketAddr, ops::RangeInclusive, path::PathBuf, str::FromStr,
    time::Duration,
};

use crate::{
    rate_limit::{Limit, Operation, RateLimits},
    store::stored_footprint,
};

pub const PROTOCOL_VERSION: u8 = 1;
pub const NOTE_ID_LENGTH: usize = 32;
pub const SHORT_CODE_LENGTH: usize = 6;
pub const DELETE_TOKEN_BYTES: usize = 32;
pub const ENVELOPE_HEADER_BYTES: usize = 73;
pub const ENVELOPE_TAG_BYTES: usize = 16;
pub const MIN_ENVELOPE_BYTES: usize = ENVELOPE_HEADER_BYTES + ENVELOPE_TAG_BYTES;
/// Decoded envelopes at or below this size are still accepted during a
/// storage-pressure brownout (and under the `writes_small_only` switch).
pub const SMALL_NOTE_BYTES: usize = 65_536;

const DAY: u64 = 86_400;
const MIN_BUCKET_SECRET_BYTES: usize = 32;
const MAX_CLIENT_LIMIT: u32 = 100_000;
const MAX_GLOBAL_LIMIT: u32 = 10_000_000;
/// Info and reveal default to this multiple of the shared global ceiling.
const READ_GLOBAL_MULTIPLIER: u32 = 20;

/// For each operation: the variable for one client's limit, its default, and
/// the variable for the instance-wide limit.
const RATE_LIMITS: [(Operation, &str, u32, &str); Operation::ALL.len()] = [
    (
        Operation::Reserve,
        "NYANBIN_RATE_LIMIT_REQUESTS",
        30,
        "NYANBIN_RATE_LIMIT_GLOBAL_RESERVE_REQUESTS",
    ),
    (
        Operation::Commit,
        "NYANBIN_RATE_LIMIT_REQUESTS",
        30,
        "NYANBIN_RATE_LIMIT_GLOBAL_COMMIT_REQUESTS",
    ),
    (
        Operation::Reveal,
        "NYANBIN_RATE_LIMIT_REVEAL_REQUESTS",
        60,
        "NYANBIN_RATE_LIMIT_GLOBAL_REVEAL_REQUESTS",
    ),
    (
        Operation::Info,
        "NYANBIN_RATE_LIMIT_INFO_REQUESTS",
        120,
        "NYANBIN_RATE_LIMIT_GLOBAL_INFO_REQUESTS",
    ),
    (
        Operation::Delete,
        "NYANBIN_RATE_LIMIT_DELETE_REQUESTS",
        30,
        "NYANBIN_RATE_LIMIT_GLOBAL_DELETE_REQUESTS",
    ),
    (
        Operation::ShortCreate,
        "NYANBIN_RATE_LIMIT_SHORT_CREATE_REQUESTS",
        10,
        "NYANBIN_RATE_LIMIT_GLOBAL_SHORT_CREATE_REQUESTS",
    ),
    (
        Operation::ShortResolve,
        "NYANBIN_RATE_LIMIT_SHORT_RESOLVE_REQUESTS",
        60,
        "NYANBIN_RATE_LIMIT_GLOBAL_SHORT_RESOLVE_REQUESTS",
    ),
];

#[derive(Debug)]
pub struct Branding {
    pub name: String,
    pub description: String,
    pub logo_url: String,
    pub imprint_url: String,
}

/// Cross-origin access policy for `/api/*`. Credentials are never allowed.
#[derive(Debug, PartialEq, Eq)]
pub enum CorsPolicy {
    Off,
    Any,
    List(Vec<String>),
}

#[derive(Debug)]
pub struct Config {
    pub listen_addr: SocketAddr,
    pub redis_url: String,
    pub redis_prefix: String,
    pub frontend_path: PathBuf,
    pub max_envelope_bytes: usize,
    pub max_expires_in: u64,
    pub default_expires_in: u64,
    pub max_reads: u32,
    pub default_max_reads: Option<u32>,
    pub reservation_ttl: Duration,
    pub redis_timeout: Duration,
    pub rate_limits: RateLimits,
    pub rate_limit_window: Duration,
    pub rate_limit_ipv6_prefix_bits: u8,
    /// Keys the pseudonymous client buckets; from `NYANBIN_BUCKET_SECRET`.
    pub bucket_key: hmac::Key,
    pub trusted_proxy_cidrs: Vec<IpNet>,
    pub cors: CorsPolicy,
    pub storage_budget_bytes: u64,
    pub bucket_bytes_per_hour: u64,
    pub meter_resync_interval: Duration,
    pub branding: Branding,
}

impl Config {
    pub fn from_env() -> Result<Self, String> {
        let max_expires_in = number("NYANBIN_MAX_EXPIRES_IN", 7 * DAY, 1..=365 * DAY)?;
        let max_reads = number("NYANBIN_MAX_READS", 100, 1..=1_000_000)?;
        // 0 stands for no limit.
        let default_max_reads = number("NYANBIN_DEFAULT_MAX_READS", 1, 0..=max_reads)?;
        let storage_budget_bytes = number("NYANBIN_STORAGE_BUDGET_BYTES", 128 << 20, 0..=u64::MAX)?;
        if storage_budget_bytes != 0 && storage_budget_bytes < SMALL_NOTE_BYTES as u64 {
            return Err(format!(
                "NYANBIN_STORAGE_BUDGET_BYTES must be 0 (disabled) or at least {SMALL_NOTE_BYTES}"
            ));
        }
        let redis_prefix = text("NYANBIN_REDIS_PREFIX", "nyanbin:")?;
        if redis_prefix.is_empty()
            || redis_prefix.len() > 128
            || redis_prefix.contains(|c: char| c.is_whitespace() || r"*?[]\".contains(c))
        {
            return Err("NYANBIN_REDIS_PREFIX must be 1-128 non-whitespace characters without Redis glob metacharacters (* ? [ ] \\)".into());
        }
        let seconds =
            |name, default, allowed| number(name, default, allowed).map(Duration::from_secs);
        Ok(Self {
            listen_addr: text("NYANBIN_LISTEN_ADDR", "0.0.0.0:8000")?
                .parse()
                .map_err(|_| "NYANBIN_LISTEN_ADDR is not a valid socket address".to_string())?,
            redis_url: text("NYANBIN_REDIS_URL", "redis://127.0.0.1/")?,
            redis_prefix,
            redis_timeout: Duration::from_millis(number(
                "NYANBIN_REDIS_TIMEOUT_MS",
                2_000,
                100..=30_000,
            )?),
            frontend_path: text("NYANBIN_FRONTEND_PATH", "../frontend/build")?.into(),
            max_envelope_bytes: number(
                "NYANBIN_MAX_ENVELOPE_BYTES",
                1 << 20,
                MIN_ENVELOPE_BYTES..=16 << 20,
            )?,
            max_expires_in,
            default_expires_in: number(
                "NYANBIN_DEFAULT_EXPIRES_IN",
                DAY.min(max_expires_in),
                1..=max_expires_in,
            )?,
            max_reads,
            default_max_reads: (default_max_reads != 0).then_some(default_max_reads),
            reservation_ttl: seconds("NYANBIN_RESERVATION_TTL_SECONDS", 120, 10..=600)?,
            rate_limits: rate_limits()?,
            rate_limit_window: seconds("NYANBIN_RATE_LIMIT_WINDOW_SECONDS", 60, 1..=DAY)?,
            rate_limit_ipv6_prefix_bits: number(
                "NYANBIN_RATE_LIMIT_IPV6_PREFIX_BITS",
                64,
                0..=128,
            )?,
            bucket_key: bucket_key(&text("NYANBIN_BUCKET_SECRET", "")?)?,
            trusted_proxy_cidrs: parse_cidrs(&text("NYANBIN_TRUSTED_PROXY_CIDRS", "")?)?,
            cors: parse_cors(&text("NYANBIN_CORS_ORIGINS", "")?)?,
            storage_budget_bytes,
            bucket_bytes_per_hour: number("NYANBIN_BUCKET_BYTES_PER_HOUR", 64 << 20, 0..=u64::MAX)?,
            meter_resync_interval: seconds(
                "NYANBIN_STORAGE_METER_RESYNC_SECONDS",
                3_600,
                60..=DAY,
            )?,
            branding: Branding {
                name: bounded_text("NYANBIN_BRANDING_NAME", "Nyanbin", 80)?,
                // Empty by default: the web app then shows its own, translated description.
                description: bounded_text("NYANBIN_BRANDING_DESCRIPTION", "", 240)?,
                logo_url: safe_optional_url("NYANBIN_BRANDING_LOGO_URL")?,
                imprint_url: safe_optional_url("NYANBIN_BRANDING_IMPRINT_URL")?,
            },
        })
    }

    pub fn http_body_limit(&self) -> usize {
        self.max_envelope_bytes
            .saturating_mul(4)
            .div_ceil(3)
            .saturating_add(4096)
    }

    /// Settings that are allowed but keep clients from storing the largest
    /// envelope this instance offers them.
    pub fn warnings(&self) -> Vec<String> {
        size_warnings(
            self.max_envelope_bytes as u64,
            self.bucket_bytes_per_hour,
            self.storage_budget_bytes,
        )
    }
}

fn size_warnings(envelope: u64, quota: u64, budget: u64) -> Vec<String> {
    let mut warnings = Vec::new();
    if quota != 0 && quota < envelope {
        warnings.push(format!(
            "NYANBIN_BUCKET_BYTES_PER_HOUR ({quota}) is too small for one envelope of NYANBIN_MAX_ENVELOPE_BYTES ({envelope}), so no client can ever store one; raise it to at least {envelope}, or lower NYANBIN_MAX_ENVELOPE_BYTES"
        ));
    }
    let stored = stored_footprint((envelope * 4).div_ceil(3));
    if budget != 0 && budget < stored {
        warnings.push(format!(
            "NYANBIN_STORAGE_BUDGET_BYTES ({budget}) is too small for one envelope of NYANBIN_MAX_ENVELOPE_BYTES ({envelope}), which takes {stored} bytes in Valkey; raise it to at least {stored}, or lower NYANBIN_MAX_ENVELOPE_BYTES"
        ));
    }
    warnings
}

fn rate_limits() -> Result<RateLimits, String> {
    let shared = number(
        "NYANBIN_RATE_LIMIT_GLOBAL_REQUESTS",
        600,
        1..=MAX_GLOBAL_LIMIT,
    )?;
    let mut limits = RateLimits::default();
    for (operation, client_name, client_default, global_name) in RATE_LIMITS {
        let global_default = default_global_limit(operation, shared);
        let limit = Limit {
            client: number(client_name, client_default, 1..=MAX_CLIENT_LIMIT)?,
            global: number(global_name, global_default, 1..=MAX_GLOBAL_LIMIT)?,
        };
        limits.set(operation, limit);
    }
    Ok(limits)
}

/// Reads are cheap, and they are how recipients open their notes. A ceiling
/// sized for writes would let a flood from many addresses lock every
/// recipient out, so reads get more room unless pinned per operation.
fn default_global_limit(operation: Operation, shared: u32) -> u32 {
    match operation {
        Operation::Info | Operation::Reveal => shared
            .saturating_mul(READ_GLOBAL_MULTIPLIER)
            .min(MAX_GLOBAL_LIMIT),
        _ => shared,
    }
}

fn parse_cors(value: &str) -> Result<CorsPolicy, String> {
    let entries: Vec<&str> = value
        .split(',')
        .map(str::trim)
        .filter(|part| !part.is_empty())
        .collect();
    if entries.is_empty() {
        return Ok(CorsPolicy::Off);
    }
    if entries.contains(&"*") {
        if entries.len() != 1 {
            return Err(
                "NYANBIN_CORS_ORIGINS must be either '*' or a list of exact origins, not both"
                    .into(),
            );
        }
        return Ok(CorsPolicy::Any);
    }
    let mut origins = Vec::with_capacity(entries.len());
    for entry in entries {
        let parsed = url::Url::parse(entry)
            .map_err(|_| format!("invalid origin in NYANBIN_CORS_ORIGINS: {entry}"))?;
        // A `*` in a host would never match: origins are compared as text.
        let valid = matches!(parsed.scheme(), "http" | "https")
            && parsed.host_str().is_some_and(|host| !host.contains('*'))
            && parsed.username().is_empty()
            && parsed.password().is_none()
            && parsed.query().is_none()
            && parsed.fragment().is_none()
            && parsed.path() == "/"
            && !entry.ends_with('/');
        if !valid {
            return Err(format!(
                "NYANBIN_CORS_ORIGINS entries must be exact scheme://host[:port] origins; got: {entry}"
            ));
        }
        let canonical = parsed.origin().ascii_serialization();
        if !origins.contains(&canonical) {
            origins.push(canonical);
        }
    }
    Ok(CorsPolicy::List(origins))
}

fn text(name: &str, default: &str) -> Result<String, String> {
    match env::var(name) {
        Ok(value) => Ok(value),
        Err(env::VarError::NotPresent) => Ok(default.to_string()),
        Err(env::VarError::NotUnicode(_)) => Err(format!("{name} must be valid UTF-8")),
    }
}

fn number<T>(name: &str, default: T, allowed: RangeInclusive<T>) -> Result<T, String>
where
    T: FromStr + PartialOrd + Display,
{
    parse_number(name, &text(name, "")?, default, allowed)
}

/// Blank counts as unset, which is how compose files pass on a variable that
/// nobody set.
fn parse_number<T>(
    name: &str,
    value: &str,
    default: T,
    allowed: RangeInclusive<T>,
) -> Result<T, String>
where
    T: FromStr + PartialOrd + Display,
{
    let value = match value.trim() {
        "" => default,
        digits => digits
            .parse()
            .map_err(|_| format!("{name} has an invalid value"))?,
    };
    if allowed.contains(&value) {
        Ok(value)
    } else {
        let (least, most) = allowed.into_inner();
        Err(format!("{name} must be between {least} and {most}"))
    }
}

/// The secret has no default on purpose: a value shipped in the source would
/// let anyone turn a bucket back into the address behind it.
fn bucket_key(secret: &str) -> Result<hmac::Key, String> {
    let secret = secret.trim();
    if secret.len() < MIN_BUCKET_SECRET_BYTES {
        return Err(format!(
            "NYANBIN_BUCKET_SECRET is required: set it to at least {MIN_BUCKET_SECRET_BYTES} random characters, for example the output of `openssl rand -hex 32`"
        ));
    }
    Ok(hmac::Key::new(hmac::HMAC_SHA256, secret.as_bytes()))
}

fn bounded_text(name: &str, default: &str, max: usize) -> Result<String, String> {
    let value = text(name, default)?;
    if value.len() > max || value.chars().any(|c| c.is_control()) {
        return Err(format!(
            "{name} must contain at most {max} bytes and no control characters"
        ));
    }
    Ok(value)
}

fn safe_optional_url(name: &str) -> Result<String, String> {
    let value = bounded_text(name, "", 2048)?;
    if value.is_empty() {
        return Ok(value);
    }
    let parsed = url::Url::parse(&value)
        .map_err(|_| format!("{name} must be blank or an absolute HTTP(S) URL"))?;
    if !matches!(parsed.scheme(), "http" | "https")
        || parsed.host_str().is_none()
        || !parsed.username().is_empty()
        || parsed.password().is_some()
    {
        return Err(format!(
            "{name} must be blank or an absolute HTTP(S) URL without credentials"
        ));
    }
    Ok(value)
}

fn parse_cidrs(value: &str) -> Result<Vec<IpNet>, String> {
    let parts = value.split(',').map(str::trim);
    parts
        .filter(|part| !part.is_empty())
        .map(|part| {
            let network = part.parse().map(canonical_network);
            network.map_err(|_| format!("invalid CIDR in NYANBIN_TRUSTED_PROXY_CIDRS: {part}"))
        })
        .collect()
}

/// Addresses are compared in their IPv4 form where they have one, so a
/// network of IPv4-mapped addresses becomes the IPv4 network inside it.
fn canonical_network(network: IpNet) -> IpNet {
    let IpNet::V6(mapped) = network else {
        return network;
    };
    let address = mapped.addr().to_ipv4_mapped();
    let bits = mapped.prefix_len().checked_sub(96);
    let inside = address
        .zip(bits)
        .map(|(address, bits)| Ipv4Net::new(address, bits));
    match inside {
        Some(Ok(network)) => network.into(),
        _ => network,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn read_ceilings_default_to_a_multiple_of_the_shared_one() {
        assert_eq!(default_global_limit(Operation::Reserve, 600), 600);
        assert_eq!(default_global_limit(Operation::Info, 600), 12_000);
        assert_eq!(default_global_limit(Operation::Reveal, 300), 6_000);
        assert_eq!(
            default_global_limit(Operation::Reveal, MAX_GLOBAL_LIMIT),
            MAX_GLOBAL_LIMIT
        );
    }

    #[test]
    fn numbers_are_checked_and_blank_ones_take_their_default() {
        let read = |value| parse_number("BITS", value, 64, 0..=128);
        assert_eq!(read(""), Ok(64));
        assert_eq!(read(" 0 "), Ok(0));
        assert_eq!(read("128"), Ok(128));
        assert_eq!(read("129"), Err("BITS must be between 0 and 128".into()));
        assert!(read("-1").is_err());
        assert!(read("many").is_err());
    }

    #[test]
    fn parses_empty_cidr_list() {
        assert!(parse_cidrs("").unwrap().is_empty());
    }

    #[test]
    fn bucket_secret_is_required_and_must_not_be_short() {
        assert!(bucket_key("").is_err());
        assert!(bucket_key("   ").is_err());
        assert!(bucket_key(&"x".repeat(MIN_BUCKET_SECRET_BYTES - 1)).is_err());
        assert!(bucket_key(&format!(" {} \n", "x".repeat(MIN_BUCKET_SECRET_BYTES - 1))).is_err());
        assert!(bucket_key(&"x".repeat(MIN_BUCKET_SECRET_BYTES)).is_ok());
    }

    #[test]
    fn rejects_bad_proxy_cidr() {
        assert!(parse_cidrs("127.0.0.1/33").is_err());
    }

    #[test]
    fn mapped_proxy_networks_become_ipv4_networks() {
        for (written, meant) in [
            ("::ffff:127.0.0.0/104", "127.0.0.0/8"),
            ("::ffff:172.18.0.1/128", "172.18.0.1/32"),
            ("::ffff:0:0/96", "0.0.0.0/0"),
            // Wider than the mapped range, or outside it.
            ("::ffff:0:0/95", "::ffff:0:0/95"),
            ("2001:db8::/104", "2001:db8::/104"),
        ] {
            let meant: IpNet = meant.parse().unwrap();
            assert_eq!(parse_cidrs(written).unwrap(), [meant], "{written}");
        }
    }

    #[test]
    fn warns_when_the_largest_envelope_can_never_be_stored() {
        let warned = |quota, budget| size_warnings(1 << 20, quota, budget);
        assert!(warned(0, 0).is_empty(), "both are off");
        assert!(warned(1 << 20, 128 << 20).is_empty());
        let quota = warned((1 << 20) - 1, 0);
        assert_eq!(quota.len(), 1);
        assert!(quota[0].contains("NYANBIN_BUCKET_BYTES_PER_HOUR"));
        // An envelope takes a third more than its size, plus overhead.
        let least = stored_footprint(1_398_102);
        assert!(warned(0, least).is_empty());
        let budget = warned(0, least - 1);
        assert_eq!(budget.len(), 1);
        assert!(budget[0].contains("NYANBIN_STORAGE_BUDGET_BYTES"));
        assert!(budget[0].contains(&least.to_string()));
    }

    #[test]
    fn cors_default_is_off() {
        assert_eq!(parse_cors("").unwrap(), CorsPolicy::Off);
        assert_eq!(parse_cors("  ").unwrap(), CorsPolicy::Off);
    }

    #[test]
    fn cors_wildcard_is_any_and_exclusive() {
        assert_eq!(parse_cors("*").unwrap(), CorsPolicy::Any);
        assert!(parse_cors("*,https://a.example").is_err());
    }

    #[test]
    fn cors_accepts_exact_origins_only() {
        assert_eq!(
            parse_cors("https://a.example, http://b.example:8080").unwrap(),
            CorsPolicy::List(vec![
                "https://a.example".into(),
                "http://b.example:8080".into()
            ])
        );
        assert!(parse_cors("https://a.example/path").is_err());
        assert!(parse_cors("https://a.example/").is_err());
        assert!(parse_cors("ftp://a.example").is_err());
        assert!(parse_cors("https://user:pw@a.example").is_err());
        assert!(parse_cors("https://*.a.example").is_err());
        assert!(parse_cors("https://%2A.a.example").is_err());
    }

    #[test]
    fn cors_canonicalizes_valid_origin_spellings() {
        assert_eq!(
            parse_cors("HTTPS://EXAMPLE.COM:443").unwrap(),
            CorsPolicy::List(vec!["https://example.com".into()])
        );
    }
}

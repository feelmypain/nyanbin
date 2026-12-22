//! Rate limits: which operations have them, which client a request counts
//! for, and the middleware that asks the store before an operation runs.

use axum::{
    RequestExt,
    body::HttpBody,
    extract::{ConnectInfo, Request, State},
    http::HeaderMap,
    middleware::Next,
    response::Response,
};
use ipnet::IpNet;
use ring::hmac;
use std::{
    net::{IpAddr, Ipv6Addr, SocketAddr},
    sync::Arc,
};

use crate::{
    AppState,
    config::Config,
    error::ApiError,
    note::{NoteId, hex},
    store::{RateDecision, StoreClock, Switch},
};

/// Each operation has its own limits and counters, so that a flood of one
/// kind cannot starve another: writes never keep a recipient from reading.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Operation {
    Reserve,
    Commit,
    Reveal,
    Info,
    Delete,
    ShortCreate,
    ShortResolve,
}

impl Operation {
    pub const ALL: [Self; 7] = [
        Self::Reserve,
        Self::Commit,
        Self::Reveal,
        Self::Info,
        Self::Delete,
        Self::ShortCreate,
        Self::ShortResolve,
    ];

    /// The name in the store's keys and in `nyanbin-admin stats`.
    pub const fn name(self) -> &'static str {
        match self {
            Self::Reserve => "reserve",
            Self::Commit => "commit",
            Self::Reveal => "reveal",
            Self::Info => "info",
            Self::Delete => "delete",
            Self::ShortCreate => "short_create",
            Self::ShortResolve => "short_resolve",
        }
    }

    /// The switch with which an operator turns the operation off.
    pub const fn switch(self) -> Option<Switch> {
        match self {
            Self::Reserve | Self::Commit => Some(Switch::WritesOff),
            Self::ShortCreate | Self::ShortResolve => Some(Switch::ShortOff),
            Self::Reveal | Self::Info | Self::Delete => None,
        }
    }

    /// Whether the operation must work when Valkey has no memory left:
    /// notes that are read or deleted are what frees some, and a recipient
    /// with a short link has to get to the note first.
    pub const fn works_when_full(self) -> bool {
        matches!(
            self,
            Self::Reveal | Self::Info | Self::Delete | Self::ShortResolve
        )
    }
}

/// How many requests one window allows: from one client, and in total.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub struct Limit {
    pub client: u32,
    pub global: u32,
}

impl Limit {
    /// The limit while the enumeration tripwire (`resolve_hardened`) is
    /// armed: a tenth of both caps. The client's cap shrinks too, or one
    /// client could spend the whole reduced total and lock everyone else out.
    fn hardened(self) -> Self {
        Self {
            client: (self.client / 10).max(1),
            global: (self.global / 10).max(1),
        }
    }
}

#[derive(Debug, Default)]
pub struct RateLimits([Limit; Operation::ALL.len()]);

impl RateLimits {
    pub fn set(&mut self, operation: Operation, limit: Limit) {
        self.0[operation as usize] = limit;
    }

    pub fn get(&self, operation: Operation) -> Limit {
        self.0[operation as usize]
    }

    /// The tighter limit that `resolve_hardened` puts in place, for the one
    /// operation it guards.
    pub fn hardened(&self, operation: Operation) -> Option<Limit> {
        (operation == Operation::ShortResolve).then(|| self.get(operation).hardened())
    }
}

/// What the limiter leaves on a request it lets through.
#[derive(Clone, Debug)]
pub struct Admission {
    /// The pseudonym the client is counted under, also for its hourly bytes.
    pub client_bucket: String,
    /// For the deadline of the script that carries the request out.
    pub clock: StoreClock,
}

/// A commit whose body is still on its way. Its reservation must not run out
/// before the upload is done.
pub struct Upload {
    pub reserved_id: String,
    pub seconds: u64,
}

/// The slowest upload that the server waits for, in bytes per second.
pub const SLOWEST_UPLOAD: u64 = 8_000;

impl Upload {
    async fn of(request: &mut Request, config: &Config) -> Option<Self> {
        let NoteId(reserved_id) = request.extract_parts().await.ok()?;
        // The announced length. A longer body than the limit is refused, so
        // it gets no more time either.
        let bytes = request.body().size_hint().lower();
        let bytes = bytes.min(config.http_body_limit() as u64);
        Some(Self {
            reserved_id,
            seconds: config.reservation_ttl.as_secs() + bytes / SLOWEST_UPLOAD,
        })
    }
}

pub async fn enforce(
    State((state, operation)): State<(Arc<AppState>, Operation)>,
    ConnectInfo(peer): ConnectInfo<SocketAddr>,
    mut request: Request,
    next: Next,
) -> Result<Response, ApiError> {
    let client_bucket = client_bucket(&state.config, peer, request.headers());
    let upload = match operation {
        Operation::Commit => Upload::of(&mut request, &state.config).await,
        _ => None,
    };
    match state
        .store
        .rate_limit(operation, &client_bucket, upload, &state.config)
        .await?
    {
        RateDecision::Allowed(clock) => {
            request.extensions_mut().insert(Admission {
                client_bucket,
                clock,
            });
            Ok(next.run(request).await)
        }
        RateDecision::Limited { retry_after } => Err(ApiError::rate_limited(retry_after)),
        RateDecision::Disabled => Err(match operation.switch() {
            Some(Switch::ShortOff) => ApiError::short_disabled(),
            _ => ApiError::writes_disabled(),
        }),
    }
}

fn client_bucket(config: &Config, peer: SocketAddr, headers: &HeaderMap) -> String {
    let ip = client_ip(peer.ip(), headers, &config.trusted_proxy_cidrs);
    let network = client_network(ip, config.rate_limit_ipv6_prefix_bits);
    pseudonym(&config.bucket_key, network)
}

/// The address a request is counted for. Behind trusted proxies that is
/// the nearest untrusted hop in `X-Forwarded-For`, read from the right: the
/// proxies appended those entries, while everything left of the client was
/// sent by the client and is never parsed, so junk there cannot move it to
/// another bucket. A malformed entry among the trusted hops leaves nothing
/// to attribute the request to, and the peer is used.
fn client_ip(peer: IpAddr, headers: &HeaderMap, trusted: &[IpNet]) -> IpAddr {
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

/// One `X-Forwarded-For` entry: a bare address, or the `ip:port`, `[ipv6]`
/// and `[ipv6]:port` forms some proxies write.
fn parse_forwarded_address(entry: &[u8]) -> Option<IpAddr> {
    let entry = std::str::from_utf8(entry).ok()?;
    if let Ok(socket) = entry.parse::<SocketAddr>() {
        return Some(socket.ip().to_canonical());
    }
    let in_brackets = entry
        .strip_prefix('[')
        .and_then(|rest| rest.strip_suffix(']'));
    let address: IpAddr = match in_brackets {
        Some(ipv6) => ipv6.parse::<Ipv6Addr>().ok()?.into(),
        None => entry.parse().ok()?,
    };
    Some(address.to_canonical())
}

/// An IPv6 client usually holds a whole network, and is counted by it.
fn client_network(ip: IpAddr, ipv6_prefix_bits: u8) -> IpAddr {
    let IpAddr::V6(address) = ip else {
        return ip;
    };
    let host_bits = 128 - u32::from(ipv6_prefix_bits);
    let mask = u128::MAX.checked_shl(host_bits).unwrap_or(0);
    IpAddr::V6(Ipv6Addr::from(u128::from(address) & mask))
}

/// HMAC under the instance secret, truncated to 128 bits. Without the secret
/// a bucket cannot be turned back into an address by hashing candidates,
/// which a plain digest of the small IPv4 space would allow.
fn pseudonym(key: &hmac::Key, ip: IpAddr) -> String {
    let tag = hmac::sign(key, ip.to_string().as_bytes());
    hex(&tag.as_ref()[..16])
}

#[cfg(test)]
mod tests {
    use super::*;

    fn ip(address: &str) -> IpAddr {
        address.parse().unwrap()
    }

    /// The client behind `peer`, given these `X-Forwarded-For` lines.
    fn client(peer: &str, trusted: &str, forwarded: &[&[u8]]) -> IpAddr {
        let mut headers = HeaderMap::new();
        for line in forwarded {
            headers.append("x-forwarded-for", line.to_vec().try_into().unwrap());
        }
        client_ip(ip(peer), &headers, &[trusted.parse().unwrap()])
    }

    #[test]
    fn only_a_trusted_peer_can_name_the_client() {
        let forwarded: &[&[u8]] = &[b"198.51.100.9, 203.0.113.2"];
        assert_eq!(
            client("192.0.2.4", "10.0.0.0/8", forwarded),
            ip("192.0.2.4")
        );
        assert_eq!(
            client("10.1.2.3", "10.0.0.0/8", forwarded),
            ip("203.0.113.2")
        );
    }

    #[test]
    fn junk_left_of_the_client_cannot_move_the_bucket() {
        for sent in [
            &b"198.51.100.9, invalid, 203.0.113.2"[..],
            b"\xff\xfe, 203.0.113.2",
            b"unknown,203.0.113.2, 10.0.0.5",
        ] {
            assert_eq!(client("10.1.2.3", "10.0.0.0/8", &[sent]), ip("203.0.113.2"));
        }
    }

    #[test]
    fn malformed_trusted_hop_falls_back_to_peer() {
        let sent = b"203.0.113.2, invalid, 10.0.0.5";
        assert_eq!(client("10.1.2.3", "10.0.0.0/8", &[sent]), ip("10.1.2.3"));
    }

    #[test]
    fn forwarded_entries_may_carry_ports_and_empty_elements() {
        for (sent, expected) in [
            (&b"203.0.113.2:51234"[..], "203.0.113.2"),
            (b"[2001:db8::7]:443, 10.0.0.5", "2001:db8::7"),
            (b"[2001:db8::7], 10.0.0.5", "2001:db8::7"),
            (b"[203.0.113.2], 10.0.0.5", "10.1.2.3"),
            (b"203.0.113.2, ,", "203.0.113.2"),
        ] {
            assert_eq!(client("10.1.2.3", "10.0.0.0/8", &[sent]), ip(expected));
        }
    }

    #[test]
    fn ipv4_mapped_addresses_match_ipv4_networks() {
        // A dual-stack listener reports the proxy as ::ffff:172.18.0.1.
        let forwarded: &[&[u8]] = &[b"::ffff:203.0.113.2"];
        assert_eq!(
            client("::ffff:172.18.0.1", "172.16.0.0/12", forwarded),
            ip("203.0.113.2")
        );
        assert_eq!(
            client("::ffff:198.51.100.4", "172.16.0.0/12", forwarded),
            ip("198.51.100.4")
        );
    }

    #[test]
    fn repeated_forwarded_headers_form_one_chain() {
        // Client-supplied line first, then the line the trusted proxy added.
        let forwarded: &[&[u8]] = &[b"198.51.100.9", b"203.0.113.2"];
        assert_eq!(
            client("10.1.2.3", "10.0.0.0/8", forwarded),
            ip("203.0.113.2")
        );
    }

    #[test]
    fn ipv6_clients_are_counted_by_their_network() {
        for (first, second, bits, together) in [
            ("2001:db8:1:2::1", "2001:db8:1:2:ffff::2", 64, true),
            ("2001:db8:1:200::1", "2001:db8:1:300::2", 48, true),
            ("2001:db8:1:200::1", "2001:db8:1:300::2", 56, false),
            ("2001:db8::1", "2001:db8::2", 128, false),
            ("2001:db8::1", "fe80::2", 0, true),
            ("192.0.2.1", "192.0.2.2", 0, false),
        ] {
            let same = client_network(ip(first), bits) == client_network(ip(second), bits);
            assert_eq!(same, together, "{first} and {second} by {bits} bits");
        }
    }

    #[test]
    fn bucket_is_a_truncated_hmac_under_the_instance_secret() {
        let bucket = |secret: &[u8]| {
            let key = hmac::Key::new(hmac::HMAC_SHA256, secret);
            pseudonym(&key, ip("203.0.113.7"))
        };
        // First 16 bytes of HMAC-SHA-256(secret, "203.0.113.7"). A change
        // here orphans every stored rate-limit counter and operator block.
        assert_eq!(
            bucket(b"0123456789abcdef0123456789abcdef"),
            "55a7c9ba39c762e973ffcf294361c78f"
        );
        assert_ne!(
            bucket(b"0123456789abcdef0123456789abcdef"),
            bucket(b"fedcba9876543210fedcba9876543210")
        );
    }

    #[test]
    fn hardened_limits_are_a_tenth_but_never_zero() {
        let limit = |client, global| Limit { client, global };
        assert_eq!(limit(60, 600).hardened(), limit(6, 60));
        assert_eq!(limit(5, 5).hardened(), limit(1, 1));

        let mut limits = RateLimits::default();
        limits.set(Operation::ShortResolve, limit(60, 600));
        limits.set(Operation::Info, limit(120, 1200));
        assert_eq!(limits.hardened(Operation::ShortResolve), Some(limit(6, 60)));
        assert_eq!(limits.hardened(Operation::Info), None);
    }
}

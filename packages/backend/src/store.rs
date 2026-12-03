use redis::{
    Script,
    aio::{ConnectionManager, ConnectionManagerConfig},
};
use std::{future::Future, sync::LazyLock, time::Duration};
use tokio::time::timeout;

use crate::{
    config::OpLimit,
    note::{Lifecycle, StoredInfo},
};

const RESERVE_SCRIPT: &str = r#"
if redis.call('EXISTS', KEYS[1]) ~= 0 or redis.call('EXISTS', KEYS[2]) ~= 0 then
  return {'collision'}
end
local now = redis.call('TIME')
local now_ms = tonumber(now[1]) * 1000 + math.floor(tonumber(now[2]) / 1000)
local expires_at = string.format('%.0f', now_ms + tonumber(ARGV[1]) * 1000)
redis.call('HSET', KEYS[1], 'expires_at', expires_at, 'max_reads', ARGV[2], 'delete_hash', ARGV[3])
redis.call('EXPIRE', KEYS[1], ARGV[4])
return {'ok', expires_at}
"#;

// The storage ledger. Every script that adds or removes stored bytes gets
// these three keys last and changes them together:
//   meter   the bytes held, which the storage guard compares to the budget
//   expiry  sorted set of note id by expiry time, so notes that Valkey
//           expires on its own can be found and released
//   sizes   hash of note id to the bytes it holds
// `LEDGER_LUA` is prepended to the scripts below that use it.
const LEDGER_LUA: &str = r#"
local meter_key, expiry_key, sizes_key = KEYS[#KEYS - 2], KEYS[#KEYS - 1], KEYS[#KEYS]
local function hold(id, expires_at, size)
  redis.call('ZADD', expiry_key, expires_at, id)
  redis.call('HSET', sizes_key, id, size)
  redis.call('INCRBY', meter_key, size)
end
local function release(id)
  redis.call('ZREM', expiry_key, id)
  local size = redis.call('HGET', sizes_key, id)
  if size then
    redis.call('HDEL', sizes_key, id)
    if redis.call('DECRBY', meter_key, size) < 0 then redis.call('SET', meter_key, 0) end
  end
end
-- Removes a stored note before its expiry: the short code that points at
-- it, the note itself, and its hold on the ledger. Delete, revoke, and the
-- final read all end a note here, so none of them can leave a part behind.
local function remove_note(note_key, id, prefix)
  local short_code = redis.call('HGET', note_key, 'short_code')
  if short_code then redis.call('DEL', prefix .. 'short:' .. short_code) end
  redis.call('DEL', note_key)
  release(id)
end
-- Releases notes whose expiry has passed, oldest first, at most 1000 per
-- call. Returns true when the batch was full, so more may be waiting.
local function reap(now_ms)
  local expired = redis.call('ZRANGEBYSCORE', expiry_key, '-inf', now_ms, 'LIMIT', 0, 1000)
  for _, id in ipairs(expired) do release(id) end
  return #expired == 1000
end
"#;

// KEYS: 1 reservation, 2 note, 3 writes_small_only switch, then the ledger
// ARGV: 1 expires_at, 2 max_reads, 3 delete_hash, 4 envelope, 5 password,
//       6 envelope bytes, 7 budget, 8 soft, 9 hard, 10 prefix, 11 small,
//       12 bucket quota, 13 client bucket, 14 note id, 15 stored bytes
// The budget and the ledger count stored bytes (`stored_footprint`); the
// small-note threshold and the hourly quota count decoded envelope bytes,
// the unit clients see in `maxEnvelopeBytes`.
const COMMIT_SCRIPT: &str = r#"
local now = redis.call('TIME')
local minute = math.floor(tonumber(now[1]) / 60)
local function bump(name)
  local key = ARGV[10] .. 'ctr:' .. name .. ':' .. minute
  redis.call('INCR', key)
  redis.call('EXPIRE', key, 7200)
end
if redis.call('EXISTS', KEYS[2]) ~= 0 then return {'collision'} end
if redis.call('EXISTS', KEYS[1]) == 0 then return {'missing'} end
local values = redis.call('HMGET', KEYS[1], 'expires_at', 'max_reads', 'delete_hash')
if values[1] ~= ARGV[1] or values[2] ~= ARGV[2] or values[3] ~= ARGV[3] then return {'mismatch'} end
local now_ms = tonumber(now[1]) * 1000 + math.floor(tonumber(now[2]) / 1000)
if tonumber(ARGV[1]) <= now_ms then
  redis.call('DEL', KEYS[1])
  return {'missing'}
end
-- Release what has expired before measuring. A mass expiry larger than one
-- batch drains over up to ten batches here; later commits and the periodic
-- pass release whatever is left.
for _ = 1, 10 do
  if not reap(now_ms) then break end
end
local size, stored = tonumber(ARGV[6]), tonumber(ARGV[15])
local small = tonumber(ARGV[11])
if redis.call('GET', KEYS[3]) == '1' and size > small then
  bump('commit_pressure')
  return {'pressure'}
end
local budget = tonumber(ARGV[7])
if budget > 0 then
  local meter = tonumber(redis.call('GET', meter_key)) or 0
  if meter >= tonumber(ARGV[9]) or meter + stored > budget then
    bump('commit_pressure')
    return {'pressure'}
  end
  if meter >= tonumber(ARGV[8]) and size > small then
    bump('commit_pressure')
    return {'pressure'}
  end
end
local quota = tonumber(ARGV[12])
local bucket_key = ''
if quota > 0 and ARGV[13] ~= '' then
  local hour = math.floor(tonumber(now[1]) / 3600)
  bucket_key = ARGV[10] .. 'bytes:' .. hour .. ':' .. ARGV[13]
  local used = tonumber(redis.call('GET', bucket_key)) or 0
  if used + size > quota then
    bump('commit_quota')
    return {'bucket', tostring(3600 - (tonumber(now[1]) % 3600))}
  end
end
redis.call('HSET', KEYS[2], 'protocol', '1', 'envelope', ARGV[4], 'expires_at', ARGV[1], 'max_reads', ARGV[2], 'remaining_reads', ARGV[2], 'delete_hash', ARGV[3], 'password_protected', ARGV[5])
redis.call('PEXPIREAT', KEYS[2], ARGV[1])
redis.call('DEL', KEYS[1])
hold(ARGV[14], ARGV[1], stored)
if bucket_key ~= '' then
  redis.call('INCRBY', bucket_key, size)
  redis.call('EXPIRE', bucket_key, 7200)
end
return {'ok'}
"#;

const INFO_SCRIPT: &str = r#"
if redis.call('EXISTS', KEYS[1]) == 0 then return {'missing'} end
local v = redis.call('HMGET', KEYS[1], 'protocol', 'expires_at', 'max_reads', 'remaining_reads', 'password_protected')
if v[1] ~= '1' or not v[2] or v[3] == false or v[4] == false then return {'corrupt'} end
local now = redis.call('TIME')
local now_ms = tonumber(now[1]) * 1000 + math.floor(tonumber(now[2]) / 1000)
if tonumber(v[2]) <= now_ms then redis.call('DEL', KEYS[1]); return {'missing'} end
return {'ok', v[2], v[3], v[4], v[5] or '0'}
"#;

// KEYS: 1 note, then the ledger; ARGV: 1 note id, 2 prefix
const REVEAL_SCRIPT: &str = r#"
if redis.call('EXISTS', KEYS[1]) == 0 then return {'missing'} end
local v = redis.call('HMGET', KEYS[1], 'protocol', 'envelope', 'expires_at', 'max_reads', 'remaining_reads')
if v[1] ~= '1' or not v[2] or not v[3] or v[4] == false or v[5] == false then return {'corrupt'} end
local now = redis.call('TIME')
local now_ms = tonumber(now[1]) * 1000 + math.floor(tonumber(now[2]) / 1000)
if tonumber(v[3]) <= now_ms then redis.call('DEL', KEYS[1]); return {'missing'} end
if v[4] ~= '' then
  local remaining = tonumber(v[5])
  if not remaining or remaining <= 0 then
    remove_note(KEYS[1], ARGV[1], ARGV[2])
    return {'missing'}
  end
  if remaining == 1 then
    remove_note(KEYS[1], ARGV[1], ARGV[2])
  else
    redis.call('HINCRBY', KEYS[1], 'remaining_reads', -1)
  end
end
return {'ok', v[2]}
"#;

// KEYS: 1 note, then the ledger
// ARGV: 1 candidate delete hash, 2 note id, 3 prefix
const DELETE_SCRIPT: &str = r#"
if redis.call('EXISTS', KEYS[1]) == 0 then return 'missing' end
local stored = redis.call('HGET', KEYS[1], 'delete_hash')
if not stored or string.len(stored) ~= 64 or string.len(ARGV[1]) ~= 64 then return 'invalid' end
local different = 0
for index = 1, 64 do
  if string.byte(stored, index) ~= string.byte(ARGV[1], index) then different = 1 end
end
if different ~= 0 then return 'invalid' end
remove_note(KEYS[1], ARGV[2], ARGV[3])
return 'deleted'
"#;

const SHORT_CREATE_SCRIPT: &str = r#"
if redis.call('EXISTS', KEYS[1]) == 0 then return {'missing'} end
local v = redis.call('HMGET', KEYS[1], 'expires_at', 'delete_hash', 'password_protected', 'short_code')
if not v[1] or not v[2] then return {'corrupt'} end
local now = redis.call('TIME')
local now_ms = tonumber(now[1]) * 1000 + math.floor(tonumber(now[2]) / 1000)
if tonumber(v[1]) <= now_ms then redis.call('DEL', KEYS[1]); return {'missing'} end
if string.len(v[2]) ~= 64 or string.len(ARGV[1]) ~= 64 then return {'invalid'} end
local different = 0
for index = 1, 64 do
  if string.byte(v[2], index) ~= string.byte(ARGV[1], index) then different = 1 end
end
if different ~= 0 then return {'invalid'} end
if v[3] ~= '1' then return {'unprotected'} end
if v[4] then return {'exists', v[4]} end
if redis.call('EXISTS', KEYS[2]) ~= 0 then return {'collision'} end
redis.call('SET', KEYS[2], ARGV[3])
redis.call('PEXPIREAT', KEYS[2], v[1])
redis.call('HSET', KEYS[1], 'short_code', ARGV[2])
return {'ok'}
"#;

// KEYS: 1 short; ARGV: 1 prefix. Counts hits and misses per minute (no
// identifiers) and auto-arms the resolve_hardened tripwire on a miss surge.
const SHORT_RESOLVE_SCRIPT: &str = r#"
local now = redis.call('TIME')
local minute = math.floor(tonumber(now[1]) / 60)
local function bump(name)
  local key = ARGV[1] .. 'ctr:' .. name .. ':' .. minute
  local value = redis.call('INCR', key)
  redis.call('EXPIRE', key, 7200)
  return value
end
local function miss()
  local misses = bump('short_resolve_miss')
  local hits = tonumber(redis.call('GET', ARGV[1] .. 'ctr:short_resolve_hit:' .. minute)) or 0
  if misses >= 30 and misses > 4 * hits then
    -- A value without an expiry was set by an operator (`nyanbin-admin
    -- switch`); the automatic ten minutes must not replace that hold.
    local switch = ARGV[1] .. 'switch:resolve_hardened'
    if redis.call('TTL', switch) ~= -1 then
      redis.call('SET', switch, '1', 'EX', 600)
    end
  end
end
local id = redis.call('GET', KEYS[1])
if not id then miss(); return {'missing'} end
local note_key = ARGV[1] .. 'note:' .. id
local v = redis.call('HMGET', note_key, 'protocol', 'expires_at')
if v[1] ~= '1' or not v[2] then redis.call('DEL', KEYS[1]); miss(); return {'missing'} end
local now_ms = tonumber(now[1]) * 1000 + math.floor(tonumber(now[2]) / 1000)
if tonumber(v[2]) <= now_ms then redis.call('DEL', note_key); redis.call('DEL', KEYS[1]); miss(); return {'missing'} end
bump('short_resolve_hit')
return {'ok', id}
"#;

// KEYS: 1 address counter, 2 global counter, 3 block key, 4 disable switch,
//       5 hardened switch
// ARGV: 1 window, 2 address limit, 3 global limit, 4 prefix, 5 op name,
//       6 hardened global (0 = none), 7 client bucket, 8 hardened address
//       limit
// Returns {1, 0} allowed; {0, retry_seconds} limited; {-2, 0} disabled.
// A switch is on only when its value is '1', as `switch_on` reads it.
const RATE_LIMIT_SCRIPT: &str = r#"
local now = redis.call('TIME')
local minute = math.floor(tonumber(now[1]) / 60)
local function bump(name)
  local key = ARGV[4] .. 'ctr:' .. name .. ':' .. minute
  redis.call('INCR', key)
  redis.call('EXPIRE', key, 7200)
end
bump(ARGV[5])
if redis.call('GET', KEYS[4]) == '1' then
  bump(ARGV[5] .. '_disabled')
  return {-2, 0}
end
local function limited(counter_key, record_bucket)
  local ttl = redis.call('TTL', counter_key)
  if ttl < 0 then ttl = tonumber(ARGV[1]) end
  bump(ARGV[5] .. '_limited')
  if record_bucket then
    local hour = math.floor(tonumber(now[1]) / 3600)
    local rej = ARGV[4] .. 'rej:' .. ARGV[5] .. ':' .. hour
    redis.call('ZINCRBY', rej, 1, ARGV[7])
    redis.call('EXPIRE', rej, 7200)
    -- Operator telemetry is advisory. Bound it so address rotation cannot
    -- exhaust Valkey through the rejection path itself.
    local excess = redis.call('ZCARD', rej) - 1024
    if excess > 0 then redis.call('ZREMRANGEBYRANK', rej, 0, excess - 1) end
  end
  return {0, ttl}
end
if redis.call('EXISTS', KEYS[3]) ~= 0 then return limited(KEYS[3], true) end
local address_limit, global_limit = tonumber(ARGV[2]), tonumber(ARGV[3])
if tonumber(ARGV[6]) > 0 and redis.call('GET', KEYS[5]) == '1' then
  address_limit, global_limit = tonumber(ARGV[8]), tonumber(ARGV[6])
end
local global_count = tonumber(redis.call('GET', KEYS[2])) or 0
if global_count >= global_limit then return limited(KEYS[2], false) end
local address_count = redis.call('INCR', KEYS[1])
if address_count == 1 then redis.call('EXPIRE', KEYS[1], ARGV[1]) end
if address_count > address_limit then return limited(KEYS[1], true) end
global_count = redis.call('INCR', KEYS[2])
if global_count == 1 then redis.call('EXPIRE', KEYS[2], ARGV[1]) end
return {1, 0}
"#;

// KEYS: 1 note, then the ledger; ARGV: 1 prefix, 2 note id
const REVOKE_SCRIPT: &str = r#"
if redis.call('EXISTS', KEYS[1]) == 0 then return 0 end
remove_note(KEYS[1], ARGV[2], ARGV[1])
return 1
"#;

// KEYS: the ledger. Returns {1 while more expired notes wait, bytes held}.
const REAP_SCRIPT: &str = r#"
local now = redis.call('TIME')
local more = reap(tonumber(now[1]) * 1000 + math.floor(tonumber(now[2]) / 1000))
return {more and 1 or 0, tonumber(redis.call('GET', meter_key)) or 0}
"#;

// KEYS: the ledger. Sets the meter to the sum of the sizes the ledger holds,
// which repairs a meter that drifted. Returns {bytes, notes}.
const RECOUNT_SCRIPT: &str = r#"
local total, start = 0, 0
while true do
  local ids = redis.call('ZRANGE', expiry_key, start, start + 999)
  if #ids == 0 then break end
  for _, size in ipairs(redis.call('HMGET', sizes_key, unpack(ids))) do
    total = total + (tonumber(size) or 0)
  end
  start = start + 1000
end
redis.call('SET', meter_key, total)
return {total, redis.call('ZCARD', expiry_key)}
"#;

// KEYS: note keys, then the ledger; ARGV: an id and its stored bytes for
// each of those notes, in order. Enters the notes the ledger does not hold
// (stored before it existed, or after its keys were lost) and corrects the
// size of those it holds under another measure, such as the decoded bytes
// that earlier releases recorded. A note deleted since it was measured is
// skipped. Returns {bytes, notes}.
const ADOPT_SCRIPT: &str = r#"
for index = 1, #KEYS - 3 do
  local note_key, id, size = KEYS[index], ARGV[index * 2 - 1], tonumber(ARGV[index * 2])
  local expires_at = tonumber(redis.call('HGET', note_key, 'expires_at'))
  if expires_at then
    local held = tonumber(redis.call('HGET', sizes_key, id))
    if not held then
      hold(id, expires_at, size)
    elseif held ~= size then
      redis.call('HSET', sizes_key, id, size)
      redis.call('INCRBY', meter_key, size - held)
    end
  end
end
return {tonumber(redis.call('GET', meter_key)) or 0, redis.call('ZCARD', expiry_key)}
"#;

/// Fixed bytes a stored note costs besides its envelope: the note hash's
/// other fields and their table entries, the key and its expiry, and the
/// note's two ledger entries. Measured at about 460 bytes for the hash on
/// Valkey 8.1, plus the rest, rounded up.
const NOTE_OVERHEAD_BYTES: u64 = 1024;

/// Estimated bytes a note occupies in Valkey: its envelope as stored
/// (base64url text, about 4/3 of the decoded size), rounded up to the
/// allocator's size class, plus the fixed per-note cost. The storage budget
/// and the ledger count this, so the budget tracks memory rather than the
/// decoded size, which undercounts by half for typical notes.
pub fn stored_footprint(envelope_chars: u64) -> u64 {
    // String header and terminator, rounded up.
    allocation_size(envelope_chars + 16) + NOTE_OVERHEAD_BYTES
}

/// jemalloc's size classes: multiples of 16 up to 128, then four classes
/// per doubling, so a large string can take up to a quarter more than its
/// length.
fn allocation_size(bytes: u64) -> u64 {
    let mut step: u64 = 16;
    while step * 8 < bytes {
        step *= 2;
    }
    bytes.div_ceil(step) * step
}

fn ledger_script(body: &str) -> Script {
    Script::new(&[LEDGER_LUA, body].concat())
}

// `Script::new` hashes its source on every call; build each script once.
static RESERVE: LazyLock<Script> = LazyLock::new(|| Script::new(RESERVE_SCRIPT));
static COMMIT: LazyLock<Script> = LazyLock::new(|| ledger_script(COMMIT_SCRIPT));
static INFO: LazyLock<Script> = LazyLock::new(|| Script::new(INFO_SCRIPT));
static REVEAL: LazyLock<Script> = LazyLock::new(|| ledger_script(REVEAL_SCRIPT));
static DELETE: LazyLock<Script> = LazyLock::new(|| ledger_script(DELETE_SCRIPT));
static SHORT_CREATE: LazyLock<Script> = LazyLock::new(|| Script::new(SHORT_CREATE_SCRIPT));
static SHORT_RESOLVE: LazyLock<Script> = LazyLock::new(|| Script::new(SHORT_RESOLVE_SCRIPT));
static RATE_LIMIT: LazyLock<Script> = LazyLock::new(|| Script::new(RATE_LIMIT_SCRIPT));
static REVOKE: LazyLock<Script> = LazyLock::new(|| ledger_script(REVOKE_SCRIPT));
static REAP: LazyLock<Script> = LazyLock::new(|| ledger_script(REAP_SCRIPT));
static RECOUNT: LazyLock<Script> = LazyLock::new(|| ledger_script(RECOUNT_SCRIPT));
static ADOPT: LazyLock<Script> = LazyLock::new(|| ledger_script(ADOPT_SCRIPT));

pub const SWITCH_NAMES: [&str; 4] = [
    "writes_off",
    "short_off",
    "writes_small_only",
    "resolve_hardened",
];

#[derive(Clone)]
pub struct Store {
    manager: ConnectionManager,
    prefix: String,
    timeout: Duration,
}

/// A Valkey command failed, timed out, or answered in an unexpected shape.
/// The cause is dropped on purpose: callers map this to their own error, and
/// nothing about a request can reach a log or a response through it.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct StoreError;

impl std::fmt::Display for StoreError {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        formatter.write_str("Valkey command failed")
    }
}

impl std::error::Error for StoreError {}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ReserveResult {
    Created { expires_at: u64 },
    Collision,
}
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum CommitResult {
    Created,
    Missing,
    Mismatch,
    Collision,
    /// Storage budget brownout: the commit was rejected under pressure.
    Pressure,
    /// Per-client hourly byte quota exhausted; retry after the given seconds.
    QuotaExceeded {
        retry_after: u64,
    },
}
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ShortCreateResult {
    Created,
    Exists { code: String },
    Collision,
    Missing,
    Invalid,
    Unprotected,
}
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum DeleteResult {
    Deleted,
    Missing,
    Invalid,
}
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum RateDecision {
    Allowed,
    Limited {
        retry_after: u64,
    },
    /// The operation's kill switch is armed.
    Disabled,
}

/// Operator kill switches, stored as plain keys so `nyanbin-admin` can flip
/// them without restarting the service.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub struct Switches {
    pub writes_off: bool,
    pub short_off: bool,
    pub writes_small_only: bool,
    pub resolve_hardened: bool,
}

/// Inputs for commit-time storage accounting. The budget thresholds count
/// stored bytes, like `stored_bytes`; the small-note threshold and the
/// hourly quota count decoded envelope bytes, like `envelope_bytes`.
#[derive(Debug, Clone)]
pub struct CommitQuota {
    pub envelope_bytes: u64,
    pub stored_bytes: u64,
    pub budget_bytes: u64,
    pub soft_bytes: u64,
    pub hard_bytes: u64,
    pub small_bytes: u64,
    pub bucket_quota: u64,
    /// Pseudonymous client bucket; empty disables per-client byte quotas.
    pub client_bucket: String,
}

/// One rate-limit check. `disable_switch` is None for operations without a
/// kill switch; `hardened` holds the limits that replace `limit` while the
/// `resolve_hardened` tripwire is armed, for operations it guards.
#[derive(Debug, Clone, Copy)]
pub struct RateCheck<'a> {
    pub operation: &'a str,
    pub bucket: &'a str,
    pub window: Duration,
    pub limit: OpLimit,
    pub disable_switch: Option<&'a str>,
    pub hardened: Option<OpLimit>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct MeterSnapshot {
    pub bytes: u64,
    pub notes: u64,
}

impl MeterSnapshot {
    /// From a ledger script's `{meter, notes}` reply.
    fn from_reply((bytes, notes): (i64, u64)) -> Self {
        Self {
            bytes: bytes.max(0) as u64,
            notes,
        }
    }
}

impl Store {
    pub async fn connect(
        url: &str,
        prefix: String,
        command_timeout: Duration,
    ) -> Result<Self, String> {
        let client =
            redis::Client::open(url).map_err(|_| "invalid NYANBIN_REDIS_URL".to_string())?;
        // The manager's built-in defaults (500 ms per response, 1 s per
        // connection attempt) would otherwise cap the configured timeout.
        let manager_config = ConnectionManagerConfig::new()
            .set_connection_timeout(Some(command_timeout))
            .set_response_timeout(Some(command_timeout));
        let connecting = ConnectionManager::new_with_config(client, manager_config);
        let manager = timeout(command_timeout, connecting)
            .await
            .map_err(|_| "timed out connecting to Valkey".to_string())?
            .map_err(|_| "could not connect to Valkey".to_string())?;
        Ok(Self {
            manager,
            prefix,
            timeout: command_timeout,
        })
    }

    fn reservation_key(&self, id: &str) -> String {
        format!("{}reservation:{id}", self.prefix)
    }
    fn note_key(&self, id: &str) -> String {
        format!("{}note:{id}", self.prefix)
    }
    fn short_key(&self, code: &str) -> String {
        format!("{}short:{code}", self.prefix)
    }
    fn rate_key(&self, operation: &str, bucket: &str) -> String {
        format!("{}rate:{operation}:{bucket}", self.prefix)
    }
    /// The storage ledger: the last three KEYS of every `ledger_script`.
    fn ledger_keys(&self) -> [String; 3] {
        [
            format!("{}meter:bytes", self.prefix),
            format!("{}meter:expiry", self.prefix),
            format!("{}meter:sizes", self.prefix),
        ]
    }
    fn switch_key(&self, name: &str) -> String {
        format!("{}switch:{name}", self.prefix)
    }
    fn block_key(&self, bucket: &str) -> String {
        format!("{}block:{bucket}", self.prefix)
    }

    async fn timed<T>(
        &self,
        future: impl Future<Output = redis::RedisResult<T>>,
    ) -> Result<T, StoreError> {
        timeout(self.timeout, future)
            .await
            .map_err(|_| StoreError)?
            .map_err(|_| StoreError)
    }

    pub async fn ping(&self) -> Result<(), StoreError> {
        let mut connection = self.manager.clone();
        let response: String = self
            .timed(redis::cmd("PING").query_async(&mut connection))
            .await?;
        if response == "PONG" {
            Ok(())
        } else {
            Err(StoreError)
        }
    }

    pub async fn reserve(
        &self,
        id: &str,
        expires_in: Duration,
        max_reads: Option<u32>,
        delete_hash: &str,
        ttl: Duration,
    ) -> Result<ReserveResult, StoreError> {
        let mut connection = self.manager.clone();
        let max_reads = max_reads.map(|v| v.to_string()).unwrap_or_default();
        let result: Vec<String> = self
            .timed(
                RESERVE
                    .key(self.reservation_key(id))
                    .key(self.note_key(id))
                    .arg(expires_in.as_secs())
                    .arg(max_reads)
                    .arg(delete_hash)
                    .arg(ttl.as_secs())
                    .invoke_async(&mut connection),
            )
            .await?;
        match result.first().map(String::as_str) {
            Some("ok") if result.len() == 2 => Ok(ReserveResult::Created {
                expires_at: result[1].parse().map_err(|_| StoreError)?,
            }),
            Some("collision") if result.len() == 1 => Ok(ReserveResult::Collision),
            _ => Err(StoreError),
        }
    }

    pub async fn commit(
        &self,
        id: &str,
        lifecycle: &Lifecycle,
        delete_hash: &str,
        envelope: &str,
        password_protected: bool,
        quota: &CommitQuota,
    ) -> Result<CommitResult, StoreError> {
        let mut connection = self.manager.clone();
        let max_reads = lifecycle
            .max_reads
            .map(|v| v.to_string())
            .unwrap_or_default();
        let result: Vec<String> = self
            .timed(
                COMMIT
                    .key(self.reservation_key(id))
                    .key(self.note_key(id))
                    .key(self.switch_key("writes_small_only"))
                    .key(&self.ledger_keys())
                    .arg(lifecycle.expires_at)
                    .arg(max_reads)
                    .arg(delete_hash)
                    .arg(envelope)
                    .arg(if password_protected { "1" } else { "0" })
                    .arg(quota.envelope_bytes)
                    .arg(quota.budget_bytes)
                    .arg(quota.soft_bytes)
                    .arg(quota.hard_bytes)
                    .arg(&self.prefix)
                    .arg(quota.small_bytes)
                    .arg(quota.bucket_quota)
                    .arg(&quota.client_bucket)
                    .arg(id)
                    .arg(quota.stored_bytes)
                    .invoke_async(&mut connection),
            )
            .await?;
        match result.first().map(String::as_str) {
            Some("ok") => Ok(CommitResult::Created),
            Some("missing") => Ok(CommitResult::Missing),
            Some("mismatch") => Ok(CommitResult::Mismatch),
            Some("collision") => Ok(CommitResult::Collision),
            Some("pressure") => Ok(CommitResult::Pressure),
            Some("bucket") if result.len() == 2 => Ok(CommitResult::QuotaExceeded {
                retry_after: result[1].parse().map_err(|_| StoreError)?,
            }),
            _ => Err(StoreError),
        }
    }

    pub async fn info(&self, id: &str) -> Result<Option<StoredInfo>, StoreError> {
        let mut connection = self.manager.clone();
        let values: Vec<String> = self
            .timed(INFO.key(self.note_key(id)).invoke_async(&mut connection))
            .await?;
        match values.first().map(String::as_str) {
            Some("missing") => Ok(None),
            Some("ok") if values.len() == 5 => {
                let expires_at = values[1].parse().map_err(|_| StoreError)?;
                let max_reads = optional_u32(&values[2])?;
                let remaining_reads = optional_u32(&values[3])?;
                let password_protected = values[4] == "1";
                Ok(Some(StoredInfo {
                    expires_at,
                    max_reads,
                    remaining_reads,
                    password_protected,
                }))
            }
            _ => Err(StoreError),
        }
    }

    pub async fn reveal(&self, id: &str) -> Result<Option<String>, StoreError> {
        let mut connection = self.manager.clone();
        let mut values: Vec<String> = self
            .timed(
                REVEAL
                    .key(self.note_key(id))
                    .key(&self.ledger_keys())
                    .arg(id)
                    .arg(&self.prefix)
                    .invoke_async(&mut connection),
            )
            .await?;
        match values.first().map(String::as_str) {
            Some("missing") => Ok(None),
            Some("ok") if values.len() == 2 => Ok(values.pop()),
            _ => Err(StoreError),
        }
    }

    pub async fn delete(&self, id: &str, candidate_hash: &str) -> Result<DeleteResult, StoreError> {
        let mut connection = self.manager.clone();
        let result: String = self
            .timed(
                DELETE
                    .key(self.note_key(id))
                    .key(&self.ledger_keys())
                    .arg(candidate_hash)
                    .arg(id)
                    .arg(&self.prefix)
                    .invoke_async(&mut connection),
            )
            .await?;
        match result.as_str() {
            "deleted" => Ok(DeleteResult::Deleted),
            "missing" => Ok(DeleteResult::Missing),
            "invalid" => Ok(DeleteResult::Invalid),
            _ => Err(StoreError),
        }
    }

    pub async fn create_short(
        &self,
        id: &str,
        candidate_hash: &str,
        code: &str,
    ) -> Result<ShortCreateResult, StoreError> {
        let mut connection = self.manager.clone();
        let mut result: Vec<String> = self
            .timed(
                SHORT_CREATE
                    .key(self.note_key(id))
                    .key(self.short_key(code))
                    .arg(candidate_hash)
                    .arg(code)
                    .arg(id)
                    .invoke_async(&mut connection),
            )
            .await?;
        match result.first().map(String::as_str) {
            Some("ok") if result.len() == 1 => Ok(ShortCreateResult::Created),
            Some("exists") if result.len() == 2 => Ok(ShortCreateResult::Exists {
                code: result.swap_remove(1),
            }),
            Some("collision") if result.len() == 1 => Ok(ShortCreateResult::Collision),
            Some("missing") if result.len() == 1 => Ok(ShortCreateResult::Missing),
            Some("invalid") if result.len() == 1 => Ok(ShortCreateResult::Invalid),
            Some("unprotected") if result.len() == 1 => Ok(ShortCreateResult::Unprotected),
            _ => Err(StoreError),
        }
    }

    pub async fn resolve_short(&self, code: &str) -> Result<Option<String>, StoreError> {
        let mut connection = self.manager.clone();
        let mut values: Vec<String> = self
            .timed(
                SHORT_RESOLVE
                    .key(self.short_key(code))
                    .arg(&self.prefix)
                    .invoke_async(&mut connection),
            )
            .await?;
        match values.first().map(String::as_str) {
            Some("missing") if values.len() == 1 => Ok(None),
            Some("ok") if values.len() == 2 => Ok(values.pop()),
            _ => Err(StoreError),
        }
    }

    pub async fn rate_limit(&self, check: RateCheck<'_>) -> Result<RateDecision, StoreError> {
        let mut connection = self.manager.clone();
        // A switch name that is never set, for operations without one.
        let disable_key = self.switch_key(check.disable_switch.unwrap_or("none"));
        let counts: Vec<i64> = self
            .timed(
                RATE_LIMIT
                    .key(format!(
                        "{}rate:{}:address:{}",
                        self.prefix, check.operation, check.bucket
                    ))
                    .key(self.rate_key(check.operation, "global"))
                    .key(self.block_key(check.bucket))
                    .key(disable_key)
                    .key(self.switch_key("resolve_hardened"))
                    .arg(check.window.as_secs())
                    .arg(check.limit.address)
                    .arg(check.limit.global)
                    .arg(&self.prefix)
                    .arg(check.operation)
                    .arg(check.hardened.map_or(0, |limit| limit.global))
                    .arg(check.bucket)
                    .arg(check.hardened.map_or(0, |limit| limit.address))
                    .invoke_async(&mut connection),
            )
            .await?;
        match counts.as_slice() {
            [1, _] => Ok(RateDecision::Allowed),
            [0, retry] => Ok(RateDecision::Limited {
                retry_after: u64::try_from(*retry).unwrap_or(1).max(1),
            }),
            [-2, _] => Ok(RateDecision::Disabled),
            _ => Err(StoreError),
        }
    }

    pub async fn switches(&self) -> Result<Switches, StoreError> {
        let mut connection = self.manager.clone();
        let values: Vec<Option<String>> = self
            .timed(
                redis::cmd("MGET")
                    .arg(self.switch_key("writes_off"))
                    .arg(self.switch_key("short_off"))
                    .arg(self.switch_key("writes_small_only"))
                    .arg(self.switch_key("resolve_hardened"))
                    .query_async(&mut connection),
            )
            .await?;
        match values.as_slice() {
            [writes, short, small, hardened] => Ok(Switches {
                writes_off: switch_on(writes),
                short_off: switch_on(short),
                writes_small_only: switch_on(small),
                resolve_hardened: switch_on(hardened),
            }),
            _ => Err(StoreError),
        }
    }

    pub async fn set_switch(&self, name: &str, enabled: bool) -> Result<(), StoreError> {
        if !SWITCH_NAMES.contains(&name) {
            return Err(StoreError);
        }
        let mut connection = self.manager.clone();
        if enabled {
            let _: String = self
                .timed(
                    redis::cmd("SET")
                        .arg(self.switch_key(name))
                        .arg("1")
                        .query_async(&mut connection),
                )
                .await?;
        } else {
            let _: i64 = self
                .timed(
                    redis::cmd("DEL")
                        .arg(self.switch_key(name))
                        .query_async(&mut connection),
                )
                .await?;
        }
        Ok(())
    }

    pub async fn block_bucket(&self, bucket: &str, ttl: Duration) -> Result<(), StoreError> {
        let mut connection = self.manager.clone();
        let _: String = self
            .timed(
                redis::cmd("SET")
                    .arg(self.block_key(bucket))
                    .arg("1")
                    .arg("EX")
                    .arg(ttl.as_secs().max(1))
                    .query_async(&mut connection),
            )
            .await?;
        Ok(())
    }

    pub async fn unblock_bucket(&self, bucket: &str) -> Result<bool, StoreError> {
        let mut connection = self.manager.clone();
        let removed: i64 = self
            .timed(
                redis::cmd("DEL")
                    .arg(self.block_key(bucket))
                    .query_async(&mut connection),
            )
            .await?;
        Ok(removed == 1)
    }

    pub async fn blocked_bucket_count(&self) -> Result<u64, StoreError> {
        Ok(self
            .scan_keys(&format!("{}block:*", self.prefix))
            .await?
            .len() as u64)
    }

    /// Stored bytes held right now, after releasing whatever has expired.
    pub async fn meter_bytes(&self) -> Result<u64, StoreError> {
        let mut connection = self.manager.clone();
        loop {
            let (more, bytes): (i64, i64) = self
                .timed(REAP.key(&self.ledger_keys()).invoke_async(&mut connection))
                .await?;
            if more == 0 {
                return Ok(bytes.max(0) as u64);
            }
        }
    }

    /// The periodic repair: releases what has expired, then re-sums the
    /// meter from the ledger, which corrects a meter that drifted. Each step
    /// is one atomic script, so a commit, reveal, or delete that runs in
    /// between is never overwritten.
    pub async fn recount_meter(&self) -> Result<MeterSnapshot, StoreError> {
        self.meter_bytes().await?;
        let mut connection = self.manager.clone();
        let reply = self
            .timed(
                RECOUNT
                    .key(&self.ledger_keys())
                    .invoke_async(&mut connection),
            )
            .await?;
        Ok(MeterSnapshot::from_reply(reply))
    }

    /// Full reconciliation, run at startup and by `nyanbin-admin resync`: a
    /// recount, then a pass over every stored note that enters the notes
    /// the ledger does not hold and re-measures the rest with
    /// `stored_footprint`. The pass scans the whole keyspace, so the
    /// periodic repair leaves it out.
    pub async fn resync_meter(&self) -> Result<MeterSnapshot, StoreError> {
        let mut snapshot = self.recount_meter().await?;
        let mut connection = self.manager.clone();
        let ledger = self.ledger_keys();
        let note_prefix = self.note_key("");
        let keys = self.scan_keys(&format!("{note_prefix}*")).await?;
        for page in keys.chunks(200) {
            let mut measure = redis::pipe();
            for key in page {
                measure.cmd("HSTRLEN").arg(key).arg("envelope");
            }
            let lengths: Vec<u64> = self.timed(measure.query_async(&mut connection)).await?;
            let mut note_keys = Vec::with_capacity(page.len());
            let mut sizes = Vec::with_capacity(page.len() * 2);
            // A length of zero is a note deleted since the scan.
            for (key, length) in page.iter().zip(lengths).filter(|(_, length)| *length > 0) {
                note_keys.push(key.as_str());
                sizes.push(key[note_prefix.len()..].to_string());
                sizes.push(stored_footprint(length).to_string());
            }
            if note_keys.is_empty() {
                continue;
            }
            let reply = self
                .timed(
                    ADOPT
                        .key(note_keys)
                        .key(&ledger)
                        .arg(sizes)
                        .invoke_async(&mut connection),
                )
                .await?;
            snapshot = MeterSnapshot::from_reply(reply);
        }
        Ok(snapshot)
    }

    /// Valkey's `maxmemory` (0 when unlimited), or None when it cannot be
    /// read, as on managed services that disable `CONFIG`.
    pub async fn max_memory(&self) -> Option<u64> {
        let mut connection = self.manager.clone();
        let reply: Vec<String> = self
            .timed(
                redis::cmd("CONFIG")
                    .arg("GET")
                    .arg("maxmemory")
                    .query_async(&mut connection),
            )
            .await
            .ok()?;
        reply.get(1)?.parse().ok()
    }

    /// Operator revocation: deletes a note (and its short code) without a
    /// delete token. Returns true when the note existed.
    pub async fn revoke(&self, id: &str) -> Result<bool, StoreError> {
        let mut connection = self.manager.clone();
        let removed: i64 = self
            .timed(
                REVOKE
                    .key(self.note_key(id))
                    .key(&self.ledger_keys())
                    .arg(&self.prefix)
                    .arg(id)
                    .invoke_async(&mut connection),
            )
            .await?;
        Ok(removed == 1)
    }

    /// Reads recent per-minute operation counters (newest first), for
    /// `nyanbin-admin stats`. Counter values only; no client identifiers.
    pub async fn recent_counters(
        &self,
        operation: &str,
        minutes: u64,
    ) -> Result<Vec<(u64, u64)>, StoreError> {
        let mut connection = self.manager.clone();
        let now: (u64, u64) = self
            .timed(redis::cmd("TIME").query_async(&mut connection))
            .await?;
        let current_minute = now.0 / 60;
        let mut output = Vec::with_capacity(minutes as usize);
        for offset in 0..minutes {
            let minute = current_minute.saturating_sub(offset);
            let key = format!("{}ctr:{operation}:{minute}", self.prefix);
            let value: Option<u64> = self
                .timed(redis::cmd("GET").arg(&key).query_async(&mut connection))
                .await?;
            output.push((minute, value.unwrap_or(0)));
        }
        Ok(output)
    }

    /// Top rate-limited pseudonymous buckets for the current and previous
    /// hour: the operator-facing view for `nyanbin-admin block`.
    pub async fn top_rejected_buckets(
        &self,
        operation: &str,
        limit: usize,
    ) -> Result<Vec<(String, u64)>, StoreError> {
        let mut connection = self.manager.clone();
        let now: (u64, u64) = self
            .timed(redis::cmd("TIME").query_async(&mut connection))
            .await?;
        let hour = now.0 / 3600;
        let mut merged: Vec<(String, u64)> = Vec::new();
        for h in [hour, hour.saturating_sub(1)] {
            let key = format!("{}rej:{operation}:{h}", self.prefix);
            let entries: Vec<(String, u64)> = self
                .timed(
                    redis::cmd("ZREVRANGE")
                        .arg(&key)
                        .arg(0)
                        .arg(limit.saturating_sub(1))
                        .arg("WITHSCORES")
                        .query_async(&mut connection),
                )
                .await?;
            for (bucket, count) in entries {
                match merged.iter_mut().find(|(b, _)| *b == bucket) {
                    Some((_, total)) => *total += count,
                    None => merged.push((bucket, count)),
                }
            }
        }
        merged.sort_by_key(|entry| std::cmp::Reverse(entry.1));
        merged.truncate(limit);
        Ok(merged)
    }

    async fn scan_keys(&self, pattern: &str) -> Result<Vec<String>, StoreError> {
        let mut connection = self.manager.clone();
        let mut cursor: u64 = 0;
        let mut output = Vec::new();
        loop {
            let (next, keys): (u64, Vec<String>) = self
                .timed(
                    redis::cmd("SCAN")
                        .arg(cursor)
                        .arg("MATCH")
                        .arg(pattern)
                        .arg("COUNT")
                        .arg(200)
                        .query_async(&mut connection),
                )
                .await?;
            output.extend(keys);
            cursor = next;
            if cursor == 0 {
                return Ok(output);
            }
        }
    }
}

fn switch_on(value: &Option<String>) -> bool {
    value.as_deref() == Some("1")
}

fn optional_u32(value: &str) -> Result<Option<u32>, StoreError> {
    if value.is_empty() {
        Ok(None)
    } else {
        value.parse().map(Some).map_err(|_| StoreError)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn parses_optional_read_counts() {
        assert_eq!(optional_u32("").unwrap(), None);
        assert_eq!(optional_u32("3").unwrap(), Some(3));
        assert!(optional_u32("-1").is_err());
    }
    #[test]
    fn short_create_script_gates_on_password_protection() {
        let gate = SHORT_CREATE_SCRIPT
            .find("if v[3] ~= '1' then return {'unprotected'} end")
            .unwrap();
        let set = SHORT_CREATE_SCRIPT
            .find("redis.call('SET', KEYS[2]")
            .unwrap();
        assert!(gate < set);
    }
    #[test]
    fn short_resolve_script_self_heals_dead_notes() {
        assert!(SHORT_RESOLVE_SCRIPT.contains("redis.call('DEL', KEYS[1])"));
        assert!(SHORT_RESOLVE_SCRIPT.contains("return {'ok', id}"));
    }
    #[test]
    fn short_resolve_tripwire_arms_on_miss_surge_only() {
        assert!(SHORT_RESOLVE_SCRIPT.contains("misses >= 30 and misses > 4 * hits"));
        assert!(SHORT_RESOLVE_SCRIPT.contains("'EX', 600"));
        // An operator's hold has no expiry and is never replaced.
        let guard = SHORT_RESOLVE_SCRIPT
            .find("redis.call('TTL', switch) ~= -1")
            .unwrap();
        assert!(guard < SHORT_RESOLVE_SCRIPT.find("'EX', 600").unwrap());
        // Counters carry only the minute stamp, never an identifier.
        assert!(SHORT_RESOLVE_SCRIPT.contains("bump('short_resolve_miss')"));
        assert!(SHORT_RESOLVE_SCRIPT.contains("ctr:short_resolve_hit"));
        assert!(SHORT_RESOLVE_SCRIPT.contains(".. minute"));
    }
    #[test]
    fn rate_limit_script_returns_ttl_and_supports_switches() {
        assert!(RATE_LIMIT_SCRIPT.contains("return {0, ttl}"));
        assert!(RATE_LIMIT_SCRIPT.contains("return {1, 0}"));
        assert!(RATE_LIMIT_SCRIPT.contains("return {-2, 0}"));
        // Blocked buckets are refused before any counter increments.
        let block = RATE_LIMIT_SCRIPT.find("KEYS[3]").unwrap();
        let incr = RATE_LIMIT_SCRIPT
            .find("redis.call('INCR', KEYS[1])")
            .unwrap();
        assert!(block < incr);
        // The tripwire cuts the per-client cap along with the global one.
        assert!(
            RATE_LIMIT_SCRIPT
                .contains("address_limit, global_limit = tonumber(ARGV[8]), tonumber(ARGV[6])")
        );
    }
    #[test]
    fn commit_script_releases_expired_notes_before_measuring() {
        let reap = COMMIT_SCRIPT
            .find("if not reap(now_ms) then break end")
            .unwrap();
        let budget = COMMIT_SCRIPT.find("meter + stored > budget").unwrap();
        assert!(reap < budget);
        assert!(COMMIT_SCRIPT.contains("hold(ARGV[14], ARGV[1], stored)"));
        assert!(COMMIT_SCRIPT.contains("used + size > quota"));
    }
    #[test]
    fn stored_footprint_covers_measured_valkey_memory() {
        // MEMORY USAGE of real note hashes on Valkey 8.1 (jemalloc 5.3), by
        // envelope length. The estimate must cover each one; what it adds on
        // top is the share for the ledger entries and the key's expiry.
        for (envelope_chars, measured) in [
            (531, 1_096),
            (2_570, 3_528),
            (45_492, 49_608),
            (173_768, 197_064),
        ] {
            let estimate = stored_footprint(envelope_chars);
            assert!(estimate >= measured, "{envelope_chars}: {estimate}");
            assert!(
                estimate - measured < NOTE_OVERHEAD_BYTES,
                "{envelope_chars}"
            );
        }
    }
    #[test]
    fn allocation_size_follows_jemalloc_size_classes() {
        assert_eq!(allocation_size(1), 16);
        assert_eq!(allocation_size(128), 128);
        assert_eq!(allocation_size(129), 160);
        assert_eq!(allocation_size(640), 640);
        assert_eq!(allocation_size(641), 768);
        assert_eq!(allocation_size(1_025), 1_280);
        assert_eq!(allocation_size(1 << 20), 1 << 20);
        assert_eq!(allocation_size((1 << 20) + 1), (1 << 20) + (1 << 18));
    }
    #[test]
    fn switch_values_require_exact_flag() {
        assert!(switch_on(&Some("1".into())));
        assert!(!switch_on(&Some("0".into())));
        assert!(!switch_on(&Some("yes".into())));
        assert!(!switch_on(&None));
    }
    #[test]
    fn switch_names_match_documented_surface() {
        assert!(SWITCH_NAMES.contains(&"writes_off"));
        assert!(SWITCH_NAMES.contains(&"short_off"));
        assert!(SWITCH_NAMES.contains(&"writes_small_only"));
        assert!(SWITCH_NAMES.contains(&"resolve_hardened"));
    }
}

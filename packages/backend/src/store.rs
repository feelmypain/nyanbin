//! Everything the server keeps in Valkey. A note is in one of three states,
//! and each script below moves it in a single step:
//!
//! - reserved: `reservation:{id}` holds the lifecycle and the delete hash
//!   for a short time, until commit or until it runs out;
//! - stored: `note:{id}` holds the envelope, with at least one read left;
//! - gone: neither key exists, after the last read, a delete, a revocation,
//!   or the expiry that Valkey enforces on the key itself.

use redis::{
    Cmd, FromRedisValue, Pipeline, RedisResult, Script, ScriptInvocation,
    aio::{ConnectionManager, ConnectionManagerConfig},
};
use std::{future::Future, str::FromStr, sync::LazyLock, time::Duration};
use tokio::time::timeout;

use crate::{
    config::{Config, PROTOCOL_VERSION, SMALL_NOTE_BYTES},
    note::{CommitRequest, InfoLifecycle, InfoResponse, decoded_len},
    rate_limit::Operation,
};

/// Starts every script. `ARGV[1]` is always the key prefix.
const COMMON_LUA: &str = r#"
local prefix = ARGV[1]
local clock = redis.call('TIME')
local now = tonumber(clock[1])
local now_ms = now * 1000 + math.floor(tonumber(clock[2]) / 1000)
-- Adds one to a counter for the current minute. Its name never holds
-- anything about the client.
local function count(name)
  local key = prefix .. 'ctr:' .. name .. ':' .. math.floor(now / 60)
  local total = redis.call('INCR', key)
  redis.call('EXPIRE', key, 7200)
  return total
end
-- The state of a note: 'missing', 'corrupt', or 'ok' followed by its expiry
-- time and the fields asked for.
local function read_note(key, ...)
  if redis.call('EXISTS', key) == 0 then return 'missing' end
  local fields = redis.call('HMGET', key, 'protocol', 'expires_at', ...)
  if fields[1] ~= '1' or not fields[2] then return 'corrupt' end
  if tonumber(fields[2]) <= now_ms then
    redis.call('DEL', key)
    return 'missing'
  end
  return 'ok', unpack(fields, 2)
end
-- Compares every character, so the time taken says nothing about a match.
local function same_hash(stored, offered)
  if not stored or string.len(stored) ~= 64 or string.len(offered) ~= 64 then return false end
  local different = 0
  for index = 1, 64 do
    if string.byte(stored, index) ~= string.byte(offered, index) then different = 1 end
  end
  return different == 0
end
"#;

// The storage ledger. Every script that adds or removes stored bytes changes
// its three keys together:
//   meter   the bytes held, which the storage guard compares to the budget
//   expiry  sorted set of note id by expiry time, so notes that Valkey
//           expires on its own can be found and released
//   sizes   hash of note id to the bytes it holds
const LEDGER_LUA: &str = r#"
local meter_key, expiry_key, sizes_key = prefix .. 'meter:bytes', prefix .. 'meter:expiry', prefix .. 'meter:sizes'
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
local function remove_note(note_key, id)
  local short_code = redis.call('HGET', note_key, 'short_code')
  if short_code then redis.call('DEL', prefix .. 'short:' .. short_code) end
  redis.call('DEL', note_key)
  release(id)
end
-- Releases notes whose expiry has passed, oldest first, at most 1000 per
-- call. Returns true when the batch was full, so more may be waiting.
local function reap()
  local expired = redis.call('ZRANGEBYSCORE', expiry_key, '-inf', now_ms, 'LIMIT', 0, 1000)
  for _, id in ipairs(expired) do release(id) end
  return #expired == 1000
end
"#;

// KEYS: 1 reservation, 2 note
// ARGV: 2 seconds the note lives, 3 max_reads, 4 delete hash, 5 seconds the
//       reservation lives
const RESERVE_SCRIPT: &str = r#"
if redis.call('EXISTS', KEYS[1]) ~= 0 or redis.call('EXISTS', KEYS[2]) ~= 0 then return {'collision'} end
local expires_at = string.format('%.0f', now_ms + tonumber(ARGV[2]) * 1000)
redis.call('HSET', KEYS[1], 'expires_at', expires_at, 'max_reads', ARGV[3], 'delete_hash', ARGV[4])
redis.call('EXPIRE', KEYS[1], ARGV[5])
return {'ok', expires_at}
"#;

// KEYS: 1 reservation, 2 note, 3 writes_small_only switch
// ARGV: 2 note id, 3 expires_at, 4 max_reads, 5 delete hash, 6 envelope,
//       7 password, 8 envelope bytes, 9 stored bytes, 10 budget, 11 small,
//       12 client's hourly quota, 13 client bucket
// The budget and the ledger count stored bytes (`stored_footprint`); the
// small-note threshold and the hourly quota count decoded envelope bytes,
// the unit clients see in `maxEnvelopeBytes`.
const COMMIT_SCRIPT: &str = r#"
if redis.call('EXISTS', KEYS[2]) ~= 0 then return {'collision'} end
if redis.call('EXISTS', KEYS[1]) == 0 then return {'missing'} end
local reserved = redis.call('HMGET', KEYS[1], 'expires_at', 'max_reads', 'delete_hash')
if reserved[1] ~= ARGV[3] or reserved[2] ~= ARGV[4] or reserved[3] ~= ARGV[5] then return {'mismatch'} end
if tonumber(ARGV[3]) <= now_ms then
  redis.call('DEL', KEYS[1])
  return {'missing'}
end
-- Release what has expired before measuring. A mass expiry larger than one
-- batch drains over up to ten batches here; later commits and the periodic
-- pass release whatever is left.
for _ = 1, 10 do
  if not reap() then break end
end
local size, stored, budget = tonumber(ARGV[8]), tonumber(ARGV[9]), tonumber(ARGV[10])
local large = size > tonumber(ARGV[11])
local meter = tonumber(redis.call('GET', meter_key)) or 0
-- From 90% of the budget only small notes are taken, from 98% none.
local soft, hard = math.floor(budget / 10) * 9, math.floor(budget / 50) * 49
if (large and redis.call('GET', KEYS[3]) == '1')
  or (budget > 0 and (meter >= hard or meter + stored > budget or (large and meter >= soft))) then
  count('commit_pressure')
  return {'pressure'}
end
local quota = tonumber(ARGV[12])
if quota > 0 then
  local bucket_key = prefix .. 'bytes:' .. math.floor(now / 3600) .. ':' .. ARGV[13]
  local used = tonumber(redis.call('GET', bucket_key)) or 0
  if used + size > quota then
    count('commit_quota')
    return {'quota', tostring(3600 - now % 3600)}
  end
  redis.call('INCRBY', bucket_key, size)
  redis.call('EXPIRE', bucket_key, 7200)
end
redis.call('HSET', KEYS[2], 'protocol', '1', 'envelope', ARGV[6], 'expires_at', ARGV[3], 'max_reads', ARGV[4], 'remaining_reads', ARGV[4], 'delete_hash', ARGV[5], 'password_protected', ARGV[7])
redis.call('PEXPIREAT', KEYS[2], ARGV[3])
redis.call('DEL', KEYS[1])
hold(ARGV[2], ARGV[3], stored)
return {'ok'}
"#;

// KEYS: 1 note
const INFO_SCRIPT: &str = r#"
local state, expires_at, max_reads, remaining, protected = read_note(KEYS[1], 'max_reads', 'remaining_reads', 'password_protected')
if state ~= 'ok' then return {state} end
if not max_reads or not remaining then return {'corrupt'} end
return {'ok', expires_at, max_reads, remaining, protected or '0'}
"#;

// KEYS: 1 note; ARGV: 2 note id
const REVEAL_SCRIPT: &str = r#"
local state, _, envelope, max_reads, remaining = read_note(KEYS[1], 'envelope', 'max_reads', 'remaining_reads')
if state ~= 'ok' then return {state} end
if not envelope or not max_reads or not remaining then return {'corrupt'} end
-- A note without a limit has an empty one.
if max_reads ~= '' then
  local left = tonumber(remaining) or 0
  if left > 1 then
    redis.call('HINCRBY', KEYS[1], 'remaining_reads', -1)
  else
    remove_note(KEYS[1], ARGV[2])
    if left < 1 then return {'missing'} end
  end
end
return {'ok', envelope}
"#;

// KEYS: 1 note; ARGV: 2 note id, 3 hash of the token offered
const DELETE_SCRIPT: &str = r#"
local state, _, delete_hash = read_note(KEYS[1], 'delete_hash')
if state ~= 'ok' then return {state} end
if not same_hash(delete_hash, ARGV[3]) then return {'forbidden'} end
remove_note(KEYS[1], ARGV[2])
return {'ok'}
"#;

// KEYS: 1 note; ARGV: 2 note id
const REVOKE_SCRIPT: &str = r#"
if redis.call('EXISTS', KEYS[1]) == 0 then return {'missing'} end
remove_note(KEYS[1], ARGV[2])
return {'ok'}
"#;

// KEYS: 1 note, 2 short; ARGV: 2 note id, 3 hash of the token offered, 4 code
const SHORT_CREATE_SCRIPT: &str = r#"
local state, expires_at, delete_hash, protected, code = read_note(KEYS[1], 'delete_hash', 'password_protected', 'short_code')
if state ~= 'ok' then return {state} end
if not same_hash(delete_hash, ARGV[3]) then return {'forbidden'} end
if protected ~= '1' then return {'unprotected'} end
if code then return {'exists', code} end
if redis.call('EXISTS', KEYS[2]) ~= 0 then return {'collision'} end
redis.call('SET', KEYS[2], ARGV[2])
redis.call('PEXPIREAT', KEYS[2], expires_at)
redis.call('HSET', KEYS[1], 'short_code', ARGV[4])
return {'ok'}
"#;

// KEYS: 1 short. Counts hits and misses per minute, and arms the
// resolve_hardened tripwire when misses surge.
const SHORT_RESOLVE_SCRIPT: &str = r#"
local id = redis.call('GET', KEYS[1])
if id then
  if read_note(prefix .. 'note:' .. id) == 'ok' then
    count('short_resolve_hit')
    return {'ok', id}
  end
  redis.call('DEL', KEYS[1])
end
local misses = count('short_resolve_miss')
local hits = tonumber(redis.call('GET', prefix .. 'ctr:short_resolve_hit:' .. math.floor(now / 60))) or 0
if misses >= 30 and misses > 4 * hits then
  -- A value without an expiry was set by an operator (`nyanbin-admin
  -- switch`); the automatic ten minutes must not replace that hold.
  local switch = prefix .. 'switch:resolve_hardened'
  if redis.call('TTL', switch) ~= -1 then
    redis.call('SET', switch, '1', 'EX', 600)
  end
end
return {'missing'}
"#;

// KEYS: 1 client's counter, 2 global counter, 3 client's block,
//       4 switch that turns the operation off, 5 hardened switch
// ARGV: 2 window, 3 operation, 4 client bucket, 5 client's limit, 6 global
//       limit, 7 and 8 the same while hardened (0 = never)
// A switch is on only when its value is '1', as `Store::switches` reads it.
const RATE_LIMIT_SCRIPT: &str = r#"
local window, operation = tonumber(ARGV[2]), ARGV[3]
local function limited(key, by_client)
  count(operation .. '_limited')
  if by_client then
    local rejected = prefix .. 'rej:' .. operation .. ':' .. math.floor(now / 3600)
    redis.call('ZINCRBY', rejected, 1, ARGV[4])
    redis.call('EXPIRE', rejected, 7200)
    -- Operator telemetry is advisory. Bound it so address rotation cannot
    -- exhaust Valkey through the rejection path itself.
    local excess = redis.call('ZCARD', rejected) - 1024
    if excess > 0 then redis.call('ZREMRANGEBYRANK', rejected, 0, excess - 1) end
  end
  local ttl = redis.call('TTL', key)
  return {'limited', tostring(ttl < 0 and window or ttl)}
end
local function add(key)
  local total = redis.call('INCR', key)
  if total == 1 then redis.call('EXPIRE', key, window) end
  return total
end
count(operation)
if redis.call('GET', KEYS[4]) == '1' then
  count(operation .. '_disabled')
  return {'disabled'}
end
if redis.call('EXISTS', KEYS[3]) ~= 0 then return limited(KEYS[3], true) end
local client_limit, global_limit = tonumber(ARGV[5]), tonumber(ARGV[6])
if tonumber(ARGV[8]) > 0 and redis.call('GET', KEYS[5]) == '1' then
  client_limit, global_limit = tonumber(ARGV[7]), tonumber(ARGV[8])
end
if (tonumber(redis.call('GET', KEYS[2])) or 0) >= global_limit then return limited(KEYS[2], false) end
if add(KEYS[1]) > client_limit then return limited(KEYS[1], true) end
add(KEYS[2])
return {'ok'}
"#;

// Returns {1 while more expired notes wait, bytes held}.
const REAP_SCRIPT: &str = r#"
local more = reap()
return {more and 1 or 0, tonumber(redis.call('GET', meter_key)) or 0}
"#;

// Sets the meter to the sum of the sizes the ledger holds, which repairs a
// meter that drifted. Returns {bytes, notes}.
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

// KEYS: notes; ARGV: from 2, an id and its stored bytes for each of them, in
// order. Enters the notes the ledger does not hold (stored before it
// existed, or after its keys were lost) and corrects the size of those it
// holds under another measure, such as the decoded bytes that earlier
// releases recorded. A note deleted since it was measured is skipped.
// Returns {bytes, notes}.
const ADOPT_SCRIPT: &str = r#"
for index, note_key in ipairs(KEYS) do
  local id, size = ARGV[index * 2], tonumber(ARGV[index * 2 + 1])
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

fn script(body: &str) -> Script {
    Script::new(&[COMMON_LUA, body].concat())
}

fn ledger_script(body: &str) -> Script {
    script(&[LEDGER_LUA, body].concat())
}

// `Script::new` hashes its source on every call; build each script once.
static RESERVE: LazyLock<Script> = LazyLock::new(|| script(RESERVE_SCRIPT));
static COMMIT: LazyLock<Script> = LazyLock::new(|| ledger_script(COMMIT_SCRIPT));
static INFO: LazyLock<Script> = LazyLock::new(|| script(INFO_SCRIPT));
static REVEAL: LazyLock<Script> = LazyLock::new(|| ledger_script(REVEAL_SCRIPT));
static DELETE: LazyLock<Script> = LazyLock::new(|| ledger_script(DELETE_SCRIPT));
static REVOKE: LazyLock<Script> = LazyLock::new(|| ledger_script(REVOKE_SCRIPT));
static SHORT_CREATE: LazyLock<Script> = LazyLock::new(|| script(SHORT_CREATE_SCRIPT));
static SHORT_RESOLVE: LazyLock<Script> = LazyLock::new(|| script(SHORT_RESOLVE_SCRIPT));
static RATE_LIMIT: LazyLock<Script> = LazyLock::new(|| script(RATE_LIMIT_SCRIPT));
static REAP: LazyLock<Script> = LazyLock::new(|| ledger_script(REAP_SCRIPT));
static RECOUNT: LazyLock<Script> = LazyLock::new(|| ledger_script(RECOUNT_SCRIPT));
static ADOPT: LazyLock<Script> = LazyLock::new(|| ledger_script(ADOPT_SCRIPT));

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

/// Operator switches, stored as plain keys so `nyanbin-admin` can flip them
/// without restarting the service.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Switch {
    WritesOff,
    WritesSmallOnly,
    ShortOff,
    ResolveHardened,
}

impl Switch {
    pub const ALL: [Self; 4] = [
        Self::WritesOff,
        Self::WritesSmallOnly,
        Self::ShortOff,
        Self::ResolveHardened,
    ];

    pub const fn name(self) -> &'static str {
        match self {
            Self::WritesOff => "writes_off",
            Self::WritesSmallOnly => "writes_small_only",
            Self::ShortOff => "short_off",
            Self::ResolveHardened => "resolve_hardened",
        }
    }
}

/// A Valkey command failed, timed out, or answered in an unexpected shape.
/// The cause is dropped on purpose: callers map this to their own error, and
/// nothing about a request can reach a log or a response through it.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct StoreError;

impl std::fmt::Display for StoreError {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        formatter.write_str("Valkey command failed")
    }
}

impl std::error::Error for StoreError {}

#[derive(Debug)]
pub enum CommitResult {
    Created,
    Missing,
    Mismatch,
    Collision,
    /// Storage budget brownout: the commit was rejected under pressure.
    Pressure,
    /// The client's hourly byte quota is used up until the hour ends.
    QuotaExceeded {
        retry_after: u64,
    },
}

#[derive(Debug)]
pub enum ShortCreateResult {
    Created,
    Exists { code: String },
    Collision,
    Missing,
    Forbidden,
    Unprotected,
}

#[derive(Debug)]
pub enum DeleteResult {
    Deleted,
    Missing,
    Forbidden,
}

#[derive(Debug)]
pub enum RateDecision {
    Allowed,
    Limited {
        retry_after: u64,
    },
    /// The operation's switch is on.
    Disabled,
}

#[derive(Clone, Copy, Debug)]
pub struct MeterSnapshot {
    pub bytes: u64,
    pub notes: u64,
}

/// What a script answers: the state it found or reached, then its values.
type Reply = Vec<String>;

fn state(reply: &Reply) -> (&str, &[String]) {
    reply
        .split_first()
        .map_or(("", &[]), |(state, values)| (state, values))
}

fn number<T: FromStr>(value: &str) -> Result<T, StoreError> {
    value.parse().map_err(|_| StoreError)
}

/// A read limit is stored as an empty string when there is none.
fn read_count(value: &str) -> Result<Option<u32>, StoreError> {
    (!value.is_empty()).then(|| number(value)).transpose()
}

#[derive(Clone)]
pub struct Store {
    manager: ConnectionManager,
    prefix: String,
    timeout: Duration,
}

impl Store {
    pub async fn connect(config: &Config) -> Result<Self, String> {
        let client = redis::Client::open(config.redis_url.as_str())
            .map_err(|_| "invalid NYANBIN_REDIS_URL".to_string())?;
        // The manager's built-in defaults (500 ms per response, 1 s per
        // connection attempt) would otherwise cap the configured timeout.
        let manager_config = ConnectionManagerConfig::new()
            .set_connection_timeout(Some(config.redis_timeout))
            .set_response_timeout(Some(config.redis_timeout));
        let connecting = ConnectionManager::new_with_config(client, manager_config);
        let manager = timeout(config.redis_timeout, connecting)
            .await
            .map_err(|_| "timed out connecting to Valkey".to_string())?
            .map_err(|_| "could not connect to Valkey".to_string())?;
        Ok(Self {
            manager,
            prefix: config.redis_prefix.clone(),
            timeout: config.redis_timeout,
        })
    }

    fn key(&self, kind: &str, name: &str) -> String {
        format!("{}{kind}:{name}", self.prefix)
    }

    fn switch_key(&self, switch: Switch) -> String {
        self.key("switch", switch.name())
    }

    async fn timed<T>(
        &self,
        answer: impl Future<Output = RedisResult<T>>,
    ) -> Result<T, StoreError> {
        timeout(self.timeout, answer)
            .await
            .map_err(|_| StoreError)?
            .map_err(|_| StoreError)
    }

    async fn query<T: FromRedisValue>(&self, command: &Cmd) -> Result<T, StoreError> {
        self.timed(command.query_async(&mut self.manager.clone()))
            .await
    }

    async fn query_all<T: FromRedisValue>(&self, commands: &Pipeline) -> Result<T, StoreError> {
        self.timed(commands.query_async(&mut self.manager.clone()))
            .await
    }

    fn call(&self, script: &'static Script) -> ScriptInvocation<'static> {
        script.arg(&self.prefix)
    }

    async fn run<T: FromRedisValue>(&self, call: &ScriptInvocation<'_>) -> Result<T, StoreError> {
        self.timed(call.invoke_async(&mut self.manager.clone()))
            .await
    }

    pub async fn ping(&self) -> Result<(), StoreError> {
        let answer: String = self.query(&redis::cmd("PING")).await?;
        (answer == "PONG").then_some(()).ok_or(StoreError)
    }

    /// Returns when the note will expire, or None when the id is taken.
    pub async fn reserve(
        &self,
        id: &str,
        expires_in: u64,
        max_reads: Option<u32>,
        delete_hash: &str,
        ttl: Duration,
    ) -> Result<Option<u64>, StoreError> {
        let reply = self
            .run(
                self.call(&RESERVE)
                    .key(self.key("reservation", id))
                    .key(self.key("note", id))
                    .arg(expires_in)
                    .arg(max_reads.map(|reads| reads.to_string()).unwrap_or_default())
                    .arg(delete_hash)
                    .arg(ttl.as_secs()),
            )
            .await?;
        match state(&reply) {
            ("ok", [expires_at]) => number(expires_at).map(Some),
            ("collision", _) => Ok(None),
            _ => Err(StoreError),
        }
    }

    pub async fn commit(
        &self,
        id: &str,
        request: &CommitRequest,
        client_bucket: &str,
        config: &Config,
    ) -> Result<CommitResult, StoreError> {
        let lifecycle = &request.lifecycle;
        let envelope_chars = request.envelope.len() as u64;
        let reply = self
            .run(
                self.call(&COMMIT)
                    .key(self.key("reservation", id))
                    .key(self.key("note", id))
                    .key(self.switch_key(Switch::WritesSmallOnly))
                    .arg(id)
                    .arg(lifecycle.expires_at)
                    .arg(
                        lifecycle
                            .max_reads
                            .map(|reads| reads.to_string())
                            .unwrap_or_default(),
                    )
                    .arg(&request.delete_token_hash)
                    .arg(&request.envelope)
                    .arg(u8::from(request.password_protected))
                    .arg(decoded_len(envelope_chars))
                    .arg(stored_footprint(envelope_chars))
                    .arg(config.storage_budget_bytes)
                    .arg(SMALL_NOTE_BYTES)
                    .arg(config.bucket_bytes_per_hour)
                    .arg(client_bucket),
            )
            .await?;
        match state(&reply) {
            ("ok", _) => Ok(CommitResult::Created),
            ("missing", _) => Ok(CommitResult::Missing),
            ("mismatch", _) => Ok(CommitResult::Mismatch),
            ("collision", _) => Ok(CommitResult::Collision),
            ("pressure", _) => Ok(CommitResult::Pressure),
            ("quota", [retry_after]) => Ok(CommitResult::QuotaExceeded {
                retry_after: number(retry_after)?,
            }),
            _ => Err(StoreError),
        }
    }

    pub async fn info(&self, id: &str) -> Result<Option<InfoResponse>, StoreError> {
        let reply = self.run(self.call(&INFO).key(self.key("note", id))).await?;
        match state(&reply) {
            ("ok", [expires_at, max_reads, remaining_reads, password]) => Ok(Some(InfoResponse {
                protocol: PROTOCOL_VERSION,
                lifecycle: InfoLifecycle {
                    expires_at: number(expires_at)?,
                    max_reads: read_count(max_reads)?,
                    remaining_reads: read_count(remaining_reads)?,
                },
                password_protected: password == "1",
            })),
            ("missing", _) => Ok(None),
            _ => Err(StoreError),
        }
    }

    /// Takes one read of a note, the last of which ends it.
    pub async fn reveal(&self, id: &str) -> Result<Option<String>, StoreError> {
        let mut reply = self
            .run(self.call(&REVEAL).key(self.key("note", id)).arg(id))
            .await?;
        match state(&reply) {
            ("ok", [_]) => Ok(reply.pop()),
            ("missing", _) => Ok(None),
            _ => Err(StoreError),
        }
    }

    pub async fn delete(&self, id: &str, offered_hash: &str) -> Result<DeleteResult, StoreError> {
        let reply = self
            .run(
                self.call(&DELETE)
                    .key(self.key("note", id))
                    .arg(id)
                    .arg(offered_hash),
            )
            .await?;
        match state(&reply) {
            ("ok", _) => Ok(DeleteResult::Deleted),
            ("missing", _) => Ok(DeleteResult::Missing),
            ("forbidden", _) => Ok(DeleteResult::Forbidden),
            _ => Err(StoreError),
        }
    }

    /// Operator revocation: deletes a note (and its short code) without a
    /// delete token. Returns true when the note existed.
    pub async fn revoke(&self, id: &str) -> Result<bool, StoreError> {
        let reply = self
            .run(self.call(&REVOKE).key(self.key("note", id)).arg(id))
            .await?;
        Ok(state(&reply).0 == "ok")
    }

    pub async fn create_short(
        &self,
        id: &str,
        offered_hash: &str,
        code: &str,
    ) -> Result<ShortCreateResult, StoreError> {
        let reply = self
            .run(
                self.call(&SHORT_CREATE)
                    .key(self.key("note", id))
                    .key(self.key("short", code))
                    .arg(id)
                    .arg(offered_hash)
                    .arg(code),
            )
            .await?;
        match state(&reply) {
            ("ok", _) => Ok(ShortCreateResult::Created),
            ("exists", [code]) => Ok(ShortCreateResult::Exists { code: code.clone() }),
            ("collision", _) => Ok(ShortCreateResult::Collision),
            ("missing", _) => Ok(ShortCreateResult::Missing),
            ("forbidden", _) => Ok(ShortCreateResult::Forbidden),
            ("unprotected", _) => Ok(ShortCreateResult::Unprotected),
            _ => Err(StoreError),
        }
    }

    pub async fn resolve_short(&self, code: &str) -> Result<Option<String>, StoreError> {
        let mut reply = self
            .run(self.call(&SHORT_RESOLVE).key(self.key("short", code)))
            .await?;
        match state(&reply) {
            ("ok", [_]) => Ok(reply.pop()),
            ("missing", _) => Ok(None),
            _ => Err(StoreError),
        }
    }

    pub async fn rate_limit(
        &self,
        operation: Operation,
        client_bucket: &str,
        config: &Config,
    ) -> Result<RateDecision, StoreError> {
        let name = operation.name();
        // A switch that is never set, for operations that cannot be off.
        let switch = operation.switch().map_or("none", Switch::name);
        let limit = config.rate_limits.get(operation);
        let hardened = config.rate_limits.hardened(operation).unwrap_or_default();
        let reply = self
            .run(
                self.call(&RATE_LIMIT)
                    .key(self.key("rate", &format!("{name}:address:{client_bucket}")))
                    .key(self.key("rate", &format!("{name}:global")))
                    .key(self.key("block", client_bucket))
                    .key(self.key("switch", switch))
                    .key(self.switch_key(Switch::ResolveHardened))
                    .arg(config.rate_limit_window.as_secs())
                    .arg(name)
                    .arg(client_bucket)
                    .arg(limit.client)
                    .arg(limit.global)
                    .arg(hardened.client)
                    .arg(hardened.global),
            )
            .await?;
        match state(&reply) {
            ("ok", _) => Ok(RateDecision::Allowed),
            ("disabled", _) => Ok(RateDecision::Disabled),
            ("limited", [retry_after]) => Ok(RateDecision::Limited {
                retry_after: number(retry_after)?,
            }),
            _ => Err(StoreError),
        }
    }

    /// Which switches are on, in the order of `Switch::ALL`.
    pub async fn switches(&self) -> Result<[bool; Switch::ALL.len()], StoreError> {
        let keys = Switch::ALL.map(|switch| self.switch_key(switch));
        let values: [Option<String>; Switch::ALL.len()] =
            self.query(redis::cmd("MGET").arg(&keys)).await?;
        Ok(values.map(|value| value.as_deref() == Some("1")))
    }

    pub async fn set_switch(&self, switch: Switch, on: bool) -> Result<(), StoreError> {
        let key = self.switch_key(switch);
        if on {
            self.query(redis::cmd("SET").arg(key).arg(1)).await
        } else {
            self.query(redis::cmd("DEL").arg(key)).await
        }
    }

    pub async fn block_bucket(&self, bucket: &str, ttl: Duration) -> Result<(), StoreError> {
        let mut set = redis::cmd("SET");
        set.arg(self.key("block", bucket)).arg(1);
        self.query(set.arg("EX").arg(ttl.as_secs().max(1))).await
    }

    pub async fn unblock_bucket(&self, bucket: &str) -> Result<bool, StoreError> {
        self.query(redis::cmd("DEL").arg(self.key("block", bucket)))
            .await
    }

    pub async fn blocked_bucket_count(&self) -> Result<usize, StoreError> {
        Ok(self.scan_keys(&self.key("block", "*")).await?.len())
    }

    /// Stored bytes held right now, after releasing whatever has expired.
    pub async fn meter_bytes(&self) -> Result<u64, StoreError> {
        loop {
            let (more, bytes): (bool, i64) = self.run(&self.call(&REAP)).await?;
            if !more {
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
        self.measure(&self.call(&RECOUNT)).await
    }

    /// Full reconciliation, run at startup and by `nyanbin-admin resync`: a
    /// recount, then a pass over every stored note that enters the notes
    /// the ledger does not hold and re-measures the rest with
    /// `stored_footprint`. The pass scans the whole keyspace, so the
    /// periodic repair leaves it out.
    pub async fn resync_meter(&self) -> Result<MeterSnapshot, StoreError> {
        let mut snapshot = self.recount_meter().await?;
        let note_prefix = self.key("note", "");
        let keys = self.scan_keys(&format!("{note_prefix}*")).await?;
        for page in keys.chunks(200) {
            let mut measure = redis::pipe();
            for key in page {
                measure.cmd("HSTRLEN").arg(key).arg("envelope");
            }
            let lengths: Vec<u64> = self.query_all(&measure).await?;
            let mut adopt = self.call(&ADOPT);
            // A length of zero is a note deleted since the scan.
            for (key, length) in page.iter().zip(lengths).filter(|(_, length)| *length > 0) {
                adopt
                    .key(key)
                    .arg(&key[note_prefix.len()..])
                    .arg(stored_footprint(length));
            }
            snapshot = self.measure(&adopt).await?;
        }
        Ok(snapshot)
    }

    async fn measure(&self, call: &ScriptInvocation<'_>) -> Result<MeterSnapshot, StoreError> {
        let (bytes, notes): (i64, u64) = self.run(call).await?;
        Ok(MeterSnapshot {
            bytes: bytes.max(0) as u64,
            notes,
        })
    }

    /// Valkey's `maxmemory` (0 when unlimited), or None when it cannot be
    /// read, as on managed services that disable `CONFIG`.
    pub async fn max_memory(&self) -> Option<u64> {
        let get = redis::cmd("CONFIG").arg("GET").arg("maxmemory").clone();
        let reply: Vec<String> = self.query(&get).await.ok()?;
        reply.get(1)?.parse().ok()
    }

    async fn seconds(&self) -> Result<u64, StoreError> {
        let (seconds, _): (u64, u64) = self.query(&redis::cmd("TIME")).await?;
        Ok(seconds)
    }

    /// What each counter reached over the last `minutes`. Counter values
    /// only; no client identifiers.
    pub async fn counter_totals(
        &self,
        names: &[&str],
        minutes: usize,
    ) -> Result<Vec<u64>, StoreError> {
        let minute = self.seconds().await? / 60;
        let mut read = redis::cmd("MGET");
        for name in names {
            for age in 0..minutes as u64 {
                read.arg(self.key("ctr", &format!("{name}:{}", minute.saturating_sub(age))));
            }
        }
        let values: Vec<Option<u64>> = self.query(&read).await?;
        let total = |counts: &[Option<u64>]| counts.iter().flatten().sum();
        Ok(values.chunks(minutes).map(total).collect())
    }

    /// The clients each operation refused most this hour and the last: the
    /// operator-facing view for `nyanbin-admin block`.
    pub async fn top_rejected_buckets(
        &self,
        limit: usize,
    ) -> Result<Vec<(Operation, Vec<(String, u64)>)>, StoreError> {
        let hour = self.seconds().await? / 3600;
        let mut read = redis::pipe();
        for operation in Operation::ALL {
            for hour in [hour, hour.saturating_sub(1)] {
                read.cmd("ZREVRANGE")
                    .arg(self.key("rej", &format!("{}:{hour}", operation.name())))
                    .arg(0)
                    .arg(limit.saturating_sub(1))
                    .arg("WITHSCORES");
            }
        }
        let hours: Vec<Vec<(String, u64)>> = self.query_all(&read).await?;
        let merged = hours.chunks(2).map(|hours| {
            let mut buckets: Vec<(String, u64)> = Vec::new();
            for (bucket, count) in hours.iter().flatten() {
                match buckets.iter_mut().find(|(known, _)| known == bucket) {
                    Some((_, total)) => *total += count,
                    None => buckets.push((bucket.clone(), *count)),
                }
            }
            buckets.sort_by_key(|(_, count)| std::cmp::Reverse(*count));
            buckets.truncate(limit);
            buckets
        });
        Ok(Operation::ALL.into_iter().zip(merged).collect())
    }

    async fn scan_keys(&self, pattern: &str) -> Result<Vec<String>, StoreError> {
        let mut cursor: u64 = 0;
        let mut output = Vec::new();
        loop {
            let mut scan = redis::cmd("SCAN");
            scan.arg(cursor).arg("MATCH").arg(pattern);
            let (next, keys): (u64, Vec<String>) = self.query(scan.arg("COUNT").arg(1000)).await?;
            output.extend(keys);
            cursor = next;
            if cursor == 0 {
                return Ok(output);
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_optional_read_counts() {
        assert_eq!(read_count("").unwrap(), None);
        assert_eq!(read_count("3").unwrap(), Some(3));
        assert!(read_count("-1").is_err());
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
}

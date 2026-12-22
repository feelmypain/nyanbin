//! Everything the server keeps in Valkey. A note is in one of three states,
//! and each script below moves it in a single step:
//!
//! - reserved: `reservation:{id}` holds the lifecycle and the delete hash
//!   for a short time, until commit or until it runs out;
//! - stored: `note:{id}` holds the envelope, with at least one read left;
//! - gone: neither key exists, after the last read, a delete, a revocation,
//!   or the expiry that Valkey enforces on the key itself.

mod connection;
mod script;

use axum::http::StatusCode;
use redis::{Cmd, FromRedisValue, Pipeline, aio::ConnectionManager};
use std::{
    cmp::Reverse,
    collections::{HashMap, HashSet},
    str::FromStr,
    sync::LazyLock,
    time::{Duration, Instant},
};

use crate::{
    config::{Config, PROTOCOL_VERSION, SMALL_NOTE_BYTES},
    error::ApiError,
    note::{CommitRequest, InfoLifecycle, InfoResponse, decoded_len},
    rate_limit::{Admission, Operation, Upload},
};
use connection::Connection;
use script::{Call, Script};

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
  if total == 1 then redis.call('EXPIRE', key, 7200) end
  return total
end
-- For scripts that must work in a full store: reading and deleting notes is
-- what gives memory back, and an operator has to get in. Once Valkey has
-- reached `maxmemory`, it refuses a script's first write if that can take
-- memory, but none after it. Deleting a key that never exists is a first
-- write that takes none.
local function write_when_full()
  redis.call('DEL', prefix .. 'never-set')
end
"#;

/// Goes first in the scripts that store a note, take a read, or end a note.
/// Their last argument is a deadline on Valkey's clock. A script that was
/// held up on the way and starts after it must change nothing, because its
/// client has been told by then that the request failed, or soon will be.
const IN_TIME_LUA: &str = r#"
if now_ms > tonumber(ARGV[#ARGV]) then return {'late'} end
"#;

const NOTE_LUA: &str = r#"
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

const LIMITS_LUA: &str = r#"
-- A switch is 'off', 'held' on by an operator, or 'armed' for a while by the
-- server itself. Only the value '1' turns it on, and only a hold has no
-- expiry.
local function switch_state(name)
  local key = prefix .. 'switch:' .. name
  if redis.call('GET', key) ~= '1' then return 'off' end
  return redis.call('TTL', key) == -1 and 'held' or 'armed'
end
-- Adds a refusal to the client's score for this hour, which `nyanbin-admin
-- stats` shows. The table is bounded, or refusing clients that rotate their
-- address would fill Valkey. In a full table a newcomer takes the place of
-- the lowest entry and carries its score on, so a client that keeps coming
-- rises above a crowd that was refused once or twice.
local function note_refusal(operation, bucket)
  local refused = prefix .. 'rej:' .. operation .. ':' .. math.floor(now / 3600)
  local points = 1
  if not redis.call('ZSCORE', refused, bucket) and redis.call('ZCARD', refused) >= 1024 then
    local lowest = redis.call('ZRANGE', refused, 0, 0, 'WITHSCORES')
    redis.call('ZREM', refused, lowest[1])
    points = tonumber(lowest[2]) + 1
  end
  redis.call('ZINCRBY', refused, points, bucket)
  redis.call('EXPIRE', refused, 7200)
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
-- Enters a note, or corrects its entry. The meter counts a note once both
-- sets know it.
local function hold(id, expires_at, size)
  local counted = redis.call('ZSCORE', expiry_key, id) and tonumber(redis.call('HGET', sizes_key, id)) or 0
  redis.call('ZADD', expiry_key, expires_at, id)
  redis.call('HSET', sizes_key, id, size)
  redis.call('INCRBY', meter_key, size - counted)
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

/// A script made of `COMMON_LUA`, the shared parts it names, and its own text.
/// `Script::new` hashes its source, so each is built only once.
macro_rules! script {
    ($name:ident [$($part:ident),*] $own:literal) => {
        static $name: LazyLock<Script> =
            LazyLock::new(|| Script::new([COMMON_LUA, $($part,)* $own].concat()));
    };
}

// Every operation is a script, so this shows whether Valkey is of any use.
script! { PING [] "return 'PONG'" }

// KEYS: 1 reservation, 2 note
// ARGV: 2 seconds the note lives, 3 max_reads, 4 delete hash, 5 seconds the
//       reservation lives
script! { RESERVE [] r#"
if redis.call('EXISTS', KEYS[1]) ~= 0 or redis.call('EXISTS', KEYS[2]) ~= 0 then return {'collision'} end
local expires_at = string.format('%.0f', now_ms + tonumber(ARGV[2]) * 1000)
redis.call('HSET', KEYS[1], 'expires_at', expires_at, 'max_reads', ARGV[3], 'delete_hash', ARGV[4])
redis.call('EXPIRE', KEYS[1], ARGV[5])
return {'ok', expires_at}
"# }

// KEYS: 1 reservation, 2 note
// ARGV: 2 note id, 3 expires_at, 4 max_reads, 5 delete hash, 6 envelope,
//       7 password, 8 envelope bytes, 9 stored bytes, 10 budget, 11 small,
//       12 client's hourly quota, 13 client bucket, 14 deadline
// The budget and the ledger count stored bytes (`stored_footprint`); the
// small-note threshold and the hourly quota count decoded envelope bytes,
// the unit clients see in `maxEnvelopeBytes`.
script! { COMMIT [IN_TIME_LUA, LIMITS_LUA, LEDGER_LUA] r#"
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
if (large and switch_state('writes_small_only') ~= 'off')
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
    note_refusal('commit', ARGV[13])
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
"# }

// KEYS: 1 note
script! { INFO [NOTE_LUA] r#"
local state, expires_at, max_reads, remaining, protected = read_note(KEYS[1], 'max_reads', 'remaining_reads', 'password_protected')
if state ~= 'ok' then return {state} end
if not max_reads or not remaining then return {'corrupt'} end
return {'ok', expires_at, max_reads, remaining, protected or '0'}
"# }

// KEYS: 1 note; ARGV: 2 note id, 3 deadline
script! { REVEAL [IN_TIME_LUA, NOTE_LUA, LEDGER_LUA] r#"
local state, _, envelope, max_reads, remaining = read_note(KEYS[1], 'envelope', 'max_reads', 'remaining_reads')
if state ~= 'ok' then return {state} end
if not envelope or not max_reads or not remaining then return {'corrupt'} end
-- A note without a limit has an empty one.
if max_reads ~= '' then
  local left = tonumber(remaining) or 0
  if left > 1 then
    write_when_full()
    redis.call('HINCRBY', KEYS[1], 'remaining_reads', -1)
  else
    remove_note(KEYS[1], ARGV[2])
    if left < 1 then return {'missing'} end
  end
end
return {'ok', envelope}
"# }

// KEYS: 1 note; ARGV: 2 note id, 3 hash of the token offered, 4 deadline
script! { DELETE [IN_TIME_LUA, NOTE_LUA, LEDGER_LUA] r#"
local state, _, delete_hash = read_note(KEYS[1], 'delete_hash')
if state ~= 'ok' then return {state} end
if not same_hash(delete_hash, ARGV[3]) then return {'forbidden'} end
remove_note(KEYS[1], ARGV[2])
return {'ok'}
"# }

// KEYS: 1 note, 2 reservation; ARGV: 2 note id
// Revoking an id that is only reserved keeps its note from being stored.
script! { REVOKE [LEDGER_LUA] r#"
if redis.call('DEL', KEYS[2]) == 1 then return {'ok'} end
if redis.call('EXISTS', KEYS[1]) == 0 then return {'missing'} end
remove_note(KEYS[1], ARGV[2])
return {'ok'}
"# }

// KEYS: 1 note, 2 short
// ARGV: 2 note id, 3 hash of the token offered, 4 code, 5 deadline
script! { SHORT_CREATE [IN_TIME_LUA, NOTE_LUA] r#"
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
"# }

// KEYS: 1 short. Counts hits and misses per minute, and arms the
// resolve_hardened tripwire when misses surge.
script! { SHORT_RESOLVE [NOTE_LUA, LIMITS_LUA] r#"
write_when_full()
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
  -- The automatic ten minutes must not replace an operator's hold.
  if switch_state('resolve_hardened') ~= 'held' then
    redis.call('SET', prefix .. 'switch:resolve_hardened', '1', 'EX', 600)
  end
end
return {'missing'}
"# }

// ARGV: 2 window in milliseconds, 3 operation, 4 client bucket, 5 client's
//       limit, 6 global limit, 7 and 8 the same while hardened (0 = never),
//       9 switch that turns the operation off ('' = none), 10 '1' when it
//       must work in a full store, 11 note that is being uploaded
//       ('' = none), 12 seconds its reservation has to last for that
// Returns Valkey's clock when the request may go ahead.
script! { RATE_LIMIT [LIMITS_LUA] r#"
local window, operation, bucket = tonumber(ARGV[2]), ARGV[3], ARGV[4]
local function add(counter)
  local requests = redis.call('INCR', counter)
  if requests == 1 then redis.call('PEXPIRE', counter, window) end
  return requests
end
-- Milliseconds until a full counter starts over. One that would outlive the
-- window, as after the setting was lowered, is cut to it.
local function time_left(counter)
  local left = redis.call('PTTL', counter)
  if left >= 0 and left <= window then return left end
  redis.call('PEXPIRE', counter, window)
  return window
end
local function limited(by_client, wait)
  count(operation .. '_limited')
  if by_client then note_refusal(operation, bucket) else count(operation .. '_limited_global') end
  return {'limited', tostring(math.ceil(wait / 1000))}
end
local disabled = ARGV[9] ~= '' and switch_state(ARGV[9]) ~= 'off'
if disabled or ARGV[10] == '1' then write_when_full() end
count(operation)
if disabled then
  count(operation .. '_disabled')
  return {'disabled'}
end
local block = redis.call('PTTL', prefix .. 'block:' .. bucket)
if block ~= -2 then return limited(true, block == -1 and window or block) end
local counted_as, client_limit, global_limit = operation, tonumber(ARGV[5]), tonumber(ARGV[6])
if tonumber(ARGV[8]) > 0 and switch_state('resolve_hardened') ~= 'off' then
  -- Counted apart, or the requests let through before would use up the
  -- tighter limits at once and lock everyone out.
  counted_as, client_limit, global_limit = operation .. '_hardened', tonumber(ARGV[7]), tonumber(ARGV[8])
end
local counter = prefix .. 'rate:' .. counted_as
local by_client, by_all = counter .. ':address:' .. bucket, counter .. ':global'
if (tonumber(redis.call('GET', by_all)) or 0) >= global_limit then return limited(false, time_left(by_all)) end
if add(by_client) > client_limit then return limited(true, time_left(by_client)) end
add(by_all)
if ARGV[11] ~= '' then redis.call('EXPIRE', prefix .. 'reservation:' .. ARGV[11], ARGV[12], 'GT') end
return {'ok', string.format('%.0f', now_ms)}
"# }

// KEYS: 1 what an operator or the server turns on
// ARGV: 2 seconds it stays on (0 = until it is turned off)
script! { TURN_ON [] r#"
write_when_full()
redis.call('SET', KEYS[1], '1')
if ARGV[2] ~= '0' then redis.call('EXPIRE', KEYS[1], ARGV[2]) end
"# }

// Returns {1 while more expired notes wait, bytes held}.
script! { REAP [LEDGER_LUA] r#"
local more = reap()
return {more and 1 or 0, tonumber(redis.call('GET', meter_key)) or 0}
"# }

// Sets the meter to the sum of the sizes the ledger holds, which repairs a
// meter that drifted. Returns {bytes, notes}.
script! { RECOUNT [LEDGER_LUA] r#"
local total, start = 0, 0
while true do
  local ids = redis.call('ZRANGE', expiry_key, start, start + 999)
  if #ids == 0 then break end
  for _, size in ipairs(redis.call('HMGET', sizes_key, unpack(ids))) do
    total = total + (tonumber(size) or 0)
  end
  start = start + 1000
end
write_when_full()
redis.call('SET', meter_key, total)
return {total, redis.call('ZCARD', expiry_key)}
"# }

// KEYS: notes; ARGV: from 2, an id and its stored bytes for each of them, in
// order. Enters the notes the ledger does not hold (stored before it
// existed, or after its keys were lost) and corrects the size of those it
// holds under another measure, such as the decoded bytes that earlier
// releases recorded. A note deleted since it was measured is skipped.
script! { ADOPT [LEDGER_LUA] r#"
write_when_full()
for index, note_key in ipairs(KEYS) do
  local expires_at = tonumber(redis.call('HGET', note_key, 'expires_at'))
  if expires_at then hold(ARGV[index * 2], expires_at, tonumber(ARGV[index * 2 + 1])) end
end
"# }

// ARGV: from 2, ids in the ledger for which no note was found. Releases
// them, except for a note that was stored since.
script! { DROP [LEDGER_LUA] r#"
for index = 2, #ARGV do
  if redis.call('EXISTS', prefix .. 'note:' .. ARGV[index]) == 0 then release(ARGV[index]) end
end
"# }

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

/// Valkey's clock as the rate limiter read it, just before a script that
/// needs a deadline on it. The server's own clock may show another time.
#[derive(Clone, Copy, Debug)]
pub struct StoreClock {
    millis: u64,
    read_at: Instant,
}

impl StoreClock {
    /// What the clock shows now, or a little less: its reading had to get
    /// here first.
    fn now(self) -> u64 {
        self.millis + self.read_at.elapsed().as_millis() as u64
    }
}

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

/// What a request about a stored note is told when its script did not end in
/// 'ok'.
fn refusal(state: &str) -> ApiError {
    match state {
        "missing" => ApiError::not_found(),
        "forbidden" => ApiError::invalid_delete_token(),
        // 'corrupt', 'late', or an answer in an unexpected shape.
        _ => ApiError::storage(),
    }
}

fn number<T: FromStr>(value: &str) -> Result<T, StoreError> {
    value.parse().map_err(|_| StoreError)
}

/// A read limit is stored as an empty string when there is none.
fn read_count(value: &str) -> Result<Option<u32>, StoreError> {
    (!value.is_empty()).then(|| number(value)).transpose()
}

pub struct Store {
    connection: Connection,
    prefix: String,
    timeout: Duration,
}

impl Store {
    pub async fn connect(config: &Config) -> Result<Self, String> {
        let connection = Connection::new(&config.redis_url, config.redis_timeout)
            .map_err(|_| "invalid NYANBIN_REDIS_URL".to_string())?;
        let store = Self {
            connection,
            prefix: config.redis_prefix.clone(),
            timeout: config.redis_timeout,
        };
        store.check().await?;
        Ok(store)
    }

    /// Finds out at the start what would otherwise fail every request.
    async fn check(&self) -> Result<(), &'static str> {
        let answer: Result<String, StoreError> = self.query(&redis::cmd("PING")).await;
        answer.map_err(|_| "could not connect to Valkey, or it did not answer in time")?;
        self.ping().await.map_err(|_| {
            "Valkey could not run a Lua script. Some packages keep Lua apart, such as valkey-lua \
             on Alpine Linux, and an ACL can forbid scripts"
        })
    }

    fn key(&self, kind: &str, name: &str) -> String {
        format!("{}{kind}:{name}", self.prefix)
    }

    fn switch_key(&self, switch: Switch) -> String {
        self.key("switch", switch.name())
    }

    async fn query<T: FromRedisValue>(&self, command: &Cmd) -> Result<T, StoreError> {
        let send = |mut manager| async move { command.query_async(&mut manager).await };
        self.connection.ask(self.timeout, send).await
    }

    async fn query_all<T: FromRedisValue>(&self, commands: &Pipeline) -> Result<T, StoreError> {
        let send = |mut manager| async move { commands.query_async(&mut manager).await };
        self.connection.ask(self.timeout, send).await
    }

    fn call(&self, script: &'static Script) -> Call {
        let mut call = Call::new(script);
        call.arg(&self.prefix);
        call
    }

    async fn run<T: FromRedisValue>(&self, call: &Call) -> Result<T, StoreError> {
        let send = |mut manager| async move { call.invoke(&mut manager).await };
        self.connection.ask(self.timeout, send).await
    }

    /// Runs a script that starts with `IN_TIME_LUA`. It has one timeout to
    /// start and this waits for two, so the answer of a script that started
    /// in time still arrives.
    async fn run_in_time(&self, call: &mut Call, clock: StoreClock) -> Result<Reply, StoreError> {
        let call = &*call.arg(clock.now() + self.timeout.as_millis() as u64);
        let send = |mut manager| async move { call.invoke(&mut manager).await };
        self.connection.ask(self.timeout * 2, send).await
    }

    pub async fn ping(&self) -> Result<(), StoreError> {
        let answer: String = self.run(&self.call(&PING)).await?;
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
        let mut call = self.call(&RESERVE);
        call.key(self.key("reservation", id))
            .key(self.key("note", id))
            .arg(expires_in)
            .arg(max_reads.map(|reads| reads.to_string()).unwrap_or_default())
            .arg(delete_hash)
            .arg(ttl.as_secs());
        let reply = self.run(&call).await?;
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
        admission: &Admission,
        config: &Config,
    ) -> Result<(), ApiError> {
        let max_reads = request.lifecycle.max_reads;
        let envelope_chars = request.envelope.len() as u64;
        let mut call = self.call(&COMMIT);
        call.key(self.key("reservation", id))
            .key(self.key("note", id))
            .arg(id)
            .arg(request.lifecycle.expires_at)
            .arg(max_reads.map(|reads| reads.to_string()).unwrap_or_default())
            .arg(&request.delete_token_hash)
            .arg(&request.envelope)
            .arg(u8::from(request.password_protected))
            .arg(decoded_len(envelope_chars))
            .arg(stored_footprint(envelope_chars))
            .arg(config.storage_budget_bytes)
            .arg(SMALL_NOTE_BYTES)
            .arg(config.bucket_bytes_per_hour)
            .arg(&admission.client_bucket);
        let reply = self.run_in_time(&mut call, admission.clock).await?;
        match state(&reply) {
            ("ok", _) => Ok(()),
            ("missing", _) => Err(ApiError::new(
                StatusCode::NOT_FOUND,
                "reservation_not_found",
                "Reservation not found or expired",
            )),
            ("mismatch", _) => Err(ApiError::reservation_mismatch(
                "Commit does not match the reservation",
            )),
            ("collision", _) => Err(ApiError::reservation_mismatch(
                "A note already exists for this reservation",
            )),
            ("pressure", _) => Err(ApiError::storage_pressure()),
            ("quota", [retry_after]) => Err(ApiError::rate_limited(number(retry_after)?)),
            _ => Err(ApiError::storage()),
        }
    }

    pub async fn info(&self, id: &str) -> Result<InfoResponse, ApiError> {
        let reply = self.run(self.call(&INFO).key(self.key("note", id))).await?;
        match state(&reply) {
            ("ok", [expires_at, max_reads, remaining_reads, password]) => Ok(InfoResponse {
                protocol: PROTOCOL_VERSION,
                lifecycle: InfoLifecycle {
                    expires_at: number(expires_at)?,
                    max_reads: read_count(max_reads)?,
                    remaining_reads: read_count(remaining_reads)?,
                },
                password_protected: password == "1",
            }),
            (state, _) => Err(refusal(state)),
        }
    }

    /// Takes one read of a note, the last of which ends it.
    pub async fn reveal(&self, id: &str, clock: StoreClock) -> Result<String, ApiError> {
        let mut reply = self
            .run_in_time(self.call(&REVEAL).key(self.key("note", id)).arg(id), clock)
            .await?;
        match state(&reply) {
            ("ok", [_]) => Ok(reply.swap_remove(1)),
            (state, _) => Err(refusal(state)),
        }
    }

    pub async fn delete(
        &self,
        id: &str,
        offered_hash: &str,
        clock: StoreClock,
    ) -> Result<(), ApiError> {
        let mut call = self.call(&DELETE);
        call.key(self.key("note", id)).arg(id).arg(offered_hash);
        let reply = self.run_in_time(&mut call, clock).await?;
        match state(&reply) {
            ("ok", _) => Ok(()),
            (state, _) => Err(refusal(state)),
        }
    }

    /// Operator revocation: ends a note (and its short code) or its
    /// reservation, without a delete token. Returns true when there was one.
    pub async fn revoke(&self, id: &str) -> Result<bool, StoreError> {
        let mut call = self.call(&REVOKE);
        call.key(self.key("note", id))
            .key(self.key("reservation", id))
            .arg(id);
        let reply = self.run(&call).await?;
        Ok(state(&reply).0 == "ok")
    }

    /// Returns the short code of a note, which can be an earlier one instead
    /// of `code`, or None when another note has `code`.
    pub async fn create_short(
        &self,
        id: &str,
        offered_hash: &str,
        code: &str,
        clock: StoreClock,
    ) -> Result<Option<(StatusCode, String)>, ApiError> {
        let mut call = self.call(&SHORT_CREATE);
        call.key(self.key("note", id))
            .key(self.key("short", code))
            .arg(id)
            .arg(offered_hash)
            .arg(code);
        let reply = self.run_in_time(&mut call, clock).await?;
        match state(&reply) {
            ("ok", _) => Ok(Some((StatusCode::CREATED, code.to_string()))),
            ("exists", [code]) => Ok(Some((StatusCode::OK, code.clone()))),
            ("collision", _) => Ok(None),
            ("unprotected", _) => Err(ApiError::new(
                StatusCode::CONFLICT,
                "short_link_requires_password",
                "Short links are only available for password-protected notes",
            )),
            (state, _) => Err(refusal(state)),
        }
    }

    pub async fn resolve_short(&self, code: &str) -> Result<String, ApiError> {
        let mut reply = self
            .run(self.call(&SHORT_RESOLVE).key(self.key("short", code)))
            .await?;
        match state(&reply) {
            ("ok", [_]) => Ok(reply.swap_remove(1)),
            (state, _) => Err(refusal(state)),
        }
    }

    /// Counts a request, and refuses it if it may not go ahead.
    pub async fn rate_limit(
        &self,
        operation: Operation,
        client_bucket: &str,
        upload: Option<Upload>,
        config: &Config,
    ) -> Result<StoreClock, ApiError> {
        let limit = config.rate_limits.get(operation);
        let hardened = config.rate_limits.hardened(operation).unwrap_or_default();
        let upload = upload.unwrap_or_default();
        let mut call = self.call(&RATE_LIMIT);
        call.arg(config.rate_limit_window.as_millis() as u64)
            .arg(operation.name())
            .arg(client_bucket)
            .arg(limit.client)
            .arg(limit.global)
            .arg(hardened.client)
            .arg(hardened.global)
            .arg(operation.switch().map_or("", Switch::name))
            .arg(u8::from(operation.works_when_full()))
            .arg(upload.reserved_id)
            .arg(upload.seconds);
        // The first request after Valkey restarted, or closed an idle
        // connection, finds that connection gone. Only this script is sent a
        // second time: it does no harm when both were run.
        let call = &call;
        let send = |mut manager: ConnectionManager| async move {
            match call.invoke(&mut manager).await {
                Err(error) if error.is_connection_dropped() => call.invoke(&mut manager).await,
                answer => answer,
            }
        };
        let reply = self.connection.ask(self.timeout, send).await?;
        match state(&reply) {
            ("ok", [millis]) => Ok(StoreClock {
                millis: number(millis)?,
                read_at: Instant::now(),
            }),
            ("limited", [retry_after]) => Err(ApiError::rate_limited(number(retry_after)?)),
            ("disabled", _) => Err(match operation.switch() {
                Some(Switch::ShortOff) => ApiError::short_disabled(),
                _ => ApiError::writes_disabled(),
            }),
            _ => Err(ApiError::storage()),
        }
    }

    /// Which switches are on, in the order of `Switch::ALL`.
    pub async fn switches(&self) -> Result<[bool; Switch::ALL.len()], StoreError> {
        let keys = Switch::ALL.map(|switch| self.switch_key(switch));
        let values: [Option<String>; Switch::ALL.len()] =
            self.query(redis::cmd("MGET").arg(&keys)).await?;
        Ok(values.map(|value| value.as_deref() == Some("1")))
    }

    /// Without a duration, it stays on until somebody turns it off.
    async fn turn_on(&self, key: String, lasts: Option<Duration>) -> Result<(), StoreError> {
        let seconds = lasts.map_or(0, |lasts| lasts.as_secs().max(1));
        self.run(self.call(&TURN_ON).key(key).arg(seconds)).await
    }

    pub async fn set_switch(&self, switch: Switch, on: bool) -> Result<(), StoreError> {
        let key = self.switch_key(switch);
        if on {
            self.turn_on(key, None).await
        } else {
            self.query(redis::cmd("DEL").arg(key)).await
        }
    }

    pub async fn block_bucket(&self, bucket: &str, ttl: Duration) -> Result<(), StoreError> {
        self.turn_on(self.key("block", bucket), Some(ttl)).await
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
        let (bytes, notes) = self.run(&self.call(&RECOUNT)).await?;
        Ok(MeterSnapshot { bytes, notes })
    }

    /// Full reconciliation, run at startup and by `nyanbin-admin resync`:
    /// enters every stored note in the ledger under its size by
    /// `stored_footprint`, drops the entries whose note is gone, then
    /// recounts. The pass scans the whole keyspace, so the periodic repair
    /// leaves it out while the ledger is measured. It is that from the end
    /// of one such pass to the start of the next.
    pub async fn resync_meter(&self) -> Result<MeterSnapshot, StoreError> {
        let measured = self.key("meter", "measured");
        let () = self.query(redis::cmd("DEL").arg(&measured)).await?;
        let note_prefix = self.key("note", "");
        let notes = self.scan_keys(&format!("{note_prefix}*")).await?;
        for page in notes.chunks(200) {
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
            let () = self.run(&adopt).await?;
        }
        let stored: HashSet<&str> = notes.iter().map(|key| &key[note_prefix.len()..]).collect();
        let mut entries = redis::pipe();
        let by_expiry = entries.cmd("ZRANGE").arg(self.key("meter", "expiry"));
        by_expiry.arg(0).arg(-1);
        entries.cmd("HKEYS").arg(self.key("meter", "sizes"));
        let entries: Vec<Vec<String>> = self.query_all(&entries).await?;
        let mut gone: Vec<&str> = entries.iter().flatten().map(String::as_str).collect();
        gone.retain(|id| !stored.contains(id));
        for page in gone.chunks(200) {
            let () = self.run(self.call(&DROP).arg(page)).await?;
        }
        let snapshot = self.recount_meter().await?;
        self.turn_on(measured, None).await?;
        Ok(snapshot)
    }

    /// Whether the ledger holds every stored note. Until its first full pass
    /// it may miss some, and the storage guard lets too much in.
    pub async fn is_measured(&self) -> Result<bool, StoreError> {
        let measured = self.key("meter", "measured");
        self.query(redis::cmd("EXISTS").arg(measured)).await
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
        names: &[String],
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
    pub async fn top_rejected_buckets(&self, limit: usize) -> Result<Vec<ByClient>, StoreError> {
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
        let of_operation = |hours: &[Vec<(String, u64)>]| largest(hours.concat(), limit);
        let largest = hours.chunks(2).map(of_operation);
        Ok(Operation::ALL.into_iter().zip(largest).collect())
    }

    /// The clients with the most requests in the current window, for each
    /// operation. A global limit refuses whoever comes next, so the refusals
    /// do not tell who used it up; these counters do.
    pub async fn busiest_buckets(&self, limit: usize) -> Result<Vec<ByClient>, StoreError> {
        let counters = self.scan_keys(&self.key("rate", "*:address:*")).await?;
        let mut requests: Vec<Vec<(String, u64)>> = vec![Vec::new(); Operation::ALL.len()];
        for page in counters.chunks(1000) {
            let counts: Vec<Option<u64>> = self.query(redis::cmd("MGET").arg(page)).await?;
            for (key, count) in page.iter().zip(counts) {
                let name = &key[self.prefix.len() + "rate:".len()..];
                let Some((counted_as, bucket)) = name.split_once(":address:") else {
                    continue;
                };
                // Resolving counts under a second name while hardened.
                let name = counted_as.trim_end_matches("_hardened");
                let operation = Operation::ALL.iter().position(|known| known.name() == name);
                if let (Some(operation), Some(count)) = (operation, count) {
                    requests[operation].push((bucket.to_string(), count));
                }
            }
        }
        let largest = requests.into_iter().map(|counts| largest(counts, limit));
        Ok(Operation::ALL.into_iter().zip(largest).collect())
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

/// Clients of one operation with a number each, the largest first.
pub type ByClient = (Operation, Vec<(String, u64)>);

/// Adds up the numbers of each client and keeps the clients with the most.
fn largest(counts: Vec<(String, u64)>, limit: usize) -> Vec<(String, u64)> {
    let mut totals: HashMap<String, u64> = HashMap::new();
    for (bucket, count) in counts {
        *totals.entry(bucket).or_default() += count;
    }
    let mut totals: Vec<_> = totals.into_iter().collect();
    totals.sort_by_key(|(bucket, total)| (Reverse(*total), bucket.clone()));
    totals.truncate(limit);
    totals
}

#[cfg(test)]
mod tests {
    use super::*;
    use tokio::{
        io::{AsyncBufReadExt, AsyncWriteExt, BufReader},
        net::TcpListener,
    };

    /// Stands in for a Valkey that knows no script yet, and answers `EVAL` and
    /// `SCRIPT LOAD` as told.
    async fn stand_in(listener: TcpListener, eval: &str, load: &str) -> std::io::Result<()> {
        let (requests, mut answers) = listener.accept().await?.0.into_split();
        let mut lines = BufReader::new(requests).lines();
        let mut loaded = false;
        // Each part of a command is a line of its own.
        while let Some(line) = lines.next_line().await? {
            let answer = match line.as_str() {
                "PING" => "+PONG\r\n",
                "CLIENT" => "+OK\r\n",
                "EVALSHA" if loaded => "+PONG\r\n",
                "EVALSHA" => "-NOSCRIPT No matching script.\r\n",
                "EVAL" => eval,
                "LOAD" => {
                    loaded = load.starts_with('+');
                    load
                }
                _ => continue,
            };
            answers.write_all(answer.as_bytes()).await?;
        }
        Ok(())
    }

    async fn store_that_answers(eval: &'static str, load: &'static str) -> Store {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let url = format!("redis://{}/", listener.local_addr().unwrap());
        tokio::spawn(stand_in(listener, eval, load));
        let timeout = Duration::from_secs(5);
        Store {
            connection: Connection::new(&url, timeout).unwrap(),
            prefix: "test:".to_string(),
            timeout,
        }
    }

    #[tokio::test]
    async fn a_script_that_valkey_does_not_know_is_sent_in_the_way_that_works() {
        // A full Valkey 9.2, a user whose ACL forbids `EVAL`, and a
        // configuration that switched it off.
        for (eval, load) in [
            ("+PONG\r\n", "-OOM command not allowed\r\n"),
            ("-NOPERM User nya has no permissions\r\n", "+hash\r\n"),
            ("-ERR unknown command 'EVAL', with args\r\n", "+hash\r\n"),
        ] {
            let store = store_that_answers(eval, load).await;
            assert_eq!(store.check().await, Ok(()), "{eval}");
        }
    }

    #[tokio::test]
    async fn a_valkey_that_runs_no_scripts_is_named_at_the_start_and_not_ready() {
        let no_lua = "-ERR Could not find scripting engine 'lua'\r\n";
        let store = store_that_answers(no_lua, no_lua).await;
        assert!(store.check().await.unwrap_err().contains("Lua"));
        assert_eq!(store.ping().await, Err(StoreError));
    }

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

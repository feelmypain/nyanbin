//! Lua scripts and how they are called. Valkey keeps a script that it has run
//! once, and knows it by its hash from then on.

use redis::{
    Cmd, ErrorKind, FromRedisValue, RedisResult, ServerErrorKind, ToRedisArgs,
    aio::ConnectionManager,
};
use ring::digest::{SHA1_FOR_LEGACY_USE_ONLY, digest};

use crate::note::hex;

pub struct Script {
    source: String,
    hash: String,
}

impl Script {
    pub fn new(source: String) -> Self {
        let hash = hex(digest(&SHA1_FOR_LEGACY_USE_ONLY, source.as_bytes()).as_ref());
        Self { source, hash }
    }
}

/// A script with its `KEYS` and `ARGV`.
pub struct Call {
    script: &'static Script,
    keys: Vec<Vec<u8>>,
    args: Vec<Vec<u8>>,
}

impl Call {
    pub fn new(script: &'static Script) -> Self {
        Self {
            script,
            keys: Vec::new(),
            args: Vec::new(),
        }
    }

    pub fn key(&mut self, key: impl ToRedisArgs) -> &mut Self {
        key.write_redis_args(&mut self.keys);
        self
    }

    /// One argument, or each element of a list.
    pub fn arg(&mut self, value: impl ToRedisArgs) -> &mut Self {
        value.write_redis_args(&mut self.args);
        self
    }

    fn command(&self, name: &str, script: &str) -> Cmd {
        let mut command = redis::cmd(name);
        command.arg(script).arg(self.keys.len());
        command.arg(&self.keys).arg(&self.args);
        command
    }

    /// Sends the source only if Valkey does not know the script.
    pub async fn invoke<T: FromRedisValue>(
        &self,
        connection: &mut ConnectionManager,
    ) -> RedisResult<T> {
        let known = self.command("EVALSHA", &self.script.hash);
        let answer = known.query_async(connection).await;
        if !refused(&answer, ServerErrorKind::NoScript) {
            return answer;
        }
        let whole = self.command("EVAL", &self.script.source);
        let answer = whole.query_async(connection).await;
        if !refused(&answer, ServerErrorKind::NoPerm) {
            return answer;
        }
        // An ACL can allow this way alone. It is the last one, because Valkey
        // 9.2 no longer takes it once its memory is full.
        let mut load = redis::cmd("SCRIPT");
        load.arg("LOAD").arg(&self.script.source);
        load.exec_async(connection).await?;
        known.query_async(connection).await
    }
}

fn refused<T>(answer: &RedisResult<T>, kind: ServerErrorKind) -> bool {
    matches!(answer, Err(error) if error.kind() == ErrorKind::Server(kind))
}

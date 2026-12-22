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

    /// Sends the source only if Valkey does not know the script. `SCRIPT LOAD`
    /// is no way to do that: Valkey 9.2 refuses it once its memory is full.
    pub async fn invoke<T: FromRedisValue>(
        &self,
        connection: &mut ConnectionManager,
    ) -> RedisResult<T> {
        let known = self.command("EVALSHA", &self.script.hash);
        match known.query_async(connection).await {
            Err(error) if error.kind() == ErrorKind::Server(ServerErrorKind::NoScript) => {
                let whole = self.command("EVAL", &self.script.source);
                whole.query_async(connection).await
            }
            answer => answer,
        }
    }
}

//! The connection to Valkey: how long a command waits for its answer, and
//! when the connection itself is given up.

use redis::{
    Client, IntoConnectionInfo, RedisResult,
    aio::{ConnectionManager, ConnectionManagerConfig},
    io::tcp::{TcpSettings, socket2::TcpKeepalive},
};
use std::{
    future::Future,
    mem,
    sync::{Arc, Mutex, MutexGuard, PoisonError},
    time::Duration,
};
use tokio::time::timeout;

use super::StoreError;

/// After this many commands in a row without an answer, the connection is
/// replaced.
const MAX_UNANSWERED: u32 = 3;
/// How long a connection may be quiet before the system checks that the other
/// side is still there, and how often it asks again.
const KEEPALIVE_AFTER: Duration = Duration::from_secs(15);
const KEEPALIVE_EVERY: Duration = Duration::from_secs(5);

/// What its commands have shown about a connection. The manager reconnects on
/// its own once it learns that a connection is gone. But one that was cut
/// without a word, by a firewall or a host that lost power, takes commands as
/// before, and nothing ever comes back.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Health {
    /// The last command to finish was answered.
    Healthy,
    /// The last ones, this many in a row, were not.
    InDoubt(u32),
    /// Given up: later commands use a new connection.
    Replaced,
}

impl Health {
    fn after(self, answered: bool) -> Self {
        match self {
            Self::Replaced => Self::Replaced,
            _ if answered => Self::Healthy,
            Self::Healthy => Self::InDoubt(1),
            Self::InDoubt(unanswered) if unanswered + 1 < MAX_UNANSWERED => {
                Self::InDoubt(unanswered + 1)
            }
            Self::InDoubt(_) => Self::Replaced,
        }
    }
}

struct Link {
    manager: ConnectionManager,
    health: Mutex<Health>,
}

impl Link {
    /// Opened by its first command.
    fn new(client: &Client, connect_timeout: Duration) -> RedisResult<Arc<Self>> {
        // `Connection::ask` limits every wait for an answer, so the manager's
        // own limit of half a second is taken away.
        let settings = ConnectionManagerConfig::new()
            .set_connection_timeout(Some(connect_timeout))
            .set_response_timeout(None);
        Ok(Arc::new(Self {
            manager: ConnectionManager::new_lazy_with_config(client.clone(), settings)?,
            health: Mutex::new(Health::Healthy),
        }))
    }

    /// Takes note of how a command ended. True for the one command that
    /// makes this a connection to replace.
    fn gives_up(&self, answered: bool) -> bool {
        let mut health = lock(&self.health);
        let next = health.after(answered);
        mem::replace(&mut *health, next) != next && next == Health::Replaced
    }
}

pub struct Connection {
    client: Client,
    connect_timeout: Duration,
    link: Mutex<Arc<Link>>,
}

impl Connection {
    pub fn new(url: &str, connect_timeout: Duration) -> RedisResult<Self> {
        let keepalive = TcpKeepalive::new()
            .with_time(KEEPALIVE_AFTER)
            .with_interval(KEEPALIVE_EVERY);
        let address = url
            .into_connection_info()?
            .set_tcp_settings(TcpSettings::default().set_keepalive(keepalive));
        let client = Client::open(address)?;
        Ok(Self {
            link: Mutex::new(Link::new(&client, connect_timeout)?),
            client,
            connect_timeout,
        })
    }

    /// Sends a command and waits for its answer, but not longer than `limit`.
    /// Valkey may still run a command that was given up.
    pub async fn ask<T, F>(
        &self,
        limit: Duration,
        command: impl FnOnce(ConnectionManager) -> F,
    ) -> Result<T, StoreError>
    where
        F: Future<Output = RedisResult<T>>,
    {
        let link = lock(&self.link).clone();
        let answer = timeout(limit, command(link.manager.clone())).await;
        // An error is an answer too, or the manager's word that it reconnects.
        if link.gives_up(answer.is_ok()) {
            if let Ok(replacement) = Link::new(&self.client, self.connect_timeout) {
                *lock(&self.link) = replacement;
            }
        }
        answer.map_err(|_| StoreError)?.map_err(|_| StoreError)
    }
}

fn lock<T>(mutex: &Mutex<T>) -> MutexGuard<'_, T> {
    mutex.lock().unwrap_or_else(PoisonError::into_inner)
}

#[cfg(test)]
mod tests {
    use super::*;

    /// The health of a connection after its commands ended like this.
    fn health(answers: &[bool]) -> Health {
        let start = Health::Healthy;
        answers
            .iter()
            .fold(start, |health, &answered| health.after(answered))
    }

    #[test]
    fn three_unanswered_commands_in_a_row_replace_a_connection() {
        assert_eq!(health(&[false]), Health::InDoubt(1));
        assert_eq!(health(&[false, false]), Health::InDoubt(2));
        assert_eq!(health(&[false, false, false]), Health::Replaced);
    }

    #[test]
    fn an_answer_in_between_clears_the_doubt() {
        assert_eq!(health(&[false, false, true]), Health::Healthy);
        assert_eq!(health(&[false, false, true, false]), Health::InDoubt(1));
    }

    #[tokio::test]
    async fn only_one_command_asks_for_the_replacement() {
        let client = Client::open("redis://127.0.0.1:1/").unwrap();
        let link = Link::new(&client, Duration::from_secs(1)).unwrap();
        let answers = [false, false, false, false, true, false];
        let asks = answers.map(|answered| link.gives_up(answered));
        assert_eq!(asks, [false, false, true, false, false, false]);
    }
}

use std::{
    env,
    ffi::OsString,
    io::{self, Write},
    process::ExitCode,
    time::Duration,
};

use nyanbin::{
    config::Config,
    note::is_note_id,
    rate_limit::Operation,
    store::{ByClient, Store, StoreError, Switch},
};

const DEFAULT_BLOCK_TTL_SECONDS: u64 = 3_600;
const MAX_BLOCK_TTL_SECONDS: u64 = 31_536_000;
const COUNTER_MINUTES: usize = 5;
const USAGE: &str = "Usage:
  nyanbin-admin stats
  nyanbin-admin switch <writes_off|writes_small_only|short_off|resolve_hardened> <on|off>
  nyanbin-admin revoke <note-id> --yes
  nyanbin-admin block <bucket> [--ttl <seconds>]
  nyanbin-admin unblock <bucket>
  nyanbin-admin resync";

#[derive(Debug, PartialEq, Eq)]
enum Command {
    Help,
    Stats,
    Switch { switch: Switch, on: bool },
    Revoke { id: String },
    Block { bucket: String, ttl: Duration },
    Unblock { bucket: String },
    Resync,
}

#[tokio::main]
async fn main() -> ExitCode {
    match run().await {
        Ok(()) => ExitCode::SUCCESS,
        Err(message) => {
            eprintln!("nyanbin-admin: {message}");
            ExitCode::FAILURE
        }
    }
}

async fn run() -> Result<(), String> {
    let args: Result<Vec<String>, OsString> =
        env::args_os().skip(1).map(OsString::into_string).collect();
    let command = parse_args(args.map_err(|_| format!("arguments must be text\n{USAGE}"))?)?;
    if command == Command::Help {
        return print(USAGE);
    }

    let config = Config::from_env()?;
    let store = Store::connect(&config).await?;
    let answer = execute(&store, &config, command).await;
    print(&answer.map_err(|StoreError| "Valkey command failed".to_string())?)
}

/// Writes the answer. A reader that has seen enough and left, such as
/// `head`, is no reason to fail.
fn print(answer: &str) -> Result<(), String> {
    match writeln!(io::stdout(), "{answer}") {
        Err(error) if error.kind() != io::ErrorKind::BrokenPipe => {
            Err(format!("could not write the answer: {error}"))
        }
        _ => Ok(()),
    }
}

async fn execute(store: &Store, config: &Config, command: Command) -> Result<String, StoreError> {
    let outcome = |done, yes, no| if done { yes } else { no };
    Ok(match command {
        Command::Help => USAGE.to_string(),
        Command::Stats => stats(store, config.storage_budget_bytes).await?,
        Command::Switch { switch, on } => {
            store.set_switch(switch, on).await?;
            format!("switch {}={}", switch.name(), outcome(on, "on", "off"))
        }
        Command::Revoke { id } => {
            let removed = store.revoke(&id).await?;
            format!("revoke {id}={}", outcome(removed, "deleted", "not_found"))
        }
        Command::Block { bucket, ttl } => {
            store.block_bucket(&bucket, ttl).await?;
            format!("block {bucket}=on ttl={}", ttl.as_secs())
        }
        Command::Unblock { bucket } => {
            let removed = store.unblock_bucket(&bucket).await?;
            format!("block {bucket}={}", outcome(removed, "off", "not_found"))
        }
        Command::Resync => {
            let snapshot = store.resync_meter().await?;
            format!("storage bytes={} notes={}", snapshot.bytes, snapshot.notes)
        }
    })
}

/// The names of the counters that the store keeps for an operation.
fn counters(operation: Operation) -> impl Iterator<Item = String> {
    let mut kinds = vec!["", "_limited", "_limited_global"];
    if operation.switch().is_some() {
        kinds.push("_disabled");
    }
    kinds.extend(match operation {
        Operation::Commit => &["_pressure", "_quota"][..],
        Operation::ShortResolve => &["_hit", "_miss"],
        _ => &[],
    });
    let name = operation.name();
    kinds.into_iter().map(move |kind| format!("{name}{kind}"))
}

async fn stats(store: &Store, budget: u64) -> Result<String, StoreError> {
    let used = store.meter_bytes().await?;
    let mut lines = vec![format!("storage_bytes={used}")];
    // The server refuses large notes from 90% of the budget, and all from 98%.
    if let Some(percent) = (used * 100).checked_div(budget) {
        lines.push(format!("storage_budget_bytes={budget}"));
        lines.push(format!("storage_used_percent={percent}"));
        lines.push(format!("storage_measured={}", store.is_measured().await?));
    }
    let blocked = store.blocked_bucket_count().await?;
    lines.push(format!("blocked_buckets={blocked}"));
    for (switch, on) in Switch::ALL.into_iter().zip(store.switches().await?) {
        lines.push(format!("switch.{}={on}", switch.name()));
    }
    lines.push(format!("counters_last_{COUNTER_MINUTES}m:"));
    let names: Vec<String> = Operation::ALL.into_iter().flat_map(counters).collect();
    let totals = store.counter_totals(&names, COUNTER_MINUTES).await?;
    for (name, total) in names.iter().zip(totals) {
        lines.push(format!("  {name}={total}"));
    }
    let mut list = |title: &str, clients: Vec<ByClient>| {
        lines.push(format!("{title}:"));
        for (operation, buckets) in clients {
            for (bucket, count) in buckets {
                lines.push(format!("  {} {bucket}={count}", operation.name()));
            }
        }
    };
    list("top_rejected_buckets", store.top_rejected_buckets(5).await?);
    list("busiest_buckets", store.busiest_buckets(10).await?);
    Ok(lines.join("\n"))
}

fn parse_args(args: impl IntoIterator<Item = String>) -> Result<Command, String> {
    let args: Vec<String> = args.into_iter().collect();
    let values: Vec<&str> = args.iter().map(String::as_str).collect();
    match values.as_slice() {
        [] | ["help" | "--help" | "-h"] => Ok(Command::Help),
        ["stats"] => Ok(Command::Stats),
        ["resync"] => Ok(Command::Resync),
        ["switch", name, state] => {
            let switch = Switch::ALL
                .into_iter()
                .find(|switch| switch.name() == *name);
            let switch = switch.ok_or_else(|| format!("unknown switch {name}\n{USAGE}"))?;
            match *state {
                "on" => Ok(Command::Switch { switch, on: true }),
                "off" => Ok(Command::Switch { switch, on: false }),
                _ => Err(format!("switch state must be on or off\n{USAGE}")),
            }
        }
        ["revoke", id, "--yes"] => {
            if !is_note_id(id) {
                return Err("note ID must be 32 base62 characters".to_string());
            }
            Ok(Command::Revoke {
                id: (*id).to_string(),
            })
        }
        ["revoke", ..] => Err(format!(
            "revoke requires a valid note ID and --yes\n{USAGE}"
        )),
        ["block", bucket] => Ok(Command::Block {
            bucket: parse_bucket(bucket)?,
            ttl: Duration::from_secs(DEFAULT_BLOCK_TTL_SECONDS),
        }),
        ["block", bucket, "--ttl", seconds] => {
            let seconds: u64 = seconds
                .parse()
                .map_err(|_| "block TTL must be an integer number of seconds".to_string())?;
            if !(1..=MAX_BLOCK_TTL_SECONDS).contains(&seconds) {
                return Err(format!(
                    "block TTL must be between 1 and {MAX_BLOCK_TTL_SECONDS} seconds"
                ));
            }
            Ok(Command::Block {
                bucket: parse_bucket(bucket)?,
                ttl: Duration::from_secs(seconds),
            })
        }
        ["unblock", bucket] => Ok(Command::Unblock {
            bucket: parse_bucket(bucket)?,
        }),
        _ => Err(USAGE.to_string()),
    }
}

fn parse_bucket(value: &str) -> Result<String, String> {
    if value.len() == 32
        && value
            .bytes()
            .all(|byte| byte.is_ascii_digit() || (b'a'..=b'f').contains(&byte))
    {
        Ok(value.to_string())
    } else {
        Err("bucket must be exactly 32 lowercase hexadecimal characters".to_string())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn args(values: &[&str]) -> Vec<String> {
        values.iter().map(|value| (*value).to_string()).collect()
    }

    #[test]
    fn revoke_requires_explicit_confirmation() {
        let id = "0123456789abcdefghijklmnopqrstuv";
        assert!(parse_args(args(&["revoke", id])).is_err());
        assert_eq!(
            parse_args(args(&["revoke", id, "--yes"])).unwrap(),
            Command::Revoke { id: id.to_string() }
        );
    }

    #[test]
    fn block_accepts_only_pseudonymous_bucket_format() {
        let bucket = "0123456789abcdef0123456789abcdef";
        assert_eq!(
            parse_args(args(&["block", bucket, "--ttl", "90"])).unwrap(),
            Command::Block {
                bucket: bucket.to_string(),
                ttl: Duration::from_secs(90),
            }
        );
        assert!(parse_args(args(&["block", "127.0.0.1"])).is_err());
        assert!(parse_args(args(&["block", bucket, "--ttl", "0"])).is_err());
    }

    #[test]
    fn switch_names_and_states_are_closed_sets() {
        assert!(parse_args(args(&["switch", "writes_off", "on"])).is_ok());
        assert!(parse_args(args(&["switch", "unknown", "on"])).is_err());
        assert!(parse_args(args(&["switch", "writes_off", "maybe"])).is_err());
    }
}

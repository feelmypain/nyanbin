use std::{env, process::ExitCode, time::Duration};

use nyanbin::{
    config::Config,
    note::validate_id,
    store::{Store, StoreError, Switch},
};

const DEFAULT_BLOCK_TTL_SECONDS: u64 = 3_600;
const MAX_BLOCK_TTL_SECONDS: u64 = 31_536_000;
const COUNTER_MINUTES: usize = 5;
const COUNTERS: &[&str] = &[
    "reserve",
    "reserve_limited",
    "reserve_disabled",
    "commit",
    "commit_limited",
    "commit_disabled",
    "commit_pressure",
    "commit_quota",
    "reveal",
    "reveal_limited",
    "info",
    "info_limited",
    "delete",
    "delete_limited",
    "short_create",
    "short_create_limited",
    "short_create_disabled",
    "short_resolve",
    "short_resolve_limited",
    "short_resolve_disabled",
    "short_resolve_hit",
    "short_resolve_miss",
];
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
    let command = parse_args(env::args().skip(1))?;
    if command == Command::Help {
        println!("{USAGE}");
        return Ok(());
    }

    let config = Config::from_env()?;
    let store = Store::connect(&config).await?;
    let answer = execute(&store, command).await;
    println!("{}", answer.map_err(|error| error.to_string())?);
    Ok(())
}

async fn execute(store: &Store, command: Command) -> Result<String, StoreError> {
    let outcome = |done, yes, no| if done { yes } else { no };
    Ok(match command {
        Command::Help => USAGE.to_string(),
        Command::Stats => stats(store).await?,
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

async fn stats(store: &Store) -> Result<String, StoreError> {
    let mut lines = vec![
        format!("storage_bytes={}", store.meter_bytes().await?),
        format!("blocked_buckets={}", store.blocked_bucket_count().await?),
    ];
    for (switch, on) in Switch::ALL.into_iter().zip(store.switches().await?) {
        lines.push(format!("switch.{}={on}", switch.name()));
    }
    lines.push(format!("counters_last_{COUNTER_MINUTES}m:"));
    let totals = store.counter_totals(COUNTERS, COUNTER_MINUTES).await?;
    for (name, total) in COUNTERS.iter().zip(totals) {
        lines.push(format!("  {name}={total}"));
    }
    lines.push("top_rejected_buckets:".to_string());
    for (operation, buckets) in store.top_rejected_buckets(5).await? {
        for (bucket, count) in buckets {
            lines.push(format!("  {} {bucket}={count}", operation.name()));
        }
    }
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
            if validate_id(id).is_err() {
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

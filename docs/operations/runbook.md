# Nyanbin operations runbook

A generic incident playbook for operators of a public Nyanbin instance. It assumes the setup of the [edge guide](../deployment/edge-hardening.md): an edge CDN/WAF, an origin nginx with Authenticated Origin Pulls, the app container, and Valkey. All hostnames and addresses below are placeholders.

## Observation surface

Nyanbin intentionally exposes only privacy-safe signals:

- **`ctr:*` minute counters** in Valkey — per-operation aggregate counts of requests, rejections (rate-limited, storage-pressure, disabled), and short-resolve hits/misses, bucketed per minute. No client identity is attached.
- **`nyanbin-admin stats`** — run inside the app container (`docker exec <app-container> nyanbin-admin stats`); prints the switches, the number of blocked buckets, the counters of the last five minutes, and:
  - `storage_used_percent` — the occupancy that the thresholds below refer to, with `storage_bytes` and `storage_budget_bytes` behind it. Left out when the budget is `0`.
  - `storage_measured` — `false` until the server has gone through all stored notes once. It does so when it starts, and tries again by itself if that fails. When Valkey loses its data, the next periodic pass (`NYANBIN_STORAGE_METER_RESYNC_SECONDS`) does it again. While this reads `false`, occupancy may be too low. Left out as well when the budget is `0`.
  - `<operation>_limited` — all requests refused by a rate limit or a block, and `<operation>_limited_global` — those among them that met the limit for all clients together. Uploads over the hourly byte quota get `429` too, but count as `commit_quota`.
  - `top_rejected_buckets` — the clients refused most often this hour and the last, five for each operation. A client limit, a block, and the hourly byte quota all count.
  - `busiest_buckets` — the clients with the most requests in the current window, ten for each operation.
- **`/api/ready`** — `200` only when Valkey is usable; the canonical dependency probe.
- **`/api/live`** — process liveness, independent of Valkey.
- Reverse-proxy status-code and latency metrics (aggregate only).

### What is never logged

By design, and it must stay this way through any incident:

- request or response **bodies** and **envelopes** (ciphertext included);
- **raw client IPs** in application state — rate-limit and quota buckets are pseudonymous;
- **note-ID ↔ client joins** — nothing correlates who created or read which note;
- **tokens** of any kind (delete tokens, their verifiers appear only in storage);
- **URLs with fragments** — the fragment is the key for secret-keyed notes.

If a diagnostic step would require adding any of the above, the answer is no. Escalate with aggregates.

## Symptom → diagnosis → action

| Symptom | Diagnosis | Action |
| --- | --- | --- |
| Commit volume spikes; `ctr:*` commit counters and stored bytes climbing fast | Write flood (spam or storage-fill attempt) | `nyanbin-admin switch writes_small_only on` to brownout large commits while small legitimate notes keep working; find the offending pseudonymous bucket(s) under `top_rejected_buckets` and `busiest_buckets` in `nyanbin-admin stats` and `nyanbin-admin block <bucket> --ttl <seconds>`, which without `--ttl` ends after an hour; revert the switch once counters normalize |
| Storage occupancy ≥ 90% | Occupancy guard has auto-browned-out large commits (`507 storage_pressure` for envelopes over 64 KiB) | Expected automatic behavior — verify with `nyanbin-admin stats`; watch the trend. Occupancy estimates Valkey memory (base64 envelopes plus per-note overhead), so compare it with `INFO memory` there, not with decoded note sizes. If the two drift apart, `nyanbin-admin resync` measures every note again and drops entries whose note is gone |
| Storage occupancy approaching 98% | Full commit brownout imminent (all commits → `507`) | `nyanbin-admin switch writes_off on` to fail cleanly instead of at the memory ceiling. Occupancy then falls on its own as notes expire or are read for the last time. To make room at once, raise the limit of the running Valkey (`valkey-cli CONFIG SET maxmemory <bytes>`, because a restart empties an ephemeral store), raise `NYANBIN_STORAGE_BUDGET_BYTES`, and restart the app alone (`docker compose up -d --no-deps app`). Set `VALKEY_MAXMEMORY` to the same value for the next start of Valkey, and keep to `--no-deps app` until then: otherwise Compose recreates Valkey for the changed value, which deletes all notes. If one client filled the store, block its bucket and `nyanbin-admin revoke` the notes you know of. Lowering `NYANBIN_MAX_EXPIRES_IN` does not help here: it affects new notes only, and every stored note keeps the expiry it was created with. Re-enable writes once occupancy recedes |
| Short-resolve miss ratio spikes (`ctr:*` short-resolve misses ≫ hits) | Short-code enumeration attempt (codes are 6 digits) | The `resolve_hardened` switch auto-arms for ten minutes and cuts the per-client and global resolve limits to a tenth. To hold it beyond that, `nyanbin-admin switch resolve_hardened on`: a hold has no expiry and the auto-arming never replaces it, so switch it off when done. If the pattern persists, `nyanbin-admin switch short_off on` — bare password links (`/note/{id}`) are unaffected, only `/s/{code}` resolution stops |
| Operator takedown decision for a specific note | Note ID needs removal | `nyanbin-admin revoke <id> --yes`; optionally `nyanbin-admin block <bucket>` if a rejection pattern identifies the creating bucket. Never attempt to decrypt or inspect content — the operator cannot, and that is the point |
| `/api/ready` returns `503`; all writes and reveals fail | Valkey down or unreachable | Everything fails closed by design — no data-integrity risk. Restore Valkey (container restart, memory, network); the app self-recovers without restart once Valkey returns, and it replaces a connection that went silent after three commands in a row without an answer. A reveal that failed while the connection broke may have used its read. Remember the default deployment is ephemeral: notes stored before a Valkey restart are gone |
| Requests appear at the origin without edge headers, or origin IP shows up in scans | Suspected origin bypass | Verify `ssl_verify_client on` and the origin-pull CA path in nginx, verify the firewall still allowlists only edge IP ranges, then rotate the origin IP and update edge configuration |
| Sustained `429` on one operation for all clients | Per-operation global cap tripping (attack or organic growth) | Look for the operation whose `_limited_global` counter climbs in `nyanbin-admin stats`; if organic, raise the matching `NYANBIN_RATE_LIMIT_GLOBAL_<OP>_REQUESTS`; if hostile, block the dominant buckets, which are listed there under `busiest_buckets`, and leave the cap alone |

## Alert-threshold suggestions

Tune to instance size; these are sane starting points:

| Signal | Suggested trigger |
| --- | --- |
| Global per-operation cap trips | Sustained for > 3 minutes |
| Storage occupancy (`storage_used_percent`) | Warn at 80%, page at 90%, critical at 98% |
| Short-resolve miss ratio | Trip when misses dominate hits over a 5-minute window |
| Valkey operation latency | Warn approaching `NYANBIN_REDIS_TIMEOUT_MS` |
| 5xx ratio at the edge or origin | Warn > 1% of requests over 5 minutes |
| `/api/ready` | Page on any failing probe |

## Kill-switch reference

All switches are Valkey-backed and take effect immediately without redeploy or restart. A switch is on while its key holds `1`; any other value counts as off:

| Switch | Effect | Typical trigger |
| --- | --- | --- |
| `writes_off` | Reserve and commit → `503 writes_disabled` | Storage exhaustion, active incident |
| `writes_small_only` | Large commits → `507 storage_pressure` | Write flood, ≥ 90% occupancy pre-emption |
| `short_off` | Short create and resolve → `503 short_disabled` | Persistent short-code enumeration |
| `resolve_hardened` | Short-resolve per-client and global limits cut to a tenth | Auto-arms for ten minutes on miss-ratio spikes; a manual hold stays until switched off |

Toggle with `nyanbin-admin switch <name> on|off` inside the app container. Reads, reveals, deletes, and existing password links keep working under every switch except a full Valkey outage.

Switches, blocks and limits save storage, not bandwidth: the app reads a refused upload to its end, up to 24 MiB, because its sender would not see the answer otherwise. A refused client that sends less than 64 kbit/s is cut off: within a minute at half that speed or less, and later the closer it gets to it.

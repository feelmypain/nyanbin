# Edge and origin hardening

A reference configuration for a public Nyanbin instance: Cloudflare (or a comparable CDN with a web application firewall) at the edge, nginx on the origin server, the app and Valkey behind it. Replace `example.com`, `203.0.113.10`, and the certificate paths with your own values. For one server without a CDN, [`examples/nginx`](../../examples/nginx/docker-compose.yaml) is enough.

## Origin nginx

### Rate-limit zones (`http` context)

```nginx
# General per-IP API budget.
limit_req_zone $binary_remote_addr zone=nyanbin_api:10m rate=30r/s;

# Stricter budget for short-code resolution — the only guessable surface.
limit_req_zone $binary_remote_addr zone=nyanbin_short:10m rate=5r/s;
```

### Real client IP restoration (`http` context)

Declare **every** published Cloudflare CIDR (their list changes occasionally — re-sync it when you update nginx), then trust the `CF-Connecting-IP` header:

```nginx
# Repeat for each published Cloudflare IPv4 and IPv6 range:
set_real_ip_from 198.51.100.0/24;   # placeholder — use the real published ranges
set_real_ip_from 2001:db8::/32;     # placeholder — use the real published ranges

real_ip_header CF-Connecting-IP;
```

### Server block

```nginx
server {
    listen 443 ssl;
    http2 on;
    server_name example.com;

    # --- TLS ---
    ssl_certificate     /etc/nginx/tls/example.com.fullchain.pem;
    ssl_certificate_key /etc/nginx/tls/example.com.key.pem;
    ssl_protocols TLSv1.2 TLSv1.3;
    ssl_prefer_server_ciphers off;

    # --- Authenticated Origin Pulls ---
    # Only a client with the Cloudflare origin-pull certificate gets an answer
    # from the app. nginx answers everyone else with "400 No required SSL
    # certificate was sent".
    ssl_client_certificate /etc/nginx/cloudflare-origin-pull-ca.pem;
    ssl_verify_client on;

    # --- Logs ---
    # Both logs name the client and, in the path, the note. See the notes below.
    access_log off;
    error_log /var/log/nginx/error.log crit;

    # --- Body size ---
    # NYANBIN_MAX_ENVELOPE_BYTES limits the *decoded* envelope; the JSON body
    # carries base64url (×4/3) plus field overhead. For the 1 MiB default,
    # 2m leaves comfortable slack. Scale this with your envelope limit.
    client_max_body_size 2m;

    # --- Throttle answers in the API's own shape ---
    # The API promises a JSON error and a Retry-After header on every 429.
    # Left alone, nginx answers its own limit_req rejections with an HTML
    # page and no Retry-After. The app's own 429s are not touched: they pass
    # through as long as proxy_intercept_errors stays off, which is the default.
    limit_req_status 429;
    error_page 429 = @rate_limited;

    location @rate_limited {
        default_type application/json;
        # Both zones above admit requests again within a second. Raise this
        # if you lower a zone below 1r/s.
        add_header Retry-After 1 always;
        add_header Cache-Control no-store always;
        add_header X-Content-Type-Options nosniff always;
        return 429 '{"code":"rate_limited","message":"Too many requests; try again later"}';
    }

    # --- What the app learns about the client ---
    # Applies to every location below. $remote_addr is the restored client
    # address, and X-Forwarded-For is the only header of its kind the app reads.
    proxy_set_header Host $host;
    proxy_set_header X-Forwarded-For $remote_addr;

    # --- Unthrottled health and metadata ---
    # Exact matching keeps every note and short-link operation under the
    # abuse-sensitive locations below.
    location ~ ^/api/(?:live|ready|status|openapi\.json)$ {
        proxy_pass http://127.0.0.1:8000;
    }

    # --- Stricter zone for short-code resolution ---
    location /api/short/ {
        limit_req zone=nyanbin_short burst=10 nodelay;
        proxy_pass http://127.0.0.1:8000;
    }

    # --- General note API and unknown API routes ---
    location /api/ {
        limit_req zone=nyanbin_api burst=60 nodelay;
        proxy_pass http://127.0.0.1:8000;
    }

    # --- Static frontend and note pages ---
    location / {
        proxy_pass http://127.0.0.1:8000;
    }
}
```

Notes:

- Set `NYANBIN_TRUSTED_PROXY_CIDRS` to the address from which this nginx reaches the app, and to nothing else. If nginx runs on the host and the app in Compose, that is the gateway of the container network, not `127.0.0.1`. The README shows [how to find it](../../README.md#trusted-proxies).
- A request that nginx throttles gets `429` with `Content-Type: application/json`, `Retry-After: 1`, and the body `{"code":"rate_limited","message":"…"}`, the same shape as the app's own rate-limit answer. If the instance allows cross-origin browsers (`NYANBIN_CORS_ORIGINS`), add the matching `Access-Control-Allow-Origin` and `Access-Control-Expose-Headers: Retry-After` to `@rate_limited` as well; without them those browsers see a network error instead of the 429.
- Do not add response caching, request coalescing, or retry-on-error for `/api/` — reveal consumes a read and must reach the app exactly as sent.
- The app closes a connection that is idle for 30 seconds. If nginx keeps connections to the app open, which it does by default for an `upstream` block since version 1.29.7, set `keepalive_timeout 25s;` in that block. Otherwise a request can meet a connection that the app is just closing.
- nginx receives an upload completely before it passes it on, as some CDNs do, and the app's reservation has to last that long. With the defaults, the largest note then needs a line of about 100 kbit/s. If you allow larger notes, raise `NYANBIN_RESERVATION_TTL_SECONDS` as well.
- Keep note IDs and short codes out of the logs, so that a leaked log cannot be matched with notes. They are in the paths `/api/notes/…`, `/api/short/…`, `/note/…`, and `/s/…`. If you need an access log, write a shortened path with a mapped log variable. The error log cannot be shortened. At the level `error`, it names the client and the path for every failure and every throttled request, and at the usual `notice` also for every upload over about 10 KB. Use those levels only while you look for a fault.

## Post-quantum TLS

Note contents never depend on public-key cryptography (see [Cryptography and wire format](../../README.md#cryptography-and-wire-format)), but share URLs and passwords cross TLS. A future quantum computer could break a classical key exchange (X25519, P-256) recorded today. That would expose any link or password sent in the session, and with it any note that still exists by then. The hybrid group X25519MLKEM768 closes that gap, and current browsers already offer it.

- **Edge.** Cloudflare negotiates X25519MLKEM768 with browsers that offer it, and can use it toward an origin that supports it.
- **Origin.** nginx gets the group from OpenSSL 3.5 or later, whose default group list already prefers it. The simplest configuration therefore sets no `ssl_ecdh_curve` at all. If you list groups, put the hybrid one first:

  ```nginx
  ssl_ecdh_curve X25519MLKEM768:X25519:prime256v1;
  ```

  A classical-only list such as `ssl_ecdh_curve X25519:prime256v1;` switches it off. nginx takes the setting from the default server of each `listen` address, not from the virtual host that SNI later selects, because the key exchange happens first. Put it in the `http` block or the default server, and remove copies elsewhere that would mislead the next reader.
- **Verify.** Run this with OpenSSL 3.5 or later; Chrome's DevTools Security panel shows the same group for the edge:

  ```sh
  openssl s_client -connect origin.example.com:443 -servername example.com \
    -groups X25519MLKEM768 </dev/null 2>&1 | grep -i 'negotiated'
  ```

  It prints `Negotiated TLS1.3 group: X25519MLKEM768`. With Authenticated Origin Pulls on, nginx still refuses the request afterwards for want of a client certificate, but the key exchange has completed by then. Point the same command at the public hostname to check the edge.
- **Sharing.** A link sent over a channel without a post-quantum key exchange has the same exposure. Prefer a messenger that has one, and burn-after-reading notes, which are gone long before such an attack could matter.

## Firewall

Accept 443 only from the published Cloudflare IP ranges and drop everything else, so that scanners do not reach the origin at all:

```sh
# nftables sketch — populate the set from Cloudflare's published ranges.
nft add set inet filter cf_ranges '{ type ipv4_addr; flags interval; }'
nft add rule inet filter input tcp dport 443 ip saddr @cf_ranges accept
nft add rule inet filter input tcp dport 443 drop
```

Keep the origin IP (e.g. `203.0.113.10`) out of DNS, certificates with revealing SANs, status pages, the banners of outgoing connections, and anything else public. If it leaks, rotate it.

## Cloudflare dashboard checklist

| Setting | Value | Why |
| --- | --- | --- |
| SSL/TLS mode | **Full (strict)** | The edge validates the origin certificate; anything weaker allows on-path substitution of the origin |
| Authenticated Origin Pulls | **Enabled zone-wide** | Pairs with `ssl_verify_client on` at the origin; both halves are required |
| Rate limiting rule | Per-IP rule on `/api/notes/*` and `/api/short/*`; start near 300 requests/minute per IP and tune from the app's own 429 rates | Absorb volumetric floods without throttling `/api/live`, `/api/ready`, `/api/status`, or `/api/openapi.json`; all note write endpoints remain covered |
| Bot Fight Mode / challenges | Scope challenges to human-facing short-link pages (`/s/*`) **only**; never challenge any `/api/*` path | The `nyanbin` CLI and non-browser clients cannot solve a browser challenge; a zone-wide challenge silently breaks them |
| Cache rules | **Bypass cache for `/api/*`** | Reveal is consuming and commit is stateful; a cached API response is a correctness and privacy failure |
| Always Use HTTPS | Enabled | No plaintext window for the share URL path portion |

## Verification

After any edge or origin change:

1. **The origin refuses direct requests.** Send the public hostname to the origin IP, past the edge:

   ```sh
   curl https://example.com/api/status --resolve example.com:443:203.0.113.10
   ```

   With the firewall rule above, the connection times out. Without it, from an address the firewall lets through, nginx answers `400 No required SSL certificate was sent`. Status JSON means that the origin is open.
2. **Requests through the edge work.** The same command without `--resolve` returns status JSON.
3. **Nothing under `/api/` is cached.** Reveal a burn-after-reading note twice through the edge. The second answer must be `404 note_not_found`.

The README has the [checks for every deployment](../../README.md#check-the-result).

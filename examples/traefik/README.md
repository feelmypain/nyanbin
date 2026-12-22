# Nyanbin behind Traefik

This example expects a running Traefik with an external Docker network named `proxy`, a TLS entrypoint named `secure`, and a certificate resolver named `le`. Replace `nyanbin.example` with your host name.

```yaml
networks:
  proxy:
    external: true

services:
  valkey:
    image: valkey/valkey:8.1-alpine
    command: ["valkey-server", "--save", "", "--appendonly", "no", "--maxmemory", "256mb", "--maxmemory-policy", "noeviction"]
    tmpfs:
      - /data:size=1m,mode=0700
    read_only: true
    security_opt: [no-new-privileges:true]
    healthcheck:
      test: ["CMD", "valkey-cli", "ping"]
      interval: 5s
      timeout: 3s
      retries: 10
    restart: unless-stopped

  app:
    image: ${NYANBIN_IMAGE:-nyanbin:latest}
    environment:
      NYANBIN_REDIS_URL: redis://valkey:6379/
      # Required: generate once with `openssl rand -hex 32` and keep it.
      NYANBIN_BUCKET_SECRET: ${NYANBIN_BUCKET_SECRET:?set NYANBIN_BUCKET_SECRET to at least 32 random characters}
      # Required: the address Traefik has in the network `proxy`, as a /32, and
      # nothing else. Never a whole network: every address listed here is
      # believed when it names the visitor in X-Forwarded-For. Without it all
      # visitors share Traefik's address and one rate-limit bucket.
      # Read it with
      # `docker inspect --format '{{ .NetworkSettings.Networks.proxy.IPAddress }}' <traefik-container>`
      # and check it again whenever the Traefik container is recreated.
      NYANBIN_TRUSTED_PROXY_CIDRS: ${NYANBIN_TRUSTED_PROXY_CIDRS:?set NYANBIN_TRUSTED_PROXY_CIDRS to the address of Traefik only, for example 172.19.0.2/32}
    depends_on:
      valkey:
        condition: service_healthy
    networks: [default, proxy]
    read_only: true
    tmpfs: [/tmp]
    cap_drop: [ALL]
    security_opt: [no-new-privileges:true]
    restart: unless-stopped
    labels:
      - traefik.enable=true
      - traefik.docker.network=proxy
      - traefik.http.routers.nyanbin.rule=Host(`nyanbin.example`)
      - traefik.http.routers.nyanbin.entrypoints=secure
      - traefik.http.routers.nyanbin.tls=true
      - traefik.http.routers.nyanbin.tls.certresolver=le
      - traefik.http.services.nyanbin.loadbalancer.server.port=8000
```

Put the two required values into a `.env` file next to the Compose file:

```sh
NYANBIN_BUCKET_SECRET=<output of openssl rand -hex 32>
NYANBIN_TRUSTED_PROXY_CIDRS=<address of Traefik>/32
```

Then run `docker compose up -d` and check that `https://nyanbin.example/api/ready` answers with HTTP 200. Traefik forwards nothing until the container's first health check has passed, which can take half a minute.

Two settings belong to Traefik itself:

- The app closes a connection that is idle for 30 seconds, and Traefik keeps idle ones for 90. Set `serversTransport.forwardingTimeouts.idleConnTimeout` to `25s` in Traefik's static configuration, so that no request meets a connection that is just closing.
- If a CDN or another proxy stands in front of Traefik, list its addresses in the entrypoint's `forwardedHeaders.trustedIPs` and in `NYANBIN_TRUSTED_PROXY_CIDRS` too. Otherwise that proxy counts as the visitor.

The [README](../../README.md#configuration) explains every other setting.

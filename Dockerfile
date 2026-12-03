# syntax=docker/dockerfile:1

# This stage emits only JavaScript and static files, so a multi-arch build
# runs it once, natively, instead of once per platform under emulation.
FROM --platform=$BUILDPLATFORM node:24-alpine AS web
ENV PNPM_HOME=/pnpm
ENV PATH=$PNPM_HOME:$PATH
RUN corepack enable
WORKDIR /build
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
COPY packages/cli/package.json packages/cli/package.json
COPY packages/frontend/package.json packages/frontend/package.json
COPY packages/backend/package.json packages/backend/package.json
RUN pnpm install --frozen-lockfile --ignore-scripts
COPY packages/cli packages/cli
COPY packages/frontend packages/frontend
COPY packages/backend/openapi.json packages/backend/openapi.json
RUN pnpm --filter ./packages/frontend exec svelte-kit sync \
    && pnpm --filter ./packages/cli build \
    && pnpm --filter ./packages/frontend build

FROM rust:1.95-alpine AS backend
ARG TARGETARCH
RUN apk add --no-cache alpine-sdk libc-dev openssl-dev
WORKDIR /build
COPY packages/backend ./
# The crate registry and build output persist between builds in cache
# mounts. A mount is not part of the image layer, so the binaries are
# copied out of it in the same step.
RUN --mount=type=cache,target=/usr/local/cargo/registry,sharing=locked \
    --mount=type=cache,id=nyanbin-target-$TARGETARCH,target=/build/target \
    RUSTFLAGS="-Ctarget-feature=-crt-static" cargo build --locked --release \
    && mkdir /out \
    && cp target/release/nyanbin target/release/nyanbin-admin /out/

FROM alpine:3.22 AS runtime
RUN apk add --no-cache ca-certificates curl libgcc \
    && addgroup -S -g 10001 nyanbin \
    && adduser -S -D -H -u 10001 -G nyanbin nyanbin
WORKDIR /app
# Root owns everything the image ships and the service runs as 10001, so a
# compromised process cannot rewrite its own binary or frontend.
COPY --from=backend /out/nyanbin /app/nyanbin
COPY --from=backend /out/nyanbin-admin /usr/local/bin/nyanbin-admin
COPY --from=web /build/packages/frontend/build /app/frontend
COPY LICENSE THIRD_PARTY_NOTICES DEPENDENCY_LICENSES.csv /app/
ENV NYANBIN_FRONTEND_PATH=/app/frontend \
    NYANBIN_LISTEN_ADDR=0.0.0.0:8000 \
    NYANBIN_REDIS_URL=redis://valkey:6379/
USER 10001:10001
EXPOSE 8000
HEALTHCHECK --interval=30s --timeout=3s --start-period=5s --retries=3 \
  CMD curl --fail --silent --show-error http://127.0.0.1:8000/api/live >/dev/null || exit 1
ENTRYPOINT ["/app/nyanbin"]

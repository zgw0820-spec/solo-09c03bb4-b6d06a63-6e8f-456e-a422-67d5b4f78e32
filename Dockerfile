# Single image for both the local HTTPS/HTTP2 origin and the pull proxy.
# TLS material (demo CA + server cert with both repo domains in SAN) is
# generated at build time into /app/certs so `docker compose up` is one command.
FROM node:22-bookworm-slim

WORKDIR /app

# openssl for scripts/gen-certs.sh; ca-certificates for good measure.
RUN apt-get update \
    && apt-get install -y --no-install-recommends openssl ca-certificates \
    && rm -rf /var/lib/apt/lists/*

# Zero npm dependencies (Node built-ins only), but keep package.json for metadata.
COPY package.json ./
COPY scripts ./scripts
COPY src ./src
COPY data ./data

RUN chmod +x scripts/gen-certs.sh scripts/demo.sh scripts/run-local-selftest.sh 2>/dev/null || true \
    && CERT_DIR=/app/certs bash scripts/gen-certs.sh

ENV CERT_DIR=/app/certs \
    NODE_ENV=production

EXPOSE 8080 8443

# Default: proxy API. docker-compose overrides command for the origin service
# and the one-shot tester service.
CMD ["node", "src/proxy.js"]

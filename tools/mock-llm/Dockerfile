# mock-llm — deterministic OpenAI-compatible server for E2E and load tests.
#
#   docker build -t layerflow/mock-llm tools/mock-llm
#   docker run --rm -p 4010:4010 layerflow/mock-llm
#
# Build context is this folder only: the server has no npm dependencies.
FROM node:22.23.5-alpine3.24

# openssl makes the self-signed test certificate for the optional HTTPS port
# (MOCK_TLS_PORT). Nothing else is installed.
RUN apk add --no-cache openssl \
 && mkdir -p /certs \
 && chown node:node /certs

WORKDIR /app
COPY --chown=node:node server.mjs selftest.mjs ./

USER node
ENV PORT=4010 \
    MOCK_CERT_DIR=/certs
EXPOSE 4010 4443

HEALTHCHECK --interval=10s --timeout=3s --start-period=5s --retries=3 \
  CMD wget -qO- "http://127.0.0.1:${PORT}/health" >/dev/null || exit 1

CMD ["node", "server.mjs"]

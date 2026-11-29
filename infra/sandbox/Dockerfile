FROM node:24.22.3-bookworm-slim@sha256:873f586f3794f52281bd039bf02c048a0be08fde619338f9941bad1eb6b34530 AS runner
WORKDIR /opt/continuum
COPY packages/artifacts/src/snapshot.ts ./packages/artifacts/src/snapshot.ts
COPY infra/sandbox/runner.ts ./infra/sandbox/runner.ts
USER 10001:10001
ENTRYPOINT ["node", "/opt/continuum/infra/sandbox/runner.ts"]

FROM runner AS fault-fixture
COPY infra/sandbox/mid-write.mjs ./infra/sandbox/mid-write.mjs

FROM runner AS production

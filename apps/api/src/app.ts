import { livenessSchema, readinessSchema } from "@continuum/contracts";
import type { AgentConfig } from "@continuum/contracts";
import type { EffectClient } from "@continuum/effects";
import { createDatabase, isDatabaseReady } from "@continuum/db";
import Fastify from "fastify";
import type { FastifyServerOptions } from "fastify";
import { artifactStore } from "@continuum/artifacts";
import { constants } from "node:fs";
import { access, mkdir } from "node:fs/promises";
import { requireLocalToken, runRoutes } from "./runs.ts";

export function buildApp(
  databaseUrl: string,
  logger: FastifyServerOptions["logger"] = false,
  token?: string,
  workspace?: { imageDigest?: string; root?: string },
  remote?: Extract<AgentConfig, { provider: "openai-compatible" }>,
  effects?: EffectClient,
) {
  const app = Fastify({ logger, bodyLimit: 32 * 1024 });
  const { db, pool } = createDatabase(databaseUrl, 2000);
  const artifactDirectory = artifactStore(workspace?.root).directory;

  pool.on("error", () => app.log.warn("Idle PostgreSQL connection failed"));
  app.addHook("onClose", async () => pool.end());

  app.get("/health/live", async () => livenessSchema.parse({ status: "live" }));

  app.get("/health/ready", async (request, reply) => {
    reply.header("Cache-Control", "no-store");

    try {
      if (await isDatabaseReady(db)) {
        if (workspace?.imageDigest) {
          await mkdir(artifactDirectory, { recursive: true, mode: 0o700 });
          await access(artifactDirectory, constants.R_OK | constants.W_OK);
        }
        return readinessSchema.parse({ status: "ready" });
      }
    } catch {
      request.log.warn("Storage readiness check failed");
    }

    return reply
      .code(503)
      .send(readinessSchema.parse({ status: "unavailable" }));
  });

  app.get(
    "/metrics",
    { onRequest: requireLocalToken(token) },
    async (request, reply) => {
      try {
        const { rows } = await pool.query(`
        SELECT
          (SELECT count(*) FROM continuum.attempts) AS "attemptsClaimed",
          (SELECT count(*) FROM continuum.attempts WHERE status = 'EXPIRED') AS "attemptsExpired",
          (SELECT count(*) FROM continuum.events WHERE kind = 'recovery.scheduled') AS "recoveriesScheduled",
          (SELECT count(*) FROM continuum.events WHERE kind = 'effect.unknown') AS "effectUnknownEvents",
          (SELECT count(*) FROM continuum.jobs WHERE status = 'PENDING') AS "queuedJobs",
          (SELECT count(*) FROM continuum.jobs WHERE status = 'LEASED' AND lease_expires_at > statement_timestamp()) AS "activeLeases",
          (SELECT count(*) FROM continuum.checkpoints) AS "checkpointsCommitted",
          (SELECT coalesce(sum(size_bytes), 0) FROM continuum.artifacts) AS "referencedSnapshotBytes",
          (SELECT coalesce(json_object_agg(status, total), '{}'::json)
           FROM (SELECT status, count(*) AS total FROM continuum.runs GROUP BY status) counts) AS "runsByStatus"
      `);
        return rows[0];
      } catch {
        request.log.warn("Diagnostics query failed");
        return reply.code(503).send({
          code: "DIAGNOSTICS_UNAVAILABLE",
          message: "Diagnostics are unavailable.",
          requestId: request.id,
        });
      }
    },
  );

  app.register(runRoutes, {
    prefix: "/v1",
    db,
    token,
    workspace,
    remote,
    effects,
  });
  return app;
}

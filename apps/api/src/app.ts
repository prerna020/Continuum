import { livenessSchema, readinessSchema } from "@continuum/contracts";
import type { AgentConfig } from "@continuum/contracts";
import type { EffectClient } from "@continuum/effects";
import { createDatabase, isDatabaseReady } from "@continuum/db";
import Fastify from "fastify";
import type { FastifyServerOptions } from "fastify";
import { runRoutes } from "./runs.ts";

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

  pool.on("error", () => app.log.warn("Idle PostgreSQL connection failed"));
  app.addHook("onClose", async () => pool.end());

  app.get("/health/live", async () => livenessSchema.parse({ status: "live" }));

  app.get("/health/ready", async (request, reply) => {
    reply.header("Cache-Control", "no-store");

    try {
      if (await isDatabaseReady(db)) {
        return readinessSchema.parse({ status: "ready" });
      }
    } catch {
      request.log.warn("PostgreSQL readiness check failed");
    }

    return reply
      .code(503)
      .send(readinessSchema.parse({ status: "unavailable" }));
  });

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

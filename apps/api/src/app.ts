import { livenessSchema, readinessSchema } from "@continuum/contracts";
import { createDatabase, isDatabaseReady } from "@continuum/db";
import Fastify from "fastify";
import type { FastifyServerOptions } from "fastify";

export function buildApp(
  databaseUrl: string,
  logger: FastifyServerOptions["logger"] = false,
) {
  const app = Fastify({ logger });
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

  return app;
}

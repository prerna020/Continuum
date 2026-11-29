import { effectRequestSchema } from "@continuum/contracts";
import { createDatabase } from "@continuum/db";
import { mockEffect } from "@continuum/db/mock-effects";
import Fastify from "fastify";
import { createHash, timingSafeEqual } from "node:crypto";

const digest = (value: string) => createHash("sha256").update(value).digest();

export function buildMockEffects(databaseUrl: string, token: string) {
  const app = Fastify({ bodyLimit: 2048 });
  const { db, pool } = createDatabase(databaseUrl, 2000);
  const expected = digest(`Bearer ${token}`);
  pool.on("error", () => {});
  app.addHook("onClose", () => pool.end());
  app.addHook("onRequest", async (request, reply) => {
    if (
      !timingSafeEqual(expected, digest(request.headers.authorization ?? ""))
    ) {
      return reply.code(401).send({ error: "UNAUTHENTICATED" });
    }
  });
  for (const action of ["dispatch", "reconcile"] as const) {
    app.post(`/${action}`, async (request, reply) => {
      const input = effectRequestSchema.safeParse(request.body);
      if (!input.success)
        return reply.code(400).send({ error: "INVALID_REQUEST" });
      try {
        const response = await mockEffect(db, input.data, action);
        if (response.drop) {
          reply.hijack();
          reply.raw.destroy();
          return;
        }
        return { receipt: response.receipt };
      } catch {
        return reply.code(409).send({ error: "MOCK_EFFECT_CONFLICT" });
      }
    });
  }
  return app;
}

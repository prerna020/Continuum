import {
  createRunSchema,
  idempotencyKeySchema,
  isEffectFixture,
  listEventsSchema,
  listRunsSchema,
  localOwnerId,
  runIdSchema,
  resolveEffectSchema,
} from "@continuum/contracts";
import { artifactStore, calculatorFixture } from "@continuum/artifacts";
import type { AgentConfig } from "@continuum/contracts";
import type { createDatabase } from "@continuum/db";
import { reconcileEffect } from "@continuum/db/effects";
import type { EffectClient } from "@continuum/effects";
import {
  controlRun,
  createRun,
  getRun,
  listCheckpoints,
  listEvents,
  listRuns,
  RunError,
} from "@continuum/db/runs";
import type { FastifyPluginAsync } from "fastify";
import { createHash, timingSafeEqual } from "node:crypto";
import { z } from "zod";

function fingerprint(value: string) {
  return createHash("sha256").update(value).digest();
}

export const runRoutes: FastifyPluginAsync<{
  db: ReturnType<typeof createDatabase>["db"];
  token?: string;
  workspace?: { imageDigest: string; root?: string };
  remote?: Extract<AgentConfig, { provider: "openai-compatible" }>;
  effects?: EffectClient;
}> = async (app, { db, token, workspace, remote, effects }) => {
  const expected = token === undefined ? undefined : fingerprint(token);

  app.addHook("onRequest", async (request, reply) => {
    reply.header("Cache-Control", "no-store");
    const supplied = /^Bearer ([!-~]+)$/i.exec(
      request.headers.authorization ?? "",
    )?.[1];
    if (
      !expected ||
      !supplied ||
      !timingSafeEqual(expected, fingerprint(supplied))
    ) {
      reply.header("WWW-Authenticate", "Bearer");
      throw new RunError(
        401,
        "UNAUTHENTICATED",
        "A valid API token is required.",
      );
    }
  });

  app.setErrorHandler((error, request, reply) => {
    const requestId = request.id;
    const status =
      typeof error === "object" && error && "statusCode" in error
        ? error.statusCode
        : undefined;
    if (error instanceof RunError) {
      return reply
        .code(error.status)
        .send({ code: error.code, message: error.message, requestId });
    }
    if (error instanceof z.ZodError || status === 400) {
      return reply
        .code(400)
        .send({ code: "VALIDATION", message: "Invalid request.", requestId });
    }
    if (status === 413 || status === 415) {
      return reply.code(status).send({
        code: "VALIDATION",
        message: "Unsupported request body.",
        requestId,
      });
    }
    request.log.error("Run request failed");
    return reply
      .code(500)
      .send({ code: "INTERNAL", message: "Run request failed.", requestId });
  });

  app.post("/runs", async (request, reply) => {
    const key = idempotencyKeySchema.parse(request.headers["idempotency-key"]);
    const input = createRunSchema.parse(request.body);
    if (isEffectFixture(input.fixtureId) && !effects)
      throw new RunError(
        503,
        "EFFECT_UNAVAILABLE",
        "Enable the local mock effect service.",
      );
    const run = await createRun(
      db,
      localOwnerId,
      key,
      input,
      workspace &&
        (async () => {
          let agent: AgentConfig = { version: 1, provider: "scripted" };
          if (input.provider === "openai-compatible") {
            if (!remote)
              throw new RunError(
                503,
                "MODEL_CONFIG",
                "Enable the OpenAI-compatible provider on the server.",
              );
            if (input.model && input.model !== remote.model)
              throw new RunError(
                400,
                "VALIDATION",
                "Model is not configured for this server.",
              );
            agent = remote;
          }
          const artifact = await artifactStore(workspace.root).stage(
            await calculatorFixture(),
          );
          return { ...artifact, imageDigest: workspace.imageDigest, agent };
        }),
    );
    return reply.code(202).send(run);
  });
  app.get("/runs", (request) =>
    listRuns(db, localOwnerId, listRunsSchema.parse(request.query)),
  );
  app.get("/runs/:id", (request) =>
    getRun(db, localOwnerId, runIdSchema.parse(request.params).id),
  );
  app.get("/runs/:id/events", (request) => {
    const { id } = runIdSchema.parse(request.params);
    const { after, limit } = listEventsSchema.parse(request.query);
    return listEvents(db, localOwnerId, id, after, limit);
  });
  app.get("/runs/:id/checkpoints", (request) =>
    listCheckpoints(db, localOwnerId, runIdSchema.parse(request.params).id),
  );
  app.post("/runs/:id/effects/:effectId/resolve", (request) => {
    const { id, effectId } = z
      .strictObject({ id: z.uuid(), effectId: z.uuid() })
      .parse(request.params);
    const input = resolveEffectSchema.parse(request.body);
    if (!effects)
      throw new RunError(
        503,
        "EFFECT_UNAVAILABLE",
        "Enable the local mock effect service.",
      );
    return reconcileEffect(
      db,
      localOwnerId,
      id,
      effectId,
      input,
      effects.reconcile,
    );
  });

  for (const action of ["pause", "resume", "cancel"] as const) {
    app.post(`/runs/:id/${action}`, (request) => {
      z.undefined().parse(request.body);
      return controlRun(
        db,
        localOwnerId,
        runIdSchema.parse(request.params).id,
        action,
      );
    });
  }
};

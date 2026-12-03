import {
  createRunSchema,
  idempotencyKeySchema,
  forkSchema,
  isEffectFixture,
  listEventsSchema,
  listRunsSchema,
  localOwnerId,
  runIdSchema,
  resolveEffectSchema,
} from "@continuum/contracts";
import {
  ArtifactError,
  artifactStore,
  calculatorFixture,
  checkPath,
  diffSnapshots,
  entryMetadata,
  inspectFile,
} from "@continuum/artifacts";
import type { AgentConfig } from "@continuum/contracts";
import type { createDatabase } from "@continuum/db";
import { reconcileEffect } from "@continuum/db/effects";
import {
  compareCheckpoints,
  compareInputs,
  forkRun,
  ownedCheckpoint,
  replayRun,
} from "@continuum/db/branches";
import type { WorkspaceCheckpoint } from "@continuum/db/checkpoints";
import type { EffectClient } from "@continuum/effects";
import {
  controlRun,
  createRun,
  getRun,
  listCheckpoints,
  listEvents,
  listRuns,
  ownedRun,
  readEvents,
  RunError,
} from "@continuum/db/runs";
import type { FastifyPluginAsync, FastifyReply, FastifyRequest } from "fastify";
import { createHash, timingSafeEqual } from "node:crypto";
import { z } from "zod";
import { Readable } from "node:stream";
import { setTimeout as delay } from "node:timers/promises";

function fingerprint(value: string) {
  return createHash("sha256").update(value).digest();
}

export function requireLocalToken(token?: string) {
  const expected = token === undefined ? undefined : fingerprint(token);
  return async (request: FastifyRequest, reply: FastifyReply) => {
    reply.header("Cache-Control", "no-store");
    reply.header("X-Content-Type-Options", "nosniff");
    const supplied = /^Bearer ([!-~]+)$/i.exec(
      request.headers.authorization ?? "",
    )?.[1];
    if (
      !expected ||
      !supplied ||
      !timingSafeEqual(expected, fingerprint(supplied))
    ) {
      return reply.header("WWW-Authenticate", "Bearer").code(401).send({
        code: "UNAUTHENTICATED",
        message: "A valid API token is required.",
        requestId: request.id,
      });
    }
  };
}

function checkpointSummary(checkpoint: WorkspaceCheckpoint) {
  return {
    checkpointId: checkpoint.checkpointId,
    runId: checkpoint.runId,
    stepIndex: checkpoint.stepIndex,
    digest: checkpoint.digest,
    imageDigest: checkpoint.imageDigest,
  };
}

export const runRoutes: FastifyPluginAsync<{
  db: ReturnType<typeof createDatabase>["db"];
  token?: string;
  workspace?: { imageDigest?: string; root?: string };
  remote?: Extract<AgentConfig, { provider: "openai-compatible" }>;
  effects?: EffectClient;
}> = async (app, { db, token, workspace, remote, effects }) => {
  const store = artifactStore(workspace?.root);
  const streams = new Set<() => void>();
  let closing = false;
  app.addHook("preClose", async () => {
    closing = true;
    for (const disconnect of streams) disconnect();
  });

  app.addHook("onRequest", requireLocalToken(token));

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
    if (error instanceof ArtifactError) {
      return reply.code(409).send({
        code: "ARTIFACT_CORRUPT",
        message: "A referenced workspace artifact is missing or corrupt.",
        requestId,
      });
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
    const imageDigest = workspace?.imageDigest;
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
      imageDigest
        ? async () => {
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
            const artifact = await store.stage(await calculatorFixture());
            return { ...artifact, imageDigest, agent };
          }
        : undefined,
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
  app.get("/runs/:id/stream", async (request, reply) => {
    const { id } = runIdSchema.parse(request.params);
    const { after, limit } = listEventsSchema.parse(request.query);
    const header = request.headers["last-event-id"];
    const last =
      header === undefined
        ? 0
        : listEventsSchema.parse({
            after: z.string().regex(/^\d+$/).parse(header),
          }).after;
    await ownedRun(db, localOwnerId, id);
    if (closing)
      throw new RunError(503, "API_UNAVAILABLE", "The API is shutting down.");

    const controller = new AbortController();
    const { signal } = controller;
    let cursor = Math.max(after, last);
    let heartbeatAt = performance.now() + 10000;
    async function* events() {
      try {
        yield ": connected\nretry: 1000\n\n";
        while (!signal.aborted) {
          const page = await readEvents(db, id, cursor, limit);
          for (const event of page.items) {
            if (signal.aborted) return;
            cursor = event.seq;
            yield `id: ${event.seq}\ndata: ${JSON.stringify(event)}\n\n`;
          }
          if (page.items.length) heartbeatAt = performance.now() + 10000;
          if (performance.now() >= heartbeatAt) {
            heartbeatAt = performance.now() + 10000;
            yield ": heartbeat\n\n";
          }
          if (page.items.length < limit)
            await delay(350, undefined, { signal });
        }
      } catch (error) {
        if (!signal.aborted) throw error;
      }
    }
    const body = Readable.from(events(), { objectMode: false });
    const disconnect = () => {
      controller.abort();
      body.destroy();
    };
    streams.add(disconnect);
    reply.raw.once("close", disconnect);
    body.once("close", () => {
      controller.abort();
      streams.delete(disconnect);
      reply.raw.off("close", disconnect);
    });
    return reply
      .header("Content-Type", "text/event-stream; charset=utf-8")
      .header("Cache-Control", "no-cache, no-transform")
      .header("X-Accel-Buffering", "no")
      .send(body);
  });
  app.get("/runs/:id/checkpoints", (request) =>
    listCheckpoints(db, localOwnerId, runIdSchema.parse(request.params).id),
  );
  app.post("/runs/:id/fork", async (request, reply) => {
    const { id } = runIdSchema.parse(request.params);
    const key = idempotencyKeySchema.parse(request.headers["idempotency-key"]);
    const child = await forkRun(
      db,
      localOwnerId,
      id,
      key,
      forkSchema.parse(request.body),
      store.load,
    );
    return reply.code(202).send(child);
  });
  app.get("/runs/:id/replay", (request) => {
    const { id } = runIdSchema.parse(request.params);
    const query = listEventsSchema
      .extend({ checkpointId: z.uuid().optional() })
      .parse(request.query);
    return replayRun(db, localOwnerId, id, query);
  });
  app.get("/checkpoints/:id/files", async (request) => {
    const { id } = runIdSchema.parse(request.params);
    const checkpoint = await ownedCheckpoint(db, localOwnerId, id);
    const snapshot = await store.load(checkpoint);
    return {
      checkpoint: checkpointSummary(checkpoint),
      items: snapshot.entries.map(entryMetadata),
    };
  });
  app.get("/checkpoints/:id/file", async (request) => {
    const { id } = runIdSchema.parse(request.params);
    const { path } = z.strictObject({ path: z.string() }).parse(request.query);
    try {
      checkPath(path);
    } catch {
      throw new RunError(400, "VALIDATION", "Invalid workspace path.");
    }
    const checkpoint = await ownedCheckpoint(db, localOwnerId, id);
    const snapshot = await store.load(checkpoint);
    const entry = snapshot.entries.find((item) => item.path === path);
    if (!entry) throw new RunError(404, "NOT_FOUND", "File not found.");
    return inspectFile(entry);
  });
  app.get("/checkpoints/:id/compare", async (request) => {
    const { id } = runIdSchema.parse(request.params);
    const { otherCheckpointId } = z
      .strictObject({ otherCheckpointId: z.uuid() })
      .parse(request.query);
    const { base, left, right } = await compareCheckpoints(
      db,
      localOwnerId,
      id,
      otherCheckpointId,
    );
    const before = await store.load(left);
    const after =
      left.digest === right.digest ? before : await store.load(right);
    return {
      base: checkpointSummary(base),
      left: checkpointSummary(left),
      right: checkpointSummary(right),
      changes: diffSnapshots(before, after),
    };
  });
  app.get("/runs/:id/compare", async (request) => {
    const { id } = runIdSchema.parse(request.params);
    const { otherRunId } = z
      .strictObject({ otherRunId: z.uuid() })
      .parse(request.query);
    const { base, left, right } = await compareInputs(
      db,
      localOwnerId,
      id,
      otherRunId,
    );
    const baseSnapshot = await store.load(base);
    const leftSnapshot =
      left.checkpoint.digest === base.digest
        ? baseSnapshot
        : await store.load(left.checkpoint);
    const rightSnapshot =
      right.checkpoint.digest === base.digest
        ? baseSnapshot
        : right.checkpoint.digest === left.checkpoint.digest
          ? leftSnapshot
          : await store.load(right.checkpoint);
    return {
      base: checkpointSummary(base),
      left: {
        ...left,
        checkpoint: checkpointSummary(left.checkpoint),
        changesFromBase: diffSnapshots(baseSnapshot, leftSnapshot),
      },
      right: {
        ...right,
        checkpoint: checkpointSummary(right.checkpoint),
        changesFromBase: diffSnapshots(baseSnapshot, rightSnapshot),
      },
      changes: diffSnapshots(leftSnapshot, rightSnapshot),
    };
  });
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

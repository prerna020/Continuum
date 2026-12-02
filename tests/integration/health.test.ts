import { livenessSchema, readinessSchema } from "@continuum/contracts";
import { once } from "node:events";
import { createServer } from "node:net";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";
import { buildApp } from "../../apps/api/src/app.ts";
import { loadApiConfig } from "../../apps/api/src/config.ts";

it("reports unavailable when workspace storage is unusable", async ({
  onTestFinished,
}) => {
  const { databaseUrl } = loadApiConfig(process.env);
  const app = buildApp(databaseUrl, false, undefined, {
    imageDigest: "sha256:" + "0".repeat(64),
    root: fileURLToPath(import.meta.url),
  });
  onTestFinished(() => app.close());
  expect((await app.inject("/health/live")).statusCode).toBe(200);
  expect((await app.inject("/health/ready")).statusCode).toBe(503);
});

it("serves live and ready over HTTP with a migrated PostgreSQL database", async ({
  onTestFinished,
}) => {
  const { databaseUrl } = loadApiConfig(process.env);
  const app = buildApp(databaseUrl);
  onTestFinished(() => app.close());

  const baseUrl = await app.listen({ host: "127.0.0.1", port: 0 });
  const live = await fetch(`${baseUrl}/health/live`);
  const ready = await fetch(`${baseUrl}/health/ready`);

  expect(live.status).toBe(200);
  expect(livenessSchema.parse(await live.json())).toEqual({ status: "live" });
  expect(ready.status).toBe(200);
  expect(readinessSchema.parse(await ready.json())).toEqual({
    status: "ready",
  });
});

it("stays live and returns 503 when a database connection fails", async ({
  onTestFinished,
}) => {
  // Reserve a loopback address that closes every connection without speaking PostgreSQL.
  const endpoint = createServer((socket) => socket.destroy());
  await once(endpoint.listen(0, "127.0.0.1"), "listening");
  onTestFinished(() => {
    endpoint.close();
  });
  const address = endpoint.address();
  if (!address || typeof address === "string") {
    throw new Error("Could not find the local endpoint address");
  }

  const app = buildApp(`postgresql://127.0.0.1:${address.port}/continuum`);
  onTestFinished(() => app.close());
  const baseUrl = await app.listen({ host: "127.0.0.1", port: 0 });

  const ready = await fetch(`${baseUrl}/health/ready`);
  expect(ready.status).toBe(503);
  expect(readinessSchema.parse(await ready.json())).toEqual({
    status: "unavailable",
  });

  const live = await fetch(`${baseUrl}/health/live`);
  expect(live.status).toBe(200);
  expect(livenessSchema.parse(await live.json())).toEqual({ status: "live" });
});

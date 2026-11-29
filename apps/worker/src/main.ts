import { createDatabase, getDatabaseUrl } from "@continuum/db";
import { getSandboxImage } from "@continuum/contracts";
import { getRemoteSettings } from "@continuum/providers";
import { effectClient, getEffectSettings } from "@continuum/effects";
import { randomUUID } from "node:crypto";
import { runWorker } from "./worker.ts";
import { workspaceExecutor } from "./workspace.ts";

function milliseconds(name: string, fallback: number) {
  const value = Number(process.env[name] ?? fallback);
  if (!Number.isInteger(value) || value < 25 || value > 300000) {
    throw new Error(
      `${name} must be an integer between 25 and 300000 milliseconds.`,
    );
  }
  return value;
}

const leaseMs = milliseconds("LEASE_MS", 30000);
const heartbeatMs = milliseconds("HEARTBEAT_MS", 5000);
const sweepMs = milliseconds("SWEEP_MS", 5000);
if (heartbeatMs > leaseMs / 2)
  throw new Error("HEARTBEAT_MS must be at most half of LEASE_MS.");

const databaseUrl = getDatabaseUrl(process.env.DATABASE_URL);
const image = getSandboxImage(process.env.SANDBOX_IMAGE);
const effects = getEffectSettings(process.env);
const { db, pool } = createDatabase(databaseUrl, 2000);
const shutdown = new AbortController();
const id = randomUUID();
const stop = () => shutdown.abort();
process.once("SIGINT", stop);
process.once("SIGTERM", stop);
pool.on("error", () =>
  console.error(
    JSON.stringify({ event: "worker.database_connection_lost", workerId: id }),
  ),
);

console.log(JSON.stringify({ event: "worker.started", workerId: id }));
try {
  await runWorker(db, {
    id,
    leaseMs,
    heartbeatMs,
    sweepMs,
    pollMs: 200,
    signal: shutdown.signal,
    effects: effects ? effectClient(effects) : undefined,
    workspace: image
      ? workspaceExecutor(db, databaseUrl, process.env.ARTIFACT_ROOT, {
          remote: getRemoteSettings(process.env),
        })
      : undefined,
  });
} finally {
  await pool.end();
}

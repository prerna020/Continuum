import {
  artifactStore,
  calculatorFixture,
  fileEntry,
  makeSnapshot,
} from "@continuum/artifacts";
import {
  createRunSchema,
  forkSchema,
  localOwnerId,
  localProjectId,
} from "@continuum/contracts";
import { createDatabase, getDatabaseUrl } from "@continuum/db";
import { replayRun, forkRun } from "@continuum/db/branches";
import { mockEffect } from "@continuum/db/mock-effects";
import { createRun, getRun } from "@continuum/db/runs";
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import {
  appendFile,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  rm,
  rmdir,
  unlink,
  utimes,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { afterAll, beforeAll, beforeEach, expect, it, vi } from "vitest";
import { runWorker } from "../../apps/worker/src/worker.ts";
import {
  artifactCatalog,
  inspectArtifacts,
  pathInfo,
} from "../../scripts/artifact-maintenance.ts";
import { createBackup, restoreBackup } from "../../scripts/recovery.ts";

const exec = promisify(execFile);
const adminUrl = getDatabaseUrl(process.env.DATABASE_URL);
const admin = createDatabase(adminUrl);
const databaseName = () => "recovery_test_" + randomUUID().replaceAll("-", "");
const sourceName = databaseName();
function databaseUrl(name: string) {
  const address = new URL(adminUrl);
  address.pathname = "/" + name;
  return address.toString();
}

const source = createDatabase(databaseUrl(sourceName));
const created = new Set<string>();
const migration = fileURLToPath(
  new URL("../../packages/db/src/migrate.ts", import.meta.url),
);
const cli = fileURLToPath(
  new URL("../../scripts/recovery.ts", import.meta.url),
);
const imageDigest = "sha256:" + "a".repeat(64);
let scratch: string;

beforeAll(async () => {
  scratch = await mkdtemp(join(tmpdir(), "continuum-recovery-"));
  await admin.pool.query(`CREATE DATABASE "${sourceName}"`);
  created.add(sourceName);
  await exec(process.execPath, [migration], {
    env: { ...process.env, DATABASE_URL: databaseUrl(sourceName) },
  });
}, 15000);

beforeEach(async () => {
  await source.pool.query(
    "TRUNCATE continuum.projects, continuum.artifacts, continuum_mock.effects CASCADE",
  );
});

afterAll(async () => {
  await source.pool.end();
  try {
    for (const db of created)
      await admin.pool.query(`DROP DATABASE IF EXISTS "${db}" WITH (FORCE)`);
  } finally {
    await admin.pool.end();
    if (scratch) await rm(scratch, { recursive: true, force: true });
  }
});

const input = {
  projectId: localProjectId,
  task: "Recovery drill",
  provider: "scripted",
} as const;

const recoveryCommand = async (args: string[], url: string, root?: string) => {
  const { stdout } = await exec(process.execPath, [cli, ...args], {
    env: {
      ...process.env,
      DATABASE_URL: url,
      ARTIFACT_ROOT: root,
      MOCK_EFFECT_DATABASE_URL: "",
    },
  });
  return JSON.parse(stdout) as unknown;
};

async function workspace(root: string, fork = true) {
  const store = artifactStore(root);
  const artifact = await store.stage(await calculatorFixture());
  const parent = await createRun(
    source.db,
    localOwnerId,
    randomUUID(),
    createRunSchema.parse({ ...input, fixtureId: "broken-calculator" }),
    async () => ({ ...artifact, imageDigest }),
  );
  const child = fork
    ? await forkRun(
        source.db,
        localOwnerId,
        parent.runId,
        randomUUID(),
        forkSchema.parse({ checkpointId: parent.checkpointId }),
        store.load,
      )
    : null;
  return { store, artifact, parent, child };
}

it("verifies shared references and reports aged orphans without changing PostgreSQL or files", async () => {
  const root = join(scratch, "inventory");
  const { store, artifact } = await workspace(root);
  const aged = await store.stage(
    makeSnapshot([fileEntry("aged", Buffer.from("old"))]),
  );
  const recent = await store.stage(
    makeSnapshot([fileEntry("recent", Buffer.from("new"))]),
  );
  const yesterday = new Date(Date.now() - 48 * 3600000);
  await utimes(join(root, aged.digest), yesterday, yesterday);
  await writeFile(join(root, ".stage.tmp"), "pending");
  await mkdir(join(root, "b".repeat(64)));
  const before = await artifactCatalog(source.pool);
  expect(before).toMatchObject([{ digest: artifact.digest, references: 2 }]);

  const report = await recoveryCommand(
    ["inspect"],
    databaseUrl(sourceName),
    root,
  );
  expect(report).toMatchObject({
    referenced: 1,
    verified: 1,
    verifiedBytes: artifact.sizeBytes,
    issues: [],
    recent: 1,
    ignored: 2,
    retentionCandidates: [aged],
    candidateBytes: aged.sizeBytes,
  });
  expect(await store.load(recent)).toBeDefined();
  expect(await store.load(aged)).toBeDefined();
  expect(await artifactCatalog(source.pool)).toEqual(before);

  const blob = join(root, artifact.digest);
  await writeFile(blob, Buffer.alloc(artifact.sizeBytes));
  expect((await inspectArtifacts(source.pool, root)).issues).toEqual([
    { digest: artifact.digest, reason: "corrupt" },
  ]);
  await unlink(blob);
  expect((await inspectArtifacts(source.pool, root)).issues).toEqual([
    { digest: artifact.digest, reason: "missing" },
  ]);
  await mkdir(blob);
  expect((await inspectArtifacts(source.pool, root)).issues).toEqual([
    { digest: artifact.digest, reason: "non-regular" },
  ]);
}, 10000);

it("verifies a real backup offline and rejects incomplete or altered bundles", async () => {
  const root = join(scratch, "verify-source");
  const { artifact } = await workspace(root, false);
  const bundle = join(scratch, "verify-bundle");
  const manifestPath = join(bundle, "manifest.json");
  const archive = join(bundle, "database.dump");
  const store = artifactStore(join(bundle, "artifacts"));
  const snapshotPath = join(store.directory, artifact.digest);
  const manifest = await createBackup(databaseUrl(sourceName), root, bundle);
  const verify = async () => {
    const { stdout } = await exec(
      process.execPath,
      ["--env-file-if-exists=.env", cli, "verify", bundle],
      {
        cwd: scratch,
        env: {
          ...process.env,
          DATABASE_URL: "",
          DOCKER_HOST: "tcp://127.0.0.1:1",
        },
      },
    );
    return JSON.parse(stdout) as unknown;
  };
  const verifyFailsWith = (message: string) =>
    expect(verify()).rejects.toMatchObject({
      stderr: expect.stringContaining(message),
    });
  const originalManifest = await readFile(manifestPath);
  const originalSnapshot = await readFile(snapshotPath);
  const originalArchive = await readFile(archive);
  expect(manifest.version).toBe(2);
  await expect(verify()).resolves.toEqual(manifest);
  expect(await readFile(manifestPath)).toEqual(originalManifest);
  expect(await readFile(snapshotPath)).toEqual(originalSnapshot);
  expect(await readFile(archive)).toEqual(originalArchive);

  const legacy = {
    version: 1,
    databaseSha256: manifest.databaseSha256,
    artifactCount: 1,
  };
  await writeFile(manifestPath, JSON.stringify(legacy));
  await expect(verify()).resolves.toEqual(legacy);
  await unlink(manifestPath);
  await verifyFailsWith("manifest is missing");
  await writeFile(manifestPath, "{");
  await verifyFailsWith("manifest is not valid JSON");
  await writeFile(manifestPath, originalManifest);

  await unlink(snapshotPath);
  await verifyFailsWith("artifact count");
  await mkdir(snapshotPath);
  await verifyFailsWith("non-regular backup snapshot");
  await rmdir(snapshotPath);
  const substitute = await store.stage(
    makeSnapshot([fileEntry("other", Buffer.from("valid but unrelated"))]),
  );
  await verifyFailsWith("inventory checksum");
  await unlink(join(store.directory, substitute.digest));
  await writeFile(snapshotPath, Buffer.alloc(artifact.sizeBytes));
  await verifyFailsWith("missing or corrupt");
  await expect(
    restoreBackup(
      "postgresql://127.0.0.1:1/unreachable",
      bundle,
      databaseName(),
      join(scratch, "preflight"),
    ),
  ).rejects.toThrow("missing or corrupt");
  expect(await pathInfo(join(scratch, "preflight"))).toBeNull();
  await writeFile(snapshotPath, originalSnapshot);
  await appendFile(archive, "corrupt");
  await verifyFailsWith("archive checksum");
}, 20000);

it("restores a consistent database and verified snapshots, then continues a queued run", async () => {
  const root = join(scratch, "roundtrip");
  const { store, artifact, parent, child } = await workspace(root);
  if (!child) throw new Error("Expected a fork.");
  await store.stage(
    makeSnapshot([fileEntry("orphan", Buffer.from("not referenced"))]),
  );
  const text = await createRun(
    source.db,
    localOwnerId,
    randomUUID(),
    createRunSchema.parse({ ...input, fixtureId: "text-analysis" }),
  );
  const replay = await replayRun(source.db, localOwnerId, child.runId, {
    after: 0,
    limit: 100,
  });
  const effect = {
    key: "1".repeat(64),
    requestHash: "2".repeat(64),
    policy: "idempotent",
    generation: 1,
    fault: "drop_after_apply",
  } as const;
  const receipt = (await mockEffect(source.db, effect, "dispatch")).receipt;

  const bundle = join(scratch, "bundle");
  const holder = await source.pool.connect();
  await holder.query("BEGIN");
  await holder.query(
    "LOCK continuum.idempotency_requests IN ACCESS EXCLUSIVE MODE",
  );
  const backup = recoveryCommand(
    ["backup", bundle],
    databaseUrl(sourceName),
    root,
  );
  void backup.catch(() => {});
  try {
    await vi.waitFor(
      async () => {
        const state = await source.pool.query<{ waiting: boolean }>(
          "SELECT EXISTS (SELECT FROM pg_stat_activity WHERE datname = current_database() AND application_name = 'pg_dump' AND wait_event_type = 'Lock') AS waiting",
        );
        expect(state.rows[0]?.waiting).toBe(true);
      },
      { timeout: 12000, interval: 50 },
    );
    await source.pool.query(
      "UPDATE continuum.projects SET name = 'After backup snapshot' WHERE id = $1",
      [localProjectId],
    );
  } finally {
    await holder.query("ROLLBACK");
    holder.release();
    await backup;
  }
  expect(await backup).toMatchObject({ artifactCount: 1, version: 2 });
  expect(await readdir(join(bundle, "artifacts"))).toEqual([artifact.digest]);

  const restoredName = databaseName();
  const restoredRoot = join(scratch, "restored");
  created.add(restoredName);
  await expect(
    recoveryCommand(
      ["restore", bundle, restoredName, restoredRoot],
      databaseUrl(databaseName()),
    ),
  ).resolves.toEqual({ database: restoredName, artifactCount: 1 });
  const restored = createDatabase(databaseUrl(restoredName));
  try {
    const { rows } = await restored.pool.query<{ name: string }>(
      "SELECT name FROM continuum.projects",
    );
    expect(rows[0]?.name).not.toBe("After backup snapshot");
    expect(
      await replayRun(restored.db, localOwnerId, child.runId, {
        after: 0,
        limit: 100,
      }),
    ).toEqual(replay);
    expect(await getRun(restored.db, localOwnerId, child.runId)).toMatchObject({
      parentRunId: parent.runId,
    });
    expect(await artifactStore(restoredRoot).load(artifact)).toEqual(
      await store.load(artifact),
    );
    expect(
      (await mockEffect(restored.db, effect, "reconcile")).receipt,
    ).toEqual(receipt);
    expect((await getRun(restored.db, localOwnerId, text.runId)).status).toBe(
      "QUEUED",
    );

    const abort = new AbortController();
    const worker = runWorker(restored.db, {
      id: randomUUID(),
      signal: abort.signal,
      leaseMs: 1800,
      heartbeatMs: 150,
      sweepMs: 100,
      pollMs: 25,
    });
    try {
      await vi.waitFor(async () => {
        expect(
          await getRun(restored.db, localOwnerId, text.runId),
        ).toMatchObject({
          status: "SUCCEEDED",
          steps: [
            { logicalIndex: 0 },
            { logicalIndex: 1 },
            { logicalIndex: 2 },
          ],
        });
      });
    } finally {
      abort.abort();
      await worker;
    }

    await expect(
      createBackup(databaseUrl(sourceName), root, bundle),
    ).rejects.toMatchObject({ code: "EEXIST" });
    await expect(
      restoreBackup(adminUrl, bundle, restoredName, join(scratch, "unused")),
    ).rejects.toMatchObject({ code: "42P04" });
    await expect(
      restoreBackup(adminUrl, bundle, databaseName(), restoredRoot),
    ).rejects.toThrow("directory already exists");
    expect((await getRun(restored.db, localOwnerId, text.runId)).status).toBe(
      "SUCCEEDED",
    );

    const badBlobName = databaseName();
    created.add(badBlobName);
    await writeFile(
      join(bundle, "artifacts", artifact.digest),
      Buffer.alloc(artifact.sizeBytes),
    );
    await expect(
      restoreBackup(adminUrl, bundle, badBlobName, join(scratch, "bad-blob")),
    ).rejects.toThrow("missing or corrupt");
    const badDumpName = databaseName();
    created.add(badDumpName);
    await appendFile(join(bundle, "database.dump"), "corrupt");
    await expect(
      restoreBackup(adminUrl, bundle, badDumpName, join(scratch, "bad-dump")),
    ).rejects.toThrow("checksum");
    expect(
      (
        await admin.pool.query(
          "SELECT datname FROM pg_database WHERE datname = ANY($1)",
          [[badBlobName, badDumpName]],
        )
      ).rows,
    ).toEqual([]);
    expect(await pathInfo(join(scratch, "bad-dump"))).toBeNull();
  } finally {
    await restored.pool.end();
  }
}, 45000);

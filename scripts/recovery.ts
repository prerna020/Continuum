import { artifactStore, isDigest, type Artifact } from "@continuum/artifacts";
import { createDatabase, getDatabaseUrl, isDatabaseReady } from "@continuum/db";
import { execFile, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { createReadStream, createWriteStream } from "node:fs";
import { mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { pipeline } from "node:stream/promises";
import { promisify } from "node:util";
import {
  artifactCatalog,
  inspectArtifacts,
  pathInfo,
  verifiedSnapshot,
  type Query,
} from "./artifact-maintenance.ts";

const exec = promisify(execFile);
const compose = [
  "compose",
  "--env-file",
  ".env",
  "-f",
  "infra/compose.yaml",
  "exec",
  "-T",
  "postgres",
];
const identifier = /^[a-z_][a-z0-9_]{0,62}$/;
const dumpFile = "database.dump";
const manifestFile = "manifest.json";
type Manifest = { databaseSha256: string; artifactCount: number } & (
  { version: 1 } | { version: 2; artifactsSha256: string }
);

function localDatabase(url: string) {
  const address = new URL(getDatabaseUrl(url));
  if (!["127.0.0.1", "localhost"].includes(address.hostname) || address.search)
    throw new Error(
      "Recovery requires the local Compose PostgreSQL URL without query options.",
    );
  return address;
}

async function composeConnection(db: Query) {
  const { rows } = await db.query<{
    role: string;
    database: string;
    cluster: string;
  }>(
    "SELECT current_user AS role, current_database() AS database, system_identifier::text AS cluster FROM pg_control_system()",
  );
  const connection = rows[0];
  if (
    !connection ||
    !identifier.test(connection.database) ||
    !identifier.test(connection.role)
  )
    throw new Error(
      "Recovery requires lowercase PostgreSQL role and database identifiers.",
    );
  const { stdout } = await exec(
    "docker",
    [
      ...compose,
      "psql",
      "-X",
      "-At",
      "-U",
      connection.role,
      "-d",
      connection.database,
      "-c",
      "SELECT system_identifier FROM pg_control_system()",
    ],
    { timeout: 15000, windowsHide: true },
  ).catch(() => {
    throw new Error(
      "Could not verify the PostgreSQL server in the Compose container.",
    );
  });
  if (stdout.trim() !== connection.cluster)
    throw new Error(
      "The PostgreSQL URL and Compose container refer to different clusters.",
    );
  return connection;
}

async function transferArchive(
  args: string[],
  path: string,
  direction: "dump" | "restore",
) {
  const child = spawn("docker", [...compose, ...args], {
    windowsHide: true,
    stdio: ["pipe", "pipe", "ignore"],
  });
  const exited = new Promise<void>((ok, fail) => {
    child.once("error", () =>
      fail(new Error("Could not start the PostgreSQL " + direction + " tool.")),
    );
    child.once("close", (code) =>
      code === 0
        ? ok()
        : fail(new Error("PostgreSQL " + direction + " failed.")),
    );
  });
  try {
    if (direction === "dump") {
      child.stdin.end();
      await Promise.all([
        pipeline(
          child.stdout,
          createWriteStream(path, { flags: "wx", mode: 0o600 }),
        ),
        exited,
      ]);
    } else {
      child.stdout.resume();
      await Promise.all([
        pipeline(createReadStream(path), child.stdin),
        exited,
      ]);
    }
  } finally {
    if (child.exitCode === null && child.signalCode === null) child.kill();
    await exited.catch(() => {});
  }
}

async function fileDigest(path: string) {
  if (!(await pathInfo(path))?.isFile())
    throw new Error("Expected a regular archive file.");
  const digest = createHash("sha256");
  for await (const bytes of createReadStream(path))
    digest.update(bytes as Buffer);
  return digest.digest("hex");
}

function digestInventory(digests: string[]) {
  return createHash("sha256")
    .update(digests.toSorted().join("\n"))
    .digest("hex");
}

async function newDirectory(path: string) {
  await mkdir(dirname(resolve(path)), { recursive: true, mode: 0o700 });
  await mkdir(path, { mode: 0o700 });
}

async function copySnapshots(
  root: string | undefined,
  destination: string,
  artifacts: Artifact[],
) {
  const source = artifactStore(root);
  const target = artifactStore(destination);
  await newDirectory(target.directory);
  for (const artifact of artifacts) {
    await target.stage(await verifiedSnapshot(source, artifact));
  }
}

export async function createBackup(
  url: string,
  root: string | undefined,
  output: string,
) {
  localDatabase(url);
  const { pool } = createDatabase(url);
  try {
    const { role, database } = await composeConnection(pool);
    const client = await pool.connect();
    try {
      await client.query("BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY");
      const { rows } = await client.query<{ snapshot: string }>(
        "SELECT pg_export_snapshot() AS snapshot",
      );
      const snapshot = rows[0]!.snapshot;
      const artifacts = (await artifactCatalog(client)).filter(
        (row) => row.references > 0,
      );
      await newDirectory(output);
      const archive = join(output, dumpFile);
      await transferArchive(
        [
          "pg_dump",
          "-Fc",
          "-U",
          role,
          "-d",
          database,
          "--snapshot=" + snapshot,
          "--lock-wait-timeout=15s",
          "--schema=continuum",
          "--schema=continuum_mock",
          "--schema=drizzle",
        ],
        archive,
        "dump",
      );
      await client.query("COMMIT");
      await copySnapshots(root, join(output, "artifacts"), artifacts);
      const manifest: Manifest = {
        version: 2,
        databaseSha256: await fileDigest(archive),
        artifactCount: artifacts.length,
        artifactsSha256: digestInventory(artifacts.map(({ digest }) => digest)),
      };
      await writeFile(
        join(output, manifestFile),
        JSON.stringify(manifest) + "\n",
        { flag: "wx", mode: 0o600 },
      );
      return manifest;
    } finally {
      client.release(true);
    }
  } finally {
    await pool.end();
  }
}

async function readManifest(bundle: string) {
  const path = join(bundle, manifestFile);
  const info = await pathInfo(path);
  if (!info?.isFile() || info.size > 4096)
    throw new Error("Backup manifest is missing or invalid.");
  const json = await readFile(path, "utf8");
  let manifest: Manifest | null;
  try {
    manifest = JSON.parse(json) as Manifest | null;
  } catch {
    throw new Error("Backup manifest is not valid JSON.");
  }
  if (
    !manifest ||
    (manifest.version !== 1 && manifest.version !== 2) ||
    !isDigest(manifest.databaseSha256) ||
    !Number.isSafeInteger(manifest.artifactCount) ||
    manifest.artifactCount < 0 ||
    (manifest.version === 2 && !isDigest(manifest.artifactsSha256))
  )
    throw new Error("Backup manifest is invalid.");
  const { version, databaseSha256, artifactCount } = manifest;
  return version === 2
    ? {
        version,
        databaseSha256,
        artifactCount,
        artifactsSha256: manifest.artifactsSha256,
      }
    : { version, databaseSha256, artifactCount };
}

async function verifyBackup(bundle: string) {
  const manifest = await readManifest(bundle);
  if ((await fileDigest(join(bundle, dumpFile))) !== manifest.databaseSha256)
    throw new Error("Backup database archive checksum does not match.");

  const store = artifactStore(join(bundle, "artifacts"));
  if (!(await pathInfo(store.directory))?.isDirectory())
    throw new Error("Backup artifact directory is missing or invalid.");
  const digests = (await readdir(store.directory)).filter(isDigest);
  if (digests.length !== manifest.artifactCount)
    throw new Error("Backup artifact count does not match the manifest.");
  if (
    manifest.version === 2 &&
    digestInventory(digests) !== manifest.artifactsSha256
  )
    throw new Error("Backup artifact inventory checksum does not match.");
  for (const digest of digests) {
    const info = await pathInfo(join(store.directory, digest));
    if (!info?.isFile())
      throw new Error("Missing or non-regular backup snapshot " + digest);
    try {
      await store.load({ digest, sizeBytes: info.size });
    } catch (cause) {
      throw new Error("Backup snapshot is missing or corrupt: " + digest, {
        cause,
      });
    }
  }
  return manifest;
}

export async function restoreBackup(
  url: string,
  bundle: string,
  database: string,
  output: string,
) {
  if (!identifier.test(database))
    throw new Error("Use a new lowercase PostgreSQL database name.");
  const address = localDatabase(url);
  if (await pathInfo(output))
    throw new Error("Restore artifact directory already exists.");
  const manifest = await verifyBackup(bundle);
  const archive = join(bundle, dumpFile);
  address.pathname = "/postgres";
  const { pool } = createDatabase(address.toString());
  let created = false;
  try {
    const { role } = await composeConnection(pool);
    await pool.query(`CREATE DATABASE "${database}" TEMPLATE template0`);
    created = true;
    await transferArchive(
      [
        "pg_restore",
        "-U",
        role,
        "-d",
        database,
        "--exit-on-error",
        "--single-transaction",
        "--no-owner",
        "--no-privileges",
      ],
      archive,
      "restore",
    );
    address.pathname = "/" + database;
    const restored = createDatabase(address.toString());
    try {
      if (!(await isDatabaseReady(restored.db)))
        throw new Error("The backup is missing the Continuum schema.");
      const artifacts = (await artifactCatalog(restored.pool)).filter(
        (row) => row.references > 0,
      );
      if (artifacts.length !== manifest.artifactCount)
        throw new Error(
          "Backup artifact count does not match the restored catalog.",
        );
      await copySnapshots(join(bundle, "artifacts"), output, artifacts);
      return { database, artifactCount: artifacts.length };
    } finally {
      await restored.pool.end();
    }
  } catch (error) {
    if (created) await pool.query(`DROP DATABASE "${database}"`);
    throw error;
  } finally {
    await pool.end();
  }
}

async function main([action, ...args]: string[]) {
  if (action === "verify" && args.length === 1 && args[0]) {
    console.log(JSON.stringify(await verifyBackup(args[0]), null, 2));
    return;
  }

  const root = process.env.ARTIFACT_ROOT;
  if (action === "inspect" && args.length <= 1) {
    const { pool } = createDatabase(getDatabaseUrl(process.env.DATABASE_URL));
    try {
      const report = await inspectArtifacts(
        pool,
        root,
        args[0] === undefined ? 24 : Number(args[0]),
      );
      console.log(JSON.stringify(report, null, 2));
      if (report.issues.length) process.exitCode = 1;
    } finally {
      await pool.end();
    }
  } else if (action === "backup" && args.length === 1 && args[0]) {
    const url = getDatabaseUrl(process.env.DATABASE_URL);
    if (
      process.env.MOCK_EFFECT_DATABASE_URL &&
      new URL(process.env.MOCK_EFFECT_DATABASE_URL).href !== new URL(url).href
    )
      throw new Error(
        "Backups require the mock ledger and runtime to share the same database.",
      );
    console.log(
      JSON.stringify(await createBackup(url, root, args[0]), null, 2),
    );
  } else if (
    action === "restore" &&
    args.length === 3 &&
    args[0] &&
    args[1] &&
    args[2]
  ) {
    console.log(
      JSON.stringify(
        await restoreBackup(
          getDatabaseUrl(process.env.DATABASE_URL),
          args[0],
          args[1],
          args[2],
        ),
        null,
        2,
      ),
    );
  } else {
    throw new Error(
      "Usage: pnpm recovery inspect [minHours] | backup <new-dir> | verify <bundle> | restore <bundle> <new-db> <new-artifacts-dir>",
    );
  }
}

if (process.argv[1] && resolve(process.argv[1]) === import.meta.filename) {
  try {
    await main(process.argv.slice(2));
  } catch (error) {
    console.error(
      error instanceof Error ? error.message : "Recovery command failed.",
    );
    process.exitCode = 1;
  }
}

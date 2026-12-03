import {
  artifactStore,
  isDigest,
  type Artifact,
  type ArtifactStore,
} from "@continuum/artifacts";
import type { createDatabase } from "@continuum/db";
import { lstat, readdir } from "node:fs/promises";
import { join } from "node:path";

export type Query = Pick<ReturnType<typeof createDatabase>["pool"], "query">;
type CatalogEntry = Artifact & { references: number };

export async function artifactCatalog(db: Query) {
  const { rows } = await db.query<CatalogEntry>(`
    SELECT a.digest, a.size_bytes AS "sizeBytes", count(c.id)::int AS "references"
    FROM continuum.artifacts a
    LEFT JOIN continuum.checkpoints c ON c.artifact_digest = a.digest
    GROUP BY a.digest, a.size_bytes ORDER BY a.digest
  `);
  return rows;
}

function missing(error: unknown) {
  return error instanceof Error && "code" in error && error.code === "ENOENT";
}

export async function pathInfo(path: string) {
  try {
    return await lstat(path);
  } catch (error) {
    if (missing(error)) return null;
    throw error;
  }
}

export async function verifiedSnapshot(
  store: ArtifactStore,
  artifact: Artifact,
) {
  if (
    !isDigest(artifact.digest) ||
    !(await pathInfo(join(store.directory, artifact.digest)))?.isFile()
  )
    throw new Error("Missing or non-regular snapshot " + artifact.digest);
  return store.load(artifact);
}

export async function inspectArtifacts(
  db: Query,
  root?: string,
  minAgeHours = 24,
) {
  if (!Number.isFinite(minAgeHours) || minAgeHours < 0 || minAgeHours > 87600)
    throw new Error("Minimum age must be between 0 and 87600 hours.");

  const cutoff = Date.now() - minAgeHours * 3600000;
  const store = artifactStore(root);
  const catalog = await artifactCatalog(db);
  const referenced = catalog.filter((row) => row.references > 0);
  const live = new Set(referenced.map((row) => row.digest));
  const issues: Array<{
    digest: string;
    reason: "missing" | "non-regular" | "corrupt";
  }> = [];
  let verifiedBytes = 0;
  for (const row of referenced) {
    if (!isDigest(row.digest)) {
      issues.push({ digest: row.digest, reason: "corrupt" });
      continue;
    }
    const info = await pathInfo(join(store.directory, row.digest));
    if (!info?.isFile()) {
      issues.push({
        digest: row.digest,
        reason: info ? "non-regular" : "missing",
      });
      continue;
    }
    try {
      await store.load(row);
      verifiedBytes += row.sizeBytes;
    } catch {
      issues.push({ digest: row.digest, reason: "corrupt" });
    }
  }

  const names = await readdir(store.directory).catch((error: unknown) => {
    if (missing(error)) return [];
    throw error;
  });
  const candidates: Artifact[] = [];
  let recent = 0;
  let ignored = 0;
  for (const digest of names.sort()) {
    if (live.has(digest)) continue;
    const info = isDigest(digest)
      ? await pathInfo(join(store.directory, digest))
      : null;
    if (!info?.isFile()) ignored++;
    else if (info.mtimeMs > cutoff) recent++;
    else candidates.push({ digest, sizeBytes: info.size });
  }
  return {
    referenced: referenced.length,
    verified: referenced.length - issues.length,
    verifiedBytes,
    issues,
    minAgeHours,
    recent,
    ignored,
    retentionCandidates: candidates,
    candidateBytes: candidates.reduce(
      (bytes, candidate) => bytes + candidate.sizeBytes,
      0,
    ),
  };
}

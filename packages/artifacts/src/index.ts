import { randomUUID } from "node:crypto";
import { link, mkdir, open, readFile, unlink } from "node:fs/promises";
import { join, resolve } from "node:path";
import {
  decodeSnapshot,
  encodeSnapshot,
  fileEntry,
  hash,
  isDigest,
  makeSnapshot,
  snapshotBytes,
} from "./snapshot.ts";
import type { Snapshot } from "./snapshot.ts";

export * from "./snapshot.ts";
export * from "./inspection.ts";
export type Artifact = { digest: string; sizeBytes: number };

export class ArtifactError extends Error {}

export async function calculatorFixture() {
  const fixture = new URL(
    "../../../examples/fixtures/broken-calculator/",
    import.meta.url,
  );
  return makeSnapshot(
    await Promise.all(
      ["calculator.mjs", "calculator.test.mjs"].map(async (name) =>
        fileEntry(name, await readFile(new URL(name, fixture))),
      ),
    ),
  );
}

export function artifactStore(root = ".continuum/artifacts") {
  const directory = resolve(root);

  async function readBytes(artifact: Artifact) {
    const { digest, sizeBytes } = artifact;
    try {
      if (
        !isDigest(digest) ||
        !Number.isInteger(sizeBytes) ||
        sizeBytes < 1 ||
        sizeBytes > snapshotBytes
      ) {
        throw new Error("Invalid artifact metadata");
      }
      const handle = await open(join(directory, digest), "r");
      try {
        const stat = await handle.stat();
        if (!stat.isFile() || stat.size !== sizeBytes)
          throw new Error("Incorrect snapshot size");
        const data = Buffer.alloc(sizeBytes + 1);
        let offset = 0;
        while (offset < data.length) {
          const { bytesRead } = await handle.read(
            data,
            offset,
            data.length - offset,
            offset,
          );
          if (!bytesRead) break;
          offset += bytesRead;
        }
        const bytes = data.subarray(0, offset);
        if (bytes.length !== sizeBytes || hash(bytes) !== digest)
          throw new Error("Incorrect snapshot digest");
        return bytes;
      } finally {
        await handle.close();
      }
    } catch (cause) {
      throw new ArtifactError("Workspace artifact is missing or corrupt", {
        cause,
      });
    }
  }

  return {
    directory,
    async load(artifact: Artifact) {
      try {
        return decodeSnapshot(await readBytes(artifact));
      } catch (cause) {
        if (cause instanceof ArtifactError) throw cause;
        throw new ArtifactError("Workspace artifact has an invalid manifest", {
          cause,
        });
      }
    },
    async stage(snapshot: Snapshot): Promise<Artifact> {
      const data = encodeSnapshot(snapshot);
      if (data.length > snapshotBytes)
        throw new Error("Snapshot exceeds encoded size limit");
      const artifact = { digest: hash(data), sizeBytes: data.length };
      await mkdir(directory, { recursive: true, mode: 0o700 });
      const temp = join(directory, `.${randomUUID()}.tmp`);
      const handle = await open(temp, "wx", 0o600);
      try {
        try {
          await handle.writeFile(data);
          await handle.sync();
        } finally {
          await handle.close();
        }
        try {
          // Atomically publish without replacing an existing digest, even during concurrent writes.
          await link(temp, join(directory, artifact.digest));
        } catch (error) {
          if (
            !(error instanceof Error) ||
            !("code" in error) ||
            error.code !== "EEXIST"
          )
            throw error;
        }
        if (!(await readBytes(artifact)).equals(data))
          throw new ArtifactError("Snapshot digest collision");
        if (process.platform !== "win32") {
          const parent = await open(directory, "r");
          try {
            await parent.sync();
          } finally {
            await parent.close();
          }
        }
        return artifact;
      } finally {
        await unlink(temp);
      }
    },
  };
}

export type ArtifactStore = ReturnType<typeof artifactStore>;

import { createHash } from "node:crypto";

export const workspaceBytes = 20 * 1024 * 1024;
export const maxEntries = 1024;
export const snapshotBytes = 29 * 1024 * 1024;

type Directory = { path: string; type: "directory"; mode: 493 };
type File = {
  path: string;
  type: "file";
  mode: 420 | 493;
  size: number;
  sha256: string;
  data: string;
};
export type Entry = Directory | File;
export type Snapshot = { version: 1; entries: Entry[] };
export const isDigest = (value: unknown): value is string =>
  typeof value === "string" && /^[a-f0-9]{64}$/.test(value);
export const hash = (value: Uint8Array) =>
  createHash("sha256").update(value).digest("hex");

export function checkPath(value: unknown): asserts value is string {
  if (
    typeof value !== "string" ||
    value.length > 256 ||
    !value
      .split("/")
      .every(
        (part) =>
          /^[A-Za-z0-9._-]{1,80}$/.test(part) && part !== "." && part !== "..",
      )
  )
    throw new Error("Invalid workspace path");
}

export function fileEntry(
  path: string,
  data: Buffer,
  executable = false,
): File {
  return {
    path,
    type: "file",
    mode: executable ? 493 : 420,
    size: data.length,
    sha256: hash(data),
    data: data.toString("base64"),
  };
}

function parseSnapshot(value: unknown): Snapshot {
  if (
    !value ||
    typeof value !== "object" ||
    !("version" in value) ||
    value.version !== 1 ||
    !("entries" in value) ||
    !Array.isArray(value.entries) ||
    value.entries.length > maxEntries
  ) {
    throw new Error("Invalid snapshot envelope");
  }
  const entries: Entry[] = [];
  const directories = new Set<string>();
  let previous = "";
  let bytes = 0;
  for (const raw of value.entries as unknown[]) {
    if (
      !raw ||
      typeof raw !== "object" ||
      !("path" in raw) ||
      !("type" in raw) ||
      !("mode" in raw)
    ) {
      throw new Error("Invalid snapshot entry");
    }
    const { path, type, mode } = raw;
    checkPath(path);
    const slash = path.lastIndexOf("/");
    if (
      path <= previous ||
      (slash !== -1 && !directories.has(path.slice(0, slash)))
    ) {
      throw new Error("Duplicate, out-of-order, or missing parent entry");
    }
    previous = path;
    if (type === "directory" && mode === 493) {
      entries.push({ path, type, mode });
      directories.add(path);
      continue;
    }
    if (
      type !== "file" ||
      (mode !== 420 && mode !== 493) ||
      !("data" in raw) ||
      typeof raw.data !== "string" ||
      !("size" in raw) ||
      typeof raw.size !== "number" ||
      !Number.isInteger(raw.size) ||
      raw.size < 0 ||
      raw.size > workspaceBytes - bytes ||
      raw.data.length !== Math.ceil(raw.size / 3) * 4 ||
      !("sha256" in raw) ||
      !isDigest(raw.sha256)
    ) {
      throw new Error("Unsupported snapshot entry");
    }
    const data = Buffer.from(raw.data, "base64");
    if (
      data.length !== raw.size ||
      data.toString("base64") !== raw.data ||
      hash(data) !== raw.sha256
    ) {
      throw new Error("Invalid snapshot file size or digest");
    }
    bytes += data.length;
    entries.push({
      path,
      type,
      mode,
      size: data.length,
      sha256: raw.sha256,
      data: raw.data,
    });
  }
  return { version: 1, entries };
}

export function makeSnapshot(entries: Entry[]): Snapshot {
  return parseSnapshot({
    version: 1,
    entries: [...entries].sort((a, b) =>
      a.path < b.path ? -1 : a.path > b.path ? 1 : 0,
    ),
  });
}

export function encodeSnapshot(snapshot: Snapshot): Buffer {
  return Buffer.from(JSON.stringify(parseSnapshot(snapshot)));
}

export function decodeSnapshot(data: Buffer): Snapshot {
  if (data.length > snapshotBytes)
    throw new Error("Snapshot exceeds encoded size limit");
  const snapshot = parseSnapshot(JSON.parse(data.toString("utf8")));
  if (!data.equals(Buffer.from(JSON.stringify(snapshot))))
    throw new Error("Snapshot encoding is not canonical");
  return snapshot;
}

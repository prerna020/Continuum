import {
  artifactStore,
  decodeSnapshot,
  encodeSnapshot,
  fileEntry,
  makeSnapshot,
} from "@continuum/artifacts";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";

it("uses a deterministic manifest and rejects traversal, aliases, and unsupported members", () => {
  const first = fileEntry("a", Buffer.from("hello"), true);
  const last = fileEntry("z", Buffer.from("world"));
  expect(encodeSnapshot(makeSnapshot([last, first]))).toEqual(
    encodeSnapshot(makeSnapshot([first, last])),
  );
  const encode = (entries: object[]) =>
    Buffer.from(JSON.stringify({ version: 1, entries }));
  for (const bad of [
    { ...first, path: "../escape" },
    { ...first, path: "/absolute" },
    { ...first, path: "C:\\file" },
    { ...first, path: "missing/file" },
    { ...first, mode: 2541 },
    { ...first, size: 6 },
    { ...first, data: "aGVsbG8!" },
    { ...first, type: "symlink" },
    { ...first, type: "hardlink" },
    { ...first, type: "device" },
  ])
    expect(() => decodeSnapshot(encode([bad]))).toThrow();
  expect(() => decodeSnapshot(encode([first, first]))).toThrow();
  expect(() => decodeSnapshot(encode([last, first]))).toThrow();
  expect(() => decodeSnapshot(encode([{ ...first, extra: true }]))).toThrow();
});

it("publishes immutable blobs concurrently and rejects same-length corruption", async ({
  onTestFinished,
}) => {
  const root = await mkdtemp(join(tmpdir(), "continuum-artifact-"));
  onTestFinished(() => rm(root, { recursive: true, force: true }));
  const store = artifactStore(root);
  const snapshot = makeSnapshot([fileEntry("a", Buffer.from("hello"))]);
  const [first, second] = await Promise.all([
    store.stage(snapshot),
    store.stage(snapshot),
  ]);
  expect(first).toEqual(second);
  expect(await store.load(first)).toEqual(snapshot);

  const path = join(root, first.digest);
  const data = await readFile(path);
  data[0] = 0;
  await writeFile(path, data);
  await expect(store.load(first)).rejects.toThrow("missing or corrupt");
  await expect(store.stage(snapshot)).rejects.toThrow("missing or corrupt");
  expect(await readFile(path)).toEqual(data);
});

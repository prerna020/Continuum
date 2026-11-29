import { spawn } from "node:child_process";
import {
  chmod,
  lstat,
  mkdir,
  open,
  readFile,
  readdir,
  writeFile,
} from "node:fs/promises";
import { join } from "node:path";
import { StringDecoder } from "node:string_decoder";
import { setTimeout as delay } from "node:timers/promises";
import {
  checkPath,
  decodeSnapshot,
  encodeSnapshot,
  fileEntry,
  makeSnapshot,
  maxEntries,
  snapshotBytes,
  workspaceBytes,
} from "../../packages/artifacts/src/snapshot.ts";
import type { Entry, Snapshot } from "../../packages/artifacts/src/snapshot.ts";
import type {
  SandboxAction,
  SandboxResult,
} from "../../packages/contracts/src/runs.ts";

const root = "/workspace";
const outputLimit = 1024 * 1024;

function workspacePath(path: unknown) {
  checkPath(path);
  return join(root, path);
}

async function importSnapshot(snapshot: Snapshot) {
  for (const entry of snapshot.entries) {
    const path = workspacePath(entry.path);
    if (entry.type === "directory") {
      await mkdir(path, { mode: entry.mode });
    } else {
      await writeFile(path, Buffer.from(entry.data, "base64"), {
        mode: entry.mode,
        flag: "wx",
      });
    }
  }
}

async function exportSnapshot() {
  const entries: Entry[] = [];
  let size = 0;
  async function visit(directory: string) {
    for (const name of await readdir(
      directory ? workspacePath(directory) : root,
    )) {
      if (entries.length === maxEntries)
        throw new Error("Workspace has too many entries");
      const relative = directory ? `${directory}/${name}` : name;
      const path = workspacePath(relative);
      const stat = await lstat(path);
      if (stat.isDirectory()) {
        entries.push({ path: relative, type: "directory", mode: 493 });
        await visit(relative);
      } else {
        if (
          !stat.isFile() ||
          stat.nlink !== 1 ||
          stat.size > workspaceBytes - size
        ) {
          throw new Error("Unsupported workspace file");
        }
        const data = await readFile(path);
        size += data.length;
        entries.push(fileEntry(relative, data, (stat.mode & 0o111) !== 0));
      }
    }
  }
  await visit("");
  return makeSnapshot(entries);
}

function stopWriters() {
  try {
    process.kill(-1, "SIGKILL");
  } catch (error) {
    if (
      !(error instanceof Error) ||
      !("code" in error) ||
      error.code !== "ESRCH"
    )
      throw error;
  }
}

function testOutput(chunks: Buffer[], limit: number) {
  // PostgreSQL JSONB rejects NUL. Decode and reapply the byte limit after replacing invalid text.
  const text = Buffer.concat(chunks)
    .toString("utf8")
    .replaceAll("\0", "\uFFFD");
  const bytes = Buffer.from(text);
  return {
    text: new StringDecoder("utf8").write(bytes.subarray(0, limit)),
    truncated: bytes.length > limit,
  };
}

async function confirmQuiescent() {
  for (let attempt = 0; attempt < 20; attempt++) {
    const foreign = (await readdir("/proc")).filter(
      (entry) =>
        /^\d+$/.test(entry) &&
        Number(entry) !== 1 &&
        Number(entry) !== process.pid,
    );
    const states = await Promise.all(
      foreign.map(async (entry) => {
        try {
          const stat = await readFile(`/proc/${entry}/stat`, "utf8");
          return stat[stat.lastIndexOf(")") + 2];
        } catch (error) {
          if (
            error instanceof Error &&
            "code" in error &&
            (error.code === "ENOENT" || error.code === "ESRCH")
          )
            // A process can exit after readdir, including while the kernel reads its stat record.
            return "Z";
          throw error;
        }
      }),
    );
    if (states.every((state) => state === "Z" || state === "X")) return;
    stopWriters();
    await delay(25);
  }
  throw new Error("Workspace processes did not quiesce");
}

async function runTests(): Promise<SandboxResult> {
  const child = spawn(process.execPath, ["--test", "calculator.test.mjs"], {
    cwd: root,
    env: { PATH: "/usr/local/bin:/usr/bin:/bin", HOME: "/tmp" },
    stdio: ["ignore", "pipe", "pipe"],
  });
  const stdout: Buffer[] = [];
  const stderr: Buffer[] = [];
  let remaining = outputLimit;
  let stdoutTruncated = false;
  let stderrTruncated = false;
  let timedOut = false;
  child.stdout.on("data", (chunk: Buffer) => {
    stdoutTruncated ||= chunk.length > remaining;
    const accepted = chunk.subarray(0, remaining);
    stdout.push(accepted);
    remaining -= accepted.length;
  });
  child.stderr.on("data", (chunk: Buffer) => {
    stderrTruncated ||= chunk.length > remaining;
    const accepted = chunk.subarray(0, remaining);
    stderr.push(accepted);
    remaining -= accepted.length;
  });
  const timeout = setTimeout(() => {
    timedOut = true;
    stopWriters();
  }, 30_000);
  try {
    const exitCode = await new Promise<number | null>((resolve, reject) => {
      child.once("error", reject);
      child.once("exit", stopWriters);
      child.once("close", resolve);
    });
    await confirmQuiescent();
    const out = testOutput(stdout, outputLimit);
    const err = testOutput(stderr, outputLimit - Buffer.byteLength(out.text));
    return {
      kind: "run_tests",
      exitCode,
      timedOut,
      stdout: out.text,
      stderr: err.text,
      stdoutTruncated: stdoutTruncated || out.truncated,
      stderrTruncated: stderrTruncated || err.truncated,
    };
  } finally {
    clearTimeout(timeout);
  }
}

async function execute(
  action: SandboxAction,
  snapshot: Snapshot,
): Promise<SandboxResult> {
  switch (action.kind) {
    case "list_files": {
      if (action.path !== undefined) {
        checkPath(action.path);
        if (
          !snapshot.entries.some(
            (entry) => entry.path === action.path && entry.type === "directory",
          )
        ) {
          throw new Error("Expected a workspace directory");
        }
      }
      const prefix = action.path ? `${action.path}/` : "";
      return {
        kind: action.kind,
        paths: snapshot.entries
          .filter((entry) => entry.path.startsWith(prefix))
          .map((entry) => entry.path),
      };
    }
    case "read_file": {
      const path = workspacePath(action.path);
      const entry = snapshot.entries.find(
        (entry) => entry.path === action.path,
      );
      if (
        entry?.type !== "file" ||
        !Number.isSafeInteger(action.offset) ||
        action.offset < 0 ||
        !Number.isSafeInteger(action.limit) ||
        action.limit < 1 ||
        action.limit > 65536
      ) {
        throw new Error("Invalid file read");
      }
      const data = (await readFile(path)).subarray(
        action.offset,
        action.offset + action.limit,
      );
      return {
        kind: action.kind,
        data: data.toString("base64"),
        truncated: action.offset + action.limit < entry.size,
      };
    }
    case "apply_patch": {
      const path = workspacePath(action.path);
      const entry = snapshot.entries.find(
        (entry) => entry.path === action.path,
      );
      if (
        entry?.type !== "file" ||
        entry.size > 65536 ||
        typeof action.before !== "string" ||
        !action.before ||
        action.before.length > 65536 ||
        typeof action.after !== "string" ||
        action.after.length > 65536
      )
        throw new Error("Invalid patch");
      const original = new TextDecoder("utf-8", {
        fatal: true,
        ignoreBOM: true,
      }).decode(await readFile(path));
      const match = original.indexOf(action.before);
      if (match === -1 || match !== original.lastIndexOf(action.before))
        throw new Error("Patch context must match exactly once");
      const updated = Buffer.from(
        original.slice(0, match) +
          action.after +
          original.slice(match + action.before.length),
      );
      if (
        updated.length > 65536 ||
        (updated.length === entry.size &&
          fileEntry(action.path, updated).sha256 === entry.sha256)
      ) {
        throw new Error("Patch must change the file within its size limit");
      }
      const handle = await open(path, "w");
      try {
        const split = Math.max(1, Math.floor(updated.length / 2));
        await handle.writeFile(updated.subarray(0, split));
        if (afterPartialWrite) await afterPartialWrite();
        await handle.writeFile(updated.subarray(split));
      } finally {
        await handle.close();
      }
      await chmod(path, entry.mode);
      return { kind: action.kind, path: action.path };
    }
    case "run_tests":
      if (action.profile !== "calculator")
        throw new Error("Unsupported test profile");
      return runTests();
    default:
      throw new Error("Unsupported sandbox action");
  }
}

// The production image omits this module. Only the explicit test target can hold a partial write.
let afterPartialWrite: (() => Promise<void>) | undefined;
const faultModule = new URL("./mid-write.mjs", import.meta.url);
try {
  await lstat(faultModule);
  ({ afterPartialWrite } = (await import(faultModule.href)) as {
    afterPartialWrite: () => Promise<void>;
  });
} catch (error) {
  if (
    !(error instanceof Error) ||
    !("code" in error) ||
    error.code !== "ENOENT"
  )
    throw error;
}

try {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of process.stdin) {
    const bytes = Buffer.from(chunk);
    size += bytes.length;
    if (size > snapshotBytes + 512 * 1024) throw new Error("Input too large");
    chunks.push(bytes);
  }
  const request = JSON.parse(Buffer.concat(chunks).toString("utf8")) as {
    snapshot: unknown;
    action: SandboxAction;
  };
  const input = decodeSnapshot(Buffer.from(JSON.stringify(request.snapshot)));
  await importSnapshot(input);
  const result = await execute(request.action, input);
  const snapshot = await exportSnapshot();
  if (
    result.kind !== "apply_patch" &&
    !encodeSnapshot(snapshot).equals(encodeSnapshot(input))
  ) {
    throw new Error("Read-only action changed the workspace");
  }
  process.stdout.write(
    JSON.stringify({
      result,
      snapshot: result.kind === "apply_patch" ? snapshot : null,
    }),
  );
} catch {
  process.stdout.write(JSON.stringify({ error: "SANDBOX_POLICY" }));
}

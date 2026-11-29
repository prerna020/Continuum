import {
  decodeSnapshot,
  encodeSnapshot,
  snapshotBytes,
} from "@continuum/artifacts";
import type { Snapshot } from "@continuum/artifacts";
import { sandboxResultSchema } from "@continuum/contracts";
import type { SandboxAction } from "@continuum/contracts";
import { spawn } from "node:child_process";

export class SandboxPolicyError extends Error {}
export class SandboxLostError extends Error {}

const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
export const isImageDigest = (value: unknown): value is string =>
  typeof value === "string" && /^sha256:[a-f0-9]{64}$/.test(value);

function docker(
  args: string[],
  options: {
    input?: Buffer;
    signal?: AbortSignal;
    timeout?: number;
    limit?: number;
    onDiagnostic?: (text: string) => void;
  } = {},
) {
  const {
    input,
    signal,
    timeout = 10000,
    limit = 65536,
    onDiagnostic,
  } = options;
  if (signal?.aborted) throw new SandboxLostError("Sandbox attempt aborted");
  return new Promise<{ code: number | null; stdout: Buffer }>(
    (resolve, reject) => {
      const child = spawn("docker", args, {
        stdio: ["pipe", "pipe", "pipe"],
        windowsHide: true,
      });
      const output: Buffer[] = [];
      let bytes = 0;
      let stopped = false;
      const abort = () => {
        stopped = true;
        child.kill();
      };
      const timer = setTimeout(abort, timeout);
      signal?.addEventListener("abort", abort, { once: true });
      const cleanup = () => {
        clearTimeout(timer);
        signal?.removeEventListener("abort", abort);
      };
      child.stdin.on("error", () => {
        /* The container may close before consuming its input. */
      });
      child.stdout.on("data", (chunk: Buffer) => {
        bytes += chunk.length;
        if (bytes > limit) abort();
        else output.push(chunk);
      });
      child.stderr.on("data", (chunk: Buffer) =>
        onDiagnostic?.(chunk.toString("utf8")),
      );
      child.once("error", () => {
        cleanup();
        reject(new SandboxLostError("Docker client failed"));
      });
      child.once("close", (code) => {
        cleanup();
        if (stopped)
          reject(
            new SandboxLostError("Sandbox exceeded a limit or was interrupted"),
          );
        else resolve({ code, stdout: Buffer.concat(output) });
      });
      child.stdin.end(input);
      if (signal?.aborted) abort();
    },
  );
}

export function sandboxRunner(scope: string) {
  if (!/^[a-f0-9]{24}$/.test(scope)) throw new Error("Invalid sandbox scope");
  const prefix = `continuum-${scope}-`;
  const label = `dev.continuum.scope=${scope}`;
  const nameFor = (attemptId: string) => {
    if (!uuid.test(attemptId)) throw new Error("Invalid sandbox attempt ID");
    return prefix + attemptId;
  };

  async function remove(attemptId: string) {
    await docker(["container", "rm", "--force", nameFor(attemptId)], {
      timeout: 5000,
    });
  }

  return {
    nameFor,
    async sweep(isLive: (attemptId: string) => Promise<boolean>) {
      const listed = await docker([
        "container",
        "ls",
        "-a",
        "--filter",
        `label=${label}`,
        "--format",
        "{{.Names}}",
      ]);
      if (listed.code !== 0)
        throw new SandboxLostError("Unable to list sandbox containers");
      for (const name of listed.stdout.toString("utf8").split(/\r?\n/)) {
        const attemptId = name.slice(prefix.length);
        if (
          name.startsWith(prefix) &&
          uuid.test(attemptId) &&
          !(await isLive(attemptId))
        )
          await remove(attemptId);
      }
    },
    async execute(
      attemptId: string,
      imageDigest: string,
      source: Snapshot,
      action: SandboxAction,
      options: {
        signal?: AbortSignal;
        onDiagnostic?: (text: string) => void;
        holdPartialWrite?: boolean;
      } = {},
    ) {
      if (!isImageDigest(imageDigest))
        throw new SandboxPolicyError("Expected a pinned sandbox image ID");
      if (options.signal?.aborted)
        throw new SandboxLostError("Sandbox attempt aborted");
      const input = Buffer.from(
        JSON.stringify({
          snapshot: JSON.parse(encodeSnapshot(source).toString("utf8")),
          action,
        }),
      );
      if (input.length > snapshotBytes + 512 * 1024)
        throw new SandboxPolicyError("Sandbox input too large");
      const args = [
        "run",
        "--rm",
        "--interactive",
        "--init",
        "--name",
        nameFor(attemptId),
        "--label",
        label,
        "--pull=never",
        "--network=none",
        "--user=10001:10001",
        "--read-only",
        "--cap-drop=ALL",
        "--security-opt=no-new-privileges=true",
        "--cpus=1",
        "--memory=512m",
        "--memory-swap=512m",
        "--pids-limit=128",
        "--ipc=none",
        "--log-driver=none",
        "--tmpfs=/workspace:rw,noexec,nosuid,nodev,size=20971520,nr_inodes=2048,uid=10001,gid=10001,mode=0700",
        "--tmpfs=/tmp:rw,noexec,nosuid,nodev,size=8388608,nr_inodes=1024,uid=10001,gid=10001,mode=0700",
        ...(options.holdPartialWrite
          ? ["--env", "CONTINUUM_TEST_HOLD_WRITE=1"]
          : []),
        imageDigest,
      ];
      try {
        const output = await docker(args, {
          input,
          timeout: 40000,
          limit: snapshotBytes + 8 * 1024 * 1024,
          ...options,
        });
        if (output.code !== 0)
          throw new SandboxLostError(
            "Sandbox exited before a result was received",
          );
        try {
          const body = JSON.parse(output.stdout.toString("utf8")) as {
            result: unknown;
            snapshot: unknown;
          };
          const result = sandboxResultSchema.parse(body.result);
          if (result.kind !== action.kind)
            throw new Error("Tool result does not match action");
          const snapshot =
            result.kind === "apply_patch"
              ? decodeSnapshot(Buffer.from(JSON.stringify(body.snapshot)))
              : null;
          if (result.kind !== "apply_patch" && body.snapshot !== null)
            throw new Error("Unexpected workspace write");
          return { result, snapshot };
        } catch (cause) {
          throw new SandboxPolicyError(
            "Sandbox rejected the action or returned invalid data",
            { cause },
          );
        }
      } catch (error) {
        // The CLI can die before Docker removes the container. The sweeper also handles host process death.
        await remove(attemptId).catch(() => undefined);
        throw error;
      }
    },
  };
}

export type SandboxRunner = ReturnType<typeof sandboxRunner>;

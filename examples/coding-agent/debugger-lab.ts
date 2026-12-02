import { buildApp } from "../../apps/api/src/app.ts";
import { buildMockEffects } from "../../apps/mock-effects/src/app.ts";
import { workspaceScope } from "../../apps/worker/src/workspace.ts";
import { createDatabase, getDatabaseUrl } from "@continuum/db";
import { effectClient } from "@continuum/effects";
import { sandboxRunner } from "@continuum/sandbox";
import { ContinuumClient } from "@continuum/sdk";
import { execFile, fork, spawn, type ChildProcess } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

const execute = promisify(execFile);
const root = fileURLToPath(new URL("../../", import.meta.url));

export async function stopChild(child: ChildProcess) {
  if (!child.pid || child.exitCode !== null || child.signalCode !== null)
    return;
  const stopped = once(child, "exit");
  child.kill("SIGKILL");
  await stopped;
}

export async function atBarrier(child: ChildProcess) {
  const controller = new AbortController();
  const signal = AbortSignal.any([
    controller.signal,
    AbortSignal.timeout(25000),
  ]);
  try {
    return await Promise.race([
      once(child, "message", { signal }).then(
        ([value]) =>
          value as {
            runId?: string;
            checkpointId?: string;
            attemptId?: string;
            container?: string;
          },
      ),
      once(child, "exit", { signal }).then(() => {
        throw new Error("Worker exited before its fault barrier.");
      }),
    ]);
  } finally {
    controller.abort();
  }
}

async function webAddress(child: ReturnType<typeof spawn>) {
  if (!child.stdout) throw new Error("Next.js output is unavailable.");
  const controller = new AbortController();
  const signal = AbortSignal.any([
    controller.signal,
    AbortSignal.timeout(20000),
  ]);
  const lines = createInterface({ input: child.stdout });
  try {
    const port = await new Promise<string>((resolve, reject) => {
      signal.addEventListener(
        "abort",
        () => reject(new Error("Timed out starting the built debugger.")),
        { once: true },
      );
      lines.on("line", (line) => {
        const port = /Local:\s+http:\/\/127\.0\.0\.1:(\d+)/.exec(line)?.[1];
        if (port) resolve(port);
      });
      lines.once("close", () =>
        reject(
          new Error(
            "Next.js exited. Run pnpm build before starting the debugger lab.",
          ),
        ),
      );
    });
    const address = "http://127.0.0.1:" + port;
    for (;;) {
      if ((await fetch(address, { signal }).catch(() => null))?.ok)
        return address;
      await new Promise((resolve) => setTimeout(resolve, 100));
      signal.throwIfAborted();
    }
  } finally {
    lines.close();
    controller.abort();
  }
}

export async function startDebuggerLab(mode: "worker" | "sandbox" = "worker") {
  const image = (
    await execute("docker", [
      "image",
      "inspect",
      "--format",
      "{{.Id}}",
      mode === "sandbox"
        ? "continuum-sandbox:phase2-fault"
        : "continuum-sandbox:phase2",
    ])
  ).stdout.trim();
  const adminUrl = getDatabaseUrl(process.env.DATABASE_URL);
  const databaseName = "debugger_lab_" + randomUUID().replaceAll("-", "");
  const dbUrl = new URL(adminUrl);
  dbUrl.pathname = "/" + databaseName;
  const databaseUrl = dbUrl.toString();
  const artifactRoot = await mkdtemp(join(tmpdir(), "continuum-debugger-"));
  const admin = createDatabase(adminUrl);
  const children = new Set<ChildProcess>();
  const token = randomBytes(32).toString("hex");
  const mockToken = randomBytes(32).toString("hex");
  let created = false;
  let api: ReturnType<typeof buildApp> | undefined;
  let mock: ReturnType<typeof buildMockEffects> | undefined;
  let cleanup: Promise<void> | undefined;

  function close() {
    cleanup ??= (async () => {
      const outcomes = await Promise.allSettled([
        Promise.all([...children].map(stopChild)),
        api?.close(),
        mock?.close(),
      ]);
      try {
        if (created) {
          try {
            await sandboxRunner(workspaceScope(databaseUrl)).sweep(
              async () => false,
            );
          } finally {
            await admin.pool.query(
              `DROP DATABASE "${databaseName}" WITH (FORCE)`,
            );
          }
        }
      } finally {
        await admin.pool.end();
        await rm(artifactRoot, { recursive: true, force: true });
      }
      for (const outcome of outcomes)
        if (outcome.status === "rejected") throw outcome.reason;
    })();
    return cleanup;
  }

  function own(child: ChildProcess) {
    children.add(child);
    child.on("error", () =>
      console.error("Could not start an isolated debugger process."),
    );
    child.once("close", () => children.delete(child));
    return child;
  }

  try {
    await admin.pool.query(`CREATE DATABASE "${databaseName}"`);
    created = true;
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      DATABASE_URL: databaseUrl,
      ARTIFACT_ROOT: artifactRoot,
      API_AUTH_TOKEN: token,
      SANDBOX_IMAGE: image,
      MODEL_API_KEY: "",
      MODEL_BASE_URL: "",
      MODEL_NAME: "",
      MOCK_EFFECT_TOKEN: mockToken,
      MOCK_EFFECT_DATABASE_URL: databaseUrl,
      LEASE_MS: "1800",
      HEARTBEAT_MS: "150",
      SWEEP_MS: "100",
      NEXT_TELEMETRY_DISABLED: "1",
    };
    await execute(
      process.execPath,
      [join(root, "packages/db/src/migrate.ts")],
      { env, cwd: root, timeout: 15000 },
    );
    mock = buildMockEffects(databaseUrl, mockToken);
    const mockAddress = new URL(
      await mock.listen({ host: "127.0.0.1", port: 0 }),
    );
    env.MOCK_EFFECT_PORT = mockAddress.port;
    api = buildApp(
      databaseUrl,
      false,
      token,
      { imageDigest: image, root: artifactRoot },
      undefined,
      effectClient({ token: mockToken, port: Number(mockAddress.port) }),
    );
    const apiAddress = await api.listen({ host: "127.0.0.1", port: 0 });
    const web = spawn(
      process.execPath,
      [
        join(root, "apps/web/node_modules/next/dist/bin/next"),
        "start",
        "apps/web",
        "--hostname",
        "127.0.0.1",
        "--port",
        "0",
      ],
      {
        cwd: root,
        env: { ...env, API_PORT: new URL(apiAddress).port },
        stdio: ["ignore", "pipe", "inherit"],
      },
    );
    own(web);
    const address = await webAddress(web);
    return {
      address,
      apiAddress,
      databaseUrl,
      artifactRoot,
      imageDigest: image,
      token,
      close,
      sdk: new ContinuumClient({ baseUrl: apiAddress, token }),
      startWorker() {
        return own(
          spawn(process.execPath, [join(root, "apps/worker/src/main.ts")], {
            cwd: root,
            env,
            stdio: ["ignore", "ignore", "inherit"],
          }),
        );
      },
      holdWorker(step: "apply_patch" | "run_tests" = "apply_patch") {
        return own(
          fork(join(root, "tests/chaos/hold-agent-worker.ts"), [], {
            cwd: root,
            env: {
              ...env,
              CONTINUUM_AGENT_TEST_MODE:
                mode === "sandbox"
                  ? "sandbox"
                  : step === "run_tests"
                    ? "after-patch"
                    : "branch-parent",
            },
            execArgv: [],
            stdio: ["ignore", "ignore", "inherit", "ipc"],
          }),
        );
      },
    };
  } catch (error) {
    await close();
    throw error;
  }
}

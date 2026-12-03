import { expect, test, type Page } from "@playwright/test";
import { randomUUID } from "node:crypto";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import {
  atBarrier,
  startDebuggerLab,
  stopChild,
} from "../../examples/coding-agent/debugger-lab.ts";

let lab: Awaited<ReturnType<typeof startDebuggerLab>>;
const task = "Repair the calculator in the live debugger.";

async function capture(page: Page, name: string) {
  if (process.env.CONTINUUM_DEMO_EVIDENCE === "1")
    await page.screenshot({
      path: test.info().outputPath(name + ".png"),
      fullPage: true,
    });
}

test.beforeAll(async () => {
  lab = await startDebuggerLab();
});

test.afterAll(async () => {
  await lab?.close();
});

async function createRun(
  page: Page,
  name: string,
  fixture = "broken-calculator",
) {
  await page.getByRole("button", { name: "New run" }).click();
  const form = page.getByRole("dialog", { name: "New run" });
  await form.getByLabel("Fixture").selectOption(fixture);
  await expect(form.getByLabel("Provider")).toHaveValue("scripted");
  await form.getByLabel("Task").fill(name);
  await form.getByRole("button", { name: "Create run" }).click();
  await expect(page.getByRole("heading", { name, exact: true })).toBeVisible();
  const id = new URL(page.url()).searchParams.get("run");
  if (!id) throw new Error("The created run has no debugger URL.");
  return id;
}

const summary = (page: Page) =>
  page.getByRole("region", { name: "Run summary" });
const timeline = (page: Page) =>
  page.getByRole("region", { name: "Timeline", exact: true });
const finished = (id: string) =>
  expect
    .poll(async () => (await lab.sdk.runs.get(id)).status, { timeout: 30000 })
    .toBe("SUCCEEDED");

test("creates, reconnects, controls, inspects, recovers, forks, and compares a scripted calculator run", async ({
  page,
}) => {
  const browserErrors: string[] = [];
  page.on("pageerror", (error) => browserErrors.push(error.message));
  await page.goto(lab.address);
  await expect(page.getByText("API ready", { exact: true })).toBeVisible();
  await expect(page.getByText("No runs yet.")).toBeVisible();
  const id = await createRun(page, task);
  await expect(
    summary(page).getByText("QUEUED", { exact: true }),
  ).toBeVisible();
  await expect(page.getByText("Live events", { exact: true })).toBeVisible();
  await expect(
    timeline(page).getByRole("button", { name: /Run created/ }),
  ).toBeVisible();

  await page.getByRole("button", { name: "Pause", exact: true }).click();
  await expect(
    summary(page).getByText("PAUSED", { exact: true }),
  ).toBeVisible();
  await expect(
    timeline(page).getByRole("button", { name: /Run paused/ }),
  ).toBeVisible();
  await page.getByRole("button", { name: "Resume", exact: true }).click();
  await expect(
    timeline(page).getByRole("button", { name: /Run resumed/ }),
  ).toBeVisible();

  const held = lab.holdWorker("run_tests");
  const barrier = await atBarrier(held);
  expect(barrier.runId).toBe(id);
  expect((await lab.sdk.runs.get(id)).steps.at(-1)?.action).toBe("apply_patch");
  await expect(
    summary(page).getByText("RUNNING", { exact: true }),
  ).toBeVisible();
  const interruptedStep = timeline(page)
    .getByRole("heading", { name: /run_tests/ })
    .locator("..");
  const firstAttempt = interruptedStep.getByRole("button", {
    name: /Attempt claimed/,
  });
  await expect(firstAttempt).toHaveCount(1);
  const seen = Number(await firstAttempt.getAttribute("data-sequence"));

  await page.context().setOffline(true);
  await page.getByRole("button", { name: "Reconnect", exact: true }).click();
  await expect(page.getByText("Disconnected", { exact: true })).toBeVisible();
  await stopChild(held);
  const replacement = lab.startWorker();
  try {
    await finished(id);
    await page.context().setOffline(false);
    await expect(page.getByText("Live events", { exact: true })).toBeVisible();
    await expect(
      summary(page).getByText("SUCCEEDED", { exact: true }),
    ).toBeVisible();
    const recovery = page.getByRole("region", {
      name: "Recovery",
      exact: true,
    });
    await expect(
      recovery.getByRole("heading", { name: "Step reclaimed" }),
    ).toBeVisible();
    await expect(recovery).toContainText("LEASE_LOST");
    await expect(recovery).toContainText("checkpoint");
    await interruptedStep
      .getByRole("button", { name: /Attempt expired/ })
      .click();
    await capture(page, "worker-recovery");
    await expect(
      page
        .getByRole("navigation", { name: "Recent runs" })
        .getByText("Recovery", { exact: true }),
    ).toBeVisible();

    const persisted = [];
    for await (const event of lab.sdk.runs.events(id, { limit: 3 }))
      persisted.push(event);
    expect(persisted.length).toBeGreaterThan(seen);
    await expect(timeline(page).locator("[data-sequence]")).toHaveCount(
      persisted.length,
    );
    const rendered = await timeline(page)
      .locator("[data-sequence]")
      .evaluateAll((rows) =>
        rows.map((row) => Number(row.getAttribute("data-sequence"))),
      );
    expect(rendered).toEqual(persisted.map((event) => event.seq));
    await expect(
      interruptedStep.getByRole("button", { name: /Attempt claimed/ }),
    ).toHaveCount(2);
    await expect(
      interruptedStep.getByRole("button", { name: /Step committed/ }),
    ).toHaveCount(1);

    const request = await fetch(lab.sdk.runs.streamUrl(id, 0), {
      headers: {
        authorization: "Bearer " + lab.token,
        "Last-Event-ID": String(seen),
      },
      signal: AbortSignal.timeout(5000),
    });
    expect(request.headers.get("content-type")).toContain("text/event-stream");
    const reader = request.body!.getReader();
    try {
      let text = "";
      while (!text.includes("id:")) {
        const chunk = await reader.read();
        if (chunk.done)
          throw new Error("The event stream ended before sending a frame.");
        text += new TextDecoder().decode(chunk.value);
      }
      expect(text).toContain("id: " + (seen + 1) + "\n");
    } finally {
      await reader.cancel();
    }

    await timeline(page)
      .getByRole("button", { name: /Model output committed/ })
      .first()
      .click();
    const inspector = page.getByRole("region", { name: "Inspector" });
    await expect(
      inspector.getByRole("heading", { name: "Observable model input" }),
    ).toBeVisible();
    await expect(
      inspector.getByRole("heading", { name: "Committed model output" }),
    ).toBeVisible();
    const testStep = timeline(page)
      .getByRole("heading", { name: /run_tests/ })
      .locator("..");
    await testStep
      .getByRole("button", { name: /Tool completed/ })
      .last()
      .click();
    await expect(inspector.getByText("Exit code 0")).toBeVisible();
    await expect(
      inspector.getByRole("heading", { name: "Tool arguments" }),
    ).toBeVisible();

    await page
      .getByRole("button", { name: "Checkpoints", exact: true })
      .click();
    const checkpoints = page.getByRole("region", {
      name: "Checkpoints",
      exact: true,
    });
    const initial = (await lab.sdk.runs.checkpoints(id)).items.find(
      (item) => item.stepIndex === -1,
    );
    expect(initial).toBeDefined();
    const tip = (await lab.sdk.runs.get(id)).checkpointId!;
    const checkpoint = checkpoints.getByRole("combobox", {
      name: "Checkpoint",
      exact: true,
    });
    await expect(checkpoint).toBeVisible();
    await checkpoint.selectOption(initial!.checkpointId);
    const filter = checkpoints.getByRole("searchbox", { name: "Filter paths" });
    await filter.fill("unknown-file");
    await expect(checkpoints.getByText("No matching paths.")).toBeVisible();
    await filter.fill(" CALCULATOR.MJS ");
    await expect(
      checkpoints.getByRole("button", { name: "calculator.test.mjs" }),
    ).toHaveCount(0);
    const file = checkpoints.getByRole("button", {
      name: "calculator.mjs",
      exact: true,
    });
    await filter.press("Tab");
    await expect(file).toBeFocused();
    await file.press("Enter");
    await expect(checkpoints.getByText(/return left - right/)).toBeVisible();
    const preview = await lab.sdk.checkpoints.file(
      initial!.checkpointId,
      "calculator.mjs",
    );
    if (preview.type !== "file")
      throw new Error("Calculator source is missing.");
    await expect(
      checkpoints.getByText(preview.sizeBytes + " bytes", { exact: true }),
    ).toBeVisible();
    await expect(
      checkpoints.getByText(preview.digest, { exact: true }),
    ).toBeVisible();
    await filter.fill("");
    await expect(
      checkpoints.getByRole("button", { name: "calculator.test.mjs" }),
    ).toBeVisible();

    const compareButton = checkpoints.getByRole("button", {
      name: "Compare checkpoints",
    });
    const target = checkpoints.getByLabel("Compare with checkpoint");
    const compareSnapshots = checkpoints.getByRole("button", {
      name: "Compare snapshots",
    });
    const historical = checkpoints.getByRole("region", {
      name: "Checkpoint diff",
    });
    await compareButton.click();
    await target.selectOption(tip);
    await compareSnapshots.click();
    await expect(historical.locator('[data-change="added"]')).toContainText(
      "return left + right",
    );
    await expect(historical.locator('[data-change="removed"]')).toContainText(
      "return left - right",
    );
    await target.selectOption(initial!.checkpointId);
    await compareSnapshots.click();
    await expect(historical).toContainText(
      "No workspace differences at these boundaries.",
    );

    await checkpoint.selectOption(tip);
    await expect(checkpoints.getByText(/return left - right/)).toHaveCount(0);
    await compareButton.click();
    await target.selectOption(initial!.checkpointId);
    await compareSnapshots.click();
    await expect(historical.locator('[data-change="added"]')).toContainText(
      "return left - right",
    );
    await expect(historical.locator('[data-change="removed"]')).toContainText(
      "return left + right",
    );
    await checkpoint.selectOption(initial!.checkpointId);
    await checkpoints.getByRole("button", { name: "Read-only replay" }).click();
    await expect(
      checkpoints.getByText(/Read-only replay.*0 committed steps/),
    ).toBeVisible();
    expect((await lab.sdk.runs.get(id)).attempts.length).toBeGreaterThan(0);
    expect((await lab.sdk.runs.eventPage(id)).cursor).toBe(
      persisted.at(-1)?.seq,
    );

    await checkpoints.getByRole("button", { name: "Fork checkpoint" }).click();
    await checkpoints
      .getByLabel(/Fork instruction/)
      .fill("Use negated subtraction.");
    await checkpoints.getByRole("button", { name: "Create branch" }).click();
    await expect(
      summary(page).getByText("Branch", { exact: true }),
    ).toBeVisible();
    const child = new URL(page.url()).searchParams.get("run");
    expect(child).toBeTruthy();
    expect(child).not.toBe(id);
    await finished(child!);
    await expect(
      summary(page).getByText("SUCCEEDED", { exact: true }),
    ).toBeVisible();
    await expect(
      page
        .getByRole("navigation", { name: "Recent runs" })
        .locator('button[aria-current="true"]')
        .getByText("SUCCEEDED", { exact: true }),
    ).toBeVisible();
    const childHistory = await lab.sdk.runs.eventPage(child!);
    await page
      .getByRole("button", { name: "Checkpoints", exact: true })
      .click();
    await compareButton.click();
    await target.selectOption("manual");
    const comparisonId = checkpoints.getByLabel("Comparison checkpoint ID");
    await comparisonId.fill("invalid-id");
    await compareSnapshots.click();
    await expect(checkpoints.getByRole("alert")).toBeVisible();
    await comparisonId.fill(tip);
    await compareSnapshots.click();
    await expect(
      historical.getByText(initial!.checkpointId, { exact: true }),
    ).toBeVisible();
    await expect(historical.locator('[data-change="added"]')).toContainText(
      "return left + right",
    );
    expect((await lab.sdk.runs.eventPage(child!)).cursor).toBe(
      childHistory.cursor,
    );
    await page.getByRole("button", { name: "Branches", exact: true }).click();
    const branches = page.getByRole("region", {
      name: "Branches and comparison",
    });
    await expect(branches.getByText(/Forked at/)).toBeVisible();
    await expect(branches.getByLabel("Compare with run ID")).toHaveValue(id);
    await branches
      .getByRole("button", { name: "Compare", exact: true })
      .click();
    const comparison = page.getByRole("region", { name: "Comparison result" });
    await expect(
      comparison.getByRole("heading", { name: "Common base" }),
    ).toBeVisible();
    await expect(comparison.getByText(initial!.checkpointId)).toBeVisible();
    await expect(comparison.getByText(/Tests passed · exit 0/)).toHaveCount(2);
    const diff = comparison.getByRole("region", { name: "Workspace diff" });
    await expect(
      diff
        .locator('[data-change="added"]')
        .filter({ hasText: /return left \+ right/ }),
    ).toBeVisible();
    await expect(
      diff
        .locator('[data-change="removed"]')
        .filter({ hasText: /return left - \(-right\)/ }),
    ).toBeVisible();
    await expect(
      comparison.getByText("Unreported", { exact: true }),
    ).toHaveCount(2);
    await capture(page, "branch-comparison");
    expect(browserErrors).toEqual([]);

    await page.setViewportSize({ width: 390, height: 844 });
    await expect(comparison).toBeVisible();
    expect(
      await page.evaluate(() => document.documentElement.scrollWidth),
    ).toBeLessThanOrEqual(390);
    if (process.env.CONTINUUM_VERIFY_SCREENSHOT) {
      await page.setViewportSize({ width: 1440, height: 920 });
      await page.screenshot({ path: process.env.CONTINUUM_VERIFY_SCREENSHOT });
    }
  } finally {
    await page.context().setOffline(false);
    await stopChild(replacement);
  }
});

test("shows server errors, validates origin and API auth, filters, and cancels explicitly", async ({
  page,
  request,
}) => {
  const missing = randomUUID();
  const document = await page.goto(lab.address + "/?run=" + missing);
  expect(document?.headers()["x-frame-options"]).toBe("DENY");
  await expect(
    page.getByRole("alert").getByText(/Run not found/),
  ).toBeVisible();

  const wrongOrigin = await request.post(
    lab.address + "/api/continuum/v1/runs",
    {
      headers: { Origin: "http://foreign.invalid", "X-Continuum-Request": "1" },
      data: {},
    },
  );
  expect(wrongOrigin.status()).toBe(403);
  expect(
    (
      await request.get(lab.apiAddress + "/v1/runs/" + missing + "/stream")
    ).status(),
  ).toBe(401);
  await expect(lab.sdk.runs.get(missing)).rejects.toMatchObject({
    status: 404,
    code: "NOT_FOUND",
    name: "ContinuumError",
  });

  await page.getByRole("button", { name: "New run" }).click();
  const form = page.getByRole("dialog");
  await form.getByLabel("Provider").selectOption("openai-compatible");
  await form.getByRole("button", { name: "Create run" }).click();
  await expect(form.getByRole("alert")).toContainText(
    "Enable the OpenAI-compatible provider",
  );
  await form.getByRole("button", { name: "Close", exact: true }).click();

  const cancellation = await createRun(
    page,
    "Cancel <b data-continuum-test>this run</b>.",
    "text-analysis",
  );
  await expect(page.locator("[data-continuum-test]")).toHaveCount(0);
  const invalid = await request.get(
    lab.address +
      "/api/continuum/v1/runs/" +
      cancellation +
      "/events?after=invalid",
  );
  expect(invalid.status()).toBe(400);
  expect(await invalid.json()).toMatchObject({ code: "VALIDATION" });
  await page.getByRole("button", { name: "Cancel run", exact: true }).click();
  await page.getByRole("button", { name: "Keep run" }).click();
  await expect(
    summary(page).getByText("QUEUED", { exact: true }),
  ).toBeVisible();
  await page.getByRole("button", { name: "Cancel run", exact: true }).click();
  await page.getByRole("button", { name: "Confirm cancellation" }).click();
  await expect(
    summary(page).getByText("CANCELED", { exact: true }),
  ).toBeVisible();
  await page.getByLabel("Status filter").selectOption("PAUSED");
  await expect(page.getByText("No runs with this status.")).toBeVisible();
});

test("blocks an unsafe mock effect and verifies its original receipt from the UI", async ({
  page,
}) => {
  const worker = lab.startWorker();
  try {
    await page.goto(lab.address);
    const id = await createRun(
      page,
      "Verify the mock service receipt.",
      "effect-unsafe",
    );
    await expect(
      summary(page).getByText("BLOCKED", { exact: true }),
    ).toBeVisible();
    const effect = page.getByRole("region", { name: "Blocked effect" });
    await expect(
      effect.getByRole("heading", { name: "Effect outcome unknown" }),
    ).toBeVisible();
    await expect(
      timeline(page).getByRole("button", { name: /Effect outcome unknown/ }),
    ).toBeVisible();
    const run = await lab.sdk.runs.get(id);
    expect(run.effects[0]?.status).toBe("UNKNOWN");
    await capture(page, "blocked-effect");

    await effect
      .getByLabel("Audit note")
      .fill("Verified the response loss in the local test.");
    await effect
      .getByRole("button", { name: "Verify with mock service" })
      .click();
    await expect(
      summary(page).getByText("SUCCEEDED", { exact: true }),
    ).toBeVisible();
    await expect(
      timeline(page).getByRole("button", { name: /Effect resolved/ }),
    ).toBeVisible();
    expect((await lab.sdk.runs.get(id)).effects[0]).toMatchObject({
      status: "APPLIED",
      generation: 1,
    });
  } finally {
    await stopChild(worker);
  }
});

test("shows recovery after a sandbox is killed at a partial write", async ({
  page,
}) => {
  const sandboxLab = await startDebuggerLab("sandbox");
  try {
    await page.goto(sandboxLab.address);
    const id = await createRun(page, "Recover an interrupted sandbox patch.");
    const held = sandboxLab.holdWorker();
    const barrier = await atBarrier(held);
    if (!barrier.container)
      throw new Error("The sandbox did not reach the partial-write barrier.");
    await promisify(execFile)("docker", [
      "container",
      "kill",
      barrier.container,
    ]);
    sandboxLab.startWorker();
    const recovery = page.getByRole("region", {
      name: "Recovery",
      exact: true,
    });
    await expect(
      recovery.getByRole("heading", { name: "Step reclaimed" }),
    ).toBeVisible();
    await expect(recovery).toContainText("LEASE_LOST");
    await expect(
      summary(page).getByText("SUCCEEDED", { exact: true }),
    ).toBeVisible({ timeout: 30000 });
    const patch = timeline(page)
      .getByRole("heading", { name: /apply_patch/ })
      .locator("..");
    await expect(
      patch.getByRole("button", { name: /Step committed/ }),
    ).toHaveCount(1);
    expect((await sandboxLab.sdk.runs.get(id)).status).toBe("SUCCEEDED");
  } finally {
    await sandboxLab.close();
  }
});

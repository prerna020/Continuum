import { defineConfig } from "@playwright/test";

const evidence = process.env.CONTINUUM_DEMO_EVIDENCE === "1";

export default defineConfig({
  testDir: "./tests/e2e",
  ...(evidence && { outputDir: ".continuum/demo" }),
  workers: 1,
  timeout: 90000,
  expect: { timeout: 12000 },
  forbidOnly: Boolean(process.env.CI),
  use: {
    browserName: "chromium",
    trace: "off",
    video: evidence ? "on" : "off",
    viewport: { width: 1440, height: 920 },
    actionTimeout: 12000,
  },
});

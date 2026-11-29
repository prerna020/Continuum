import { buildApp } from "./app.ts";
import { getApiToken, loadApiConfig } from "./config.ts";
import { getSandboxImage } from "@continuum/contracts";
import { getRemoteSettings } from "@continuum/providers";
import { effectClient, getEffectSettings } from "@continuum/effects";

const config = loadApiConfig(process.env);
const imageDigest = getSandboxImage(process.env.SANDBOX_IMAGE);
const effects = getEffectSettings(process.env);
const app = buildApp(
  config.databaseUrl,
  { level: config.logLevel },
  getApiToken(process.env.API_AUTH_TOKEN),
  imageDigest ? { imageDigest, root: process.env.ARTIFACT_ROOT } : undefined,
  getRemoteSettings(process.env)?.config,
  effects ? effectClient(effects) : undefined,
);

async function shutdown() {
  try {
    await app.close();
  } catch (error) {
    app.log.error({ err: error }, "API shutdown failed");
    process.exitCode = 1;
  }
}

process.once("SIGINT", shutdown);
process.once("SIGTERM", shutdown);

try {
  await app.listen({ host: "127.0.0.1", port: config.port });
} catch (error) {
  app.log.fatal({ err: error }, "API startup failed");
  process.exitCode = 1;
  await shutdown();
}

import { buildApp } from "./app.ts";
import { loadApiConfig } from "./config.ts";

const config = loadApiConfig(process.env);
const app = buildApp(config.databaseUrl, { level: config.logLevel });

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

import { getDatabaseUrl } from "@continuum/db";
import { getEffectSettings } from "@continuum/effects";
import { buildMockEffects } from "./app.ts";

const settings = getEffectSettings(process.env);
if (!settings) throw new Error("Set MOCK_EFFECT_TOKEN in your ignored .env.");
const database = getDatabaseUrl(
  process.env.MOCK_EFFECT_DATABASE_URL || process.env.DATABASE_URL,
);
const app = buildMockEffects(database, settings.token);
for (const signal of ["SIGINT", "SIGTERM"] as const) {
  process.once(signal, () => {
    void app.close();
  });
}
try {
  await app.listen({ host: "127.0.0.1", port: settings.port });
  console.log(`Mock effects listening on 127.0.0.1:${settings.port}`);
} catch {
  console.error("Unable to start the local mock effect service.");
  process.exitCode = 1;
  await app.close();
}

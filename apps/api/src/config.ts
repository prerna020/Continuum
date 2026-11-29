import { getDatabaseUrl } from "@continuum/db";
import { z } from "zod";

const apiSettingsSchema = z.object({
  API_PORT: z.coerce.number().int().min(1).max(65535).default(4000),
  LOG_LEVEL: z
    .enum(["fatal", "error", "warn", "info", "debug", "trace", "silent"])
    .default("info"),
});

export function loadApiConfig(env: NodeJS.ProcessEnv) {
  const settings = apiSettingsSchema.safeParse(env);

  if (!settings.success) {
    const fields = Object.keys(z.flattenError(settings.error).fieldErrors);
    throw new Error(`Invalid API configuration: ${fields.join(", ")}.`);
  }

  return {
    databaseUrl: getDatabaseUrl(env.DATABASE_URL),
    port: settings.data.API_PORT,
    logLevel: settings.data.LOG_LEVEL,
  };
}

export function getApiToken(value: string | undefined) {
  if (
    !value ||
    value === "replace-with-generated-local-api-token" ||
    !/^[!-~]{32,256}$/.test(value)
  ) {
    throw new Error(
      "Set API_AUTH_TOKEN to a generated token with 32 to 256 printable non-whitespace characters.",
    );
  }
  return value;
}

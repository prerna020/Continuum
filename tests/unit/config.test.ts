import { describe, expect, it } from "vitest";
import { loadApiConfig } from "../../apps/api/src/config.ts";

const databaseUrl = "postgresql://127.0.0.1:5432/continuum";

describe("API configuration", () => {
  it("uses local defaults and allows explicit overrides", () => {
    expect(loadApiConfig({ DATABASE_URL: databaseUrl })).toEqual({
      databaseUrl,
      port: 4000,
      logLevel: "info",
    });

    expect(
      loadApiConfig({
        DATABASE_URL: databaseUrl,
        API_PORT: "4100",
        LOG_LEVEL: "warn",
      }),
    ).toMatchObject({ port: 4100, logLevel: "warn" });
  });

  it("requires a PostgreSQL URL and rejects an invalid API port", () => {
    expect(() => loadApiConfig({})).toThrow(/DATABASE_URL/);
    expect(() =>
      loadApiConfig({ DATABASE_URL: "https://localhost/continuum" }),
    ).toThrow(/DATABASE_URL/);
    expect(() =>
      loadApiConfig({ DATABASE_URL: databaseUrl, API_PORT: "65536" }),
    ).toThrow(/API_PORT/);
  });
});

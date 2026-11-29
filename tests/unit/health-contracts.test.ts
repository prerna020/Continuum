import { livenessSchema, readinessSchema } from "@continuum/contracts";
import { describe, expect, it } from "vitest";

describe("health contracts", () => {
  it("defines distinct liveness and readiness states", () => {
    expect(livenessSchema.parse({ status: "live" })).toEqual({
      status: "live",
    });
    expect(readinessSchema.parse({ status: "ready" })).toEqual({
      status: "ready",
    });
    expect(readinessSchema.parse({ status: "unavailable" })).toEqual({
      status: "unavailable",
    });
    expect(readinessSchema.safeParse({ status: "live" }).success).toBe(false);
  });

  it("rejects unexpected diagnostic fields", () => {
    expect(
      readinessSchema.safeParse({ status: "unavailable", details: "private" })
        .success,
    ).toBe(false);
  });
});

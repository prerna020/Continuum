import { z } from "zod";
export * from "./runs.ts";
export * from "./agent.ts";
export * from "./effects.ts";
export * from "./branches.ts";

export const livenessSchema = z.strictObject({ status: z.literal("live") });
export const readinessSchema = z.strictObject({
  status: z.enum(["ready", "unavailable"]),
});

export type Liveness = z.infer<typeof livenessSchema>;
export type Readiness = z.infer<typeof readinessSchema>;

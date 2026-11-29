import { z } from "zod";

export const effectFixtures = ["effect-idempotent", "effect-unsafe"] as const;
export const effectPolicies = ["idempotent", "unsafe"] as const;
export const maxStepAttempts = 3;
export type EffectPolicy = (typeof effectPolicies)[number];
export const effectFaultSchema = z.enum([
  "drop_after_apply",
  "drop_before_apply",
]);
export type EffectFault = z.infer<typeof effectFaultSchema>;

export const effectRequestSchema = z.strictObject({
  key: z.string().regex(/^[a-f0-9]{64}$/),
  requestHash: z.string().regex(/^[a-f0-9]{64}$/),
  generation: z.number().int().min(1).max(3),
  policy: z.enum(effectPolicies),
  fault: effectFaultSchema,
});
export type EffectRequest = z.infer<typeof effectRequestSchema>;

export const effectReceiptSchema = z.strictObject({
  id: z.uuid(),
  key: effectRequestSchema.shape.key,
  generation: effectRequestSchema.shape.generation,
});
export type EffectReceipt = z.infer<typeof effectReceiptSchema>;
export type EffectResult = { kind: "external_effect"; receipt: EffectReceipt };

export const resolveEffectSchema = z.strictObject({
  decision: z.enum(["confirm_applied", "confirm_not_applied"]),
  note: z
    .string()
    .trim()
    .min(1)
    .max(500)
    .refine(
      (value) => !value.includes("\0") && !/[\uD800-\uDFFF]/u.test(value),
    ),
});
export type EffectResolution = z.infer<typeof resolveEffectSchema>;

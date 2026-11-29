import { z } from "zod";
import { runBudgetSchema } from "./runs.ts";

export const forkSchema = z.strictObject({
  checkpointId: z.uuid(),
  instruction: z
    .string()
    .trim()
    .min(1)
    .max(2048)
    .refine((value) => !value.includes("\0") && !/[\uD800-\uDFFF]/u.test(value))
    .optional(),
  budget: runBudgetSchema,
});
export type ForkInput = z.infer<typeof forkSchema>;

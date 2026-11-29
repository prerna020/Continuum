import { z } from "zod";
import { sandboxResultSchema } from "./runs.ts";

const text = (max: number) =>
  z
    .string()
    .max(max)
    .refine(
      (value) => !value.includes("\0") && !/[\uD800-\uDFFF]/u.test(value),
    );
const identifier = z.string().regex(/^[A-Za-z0-9_-]{1,128}$/);
const files = z.enum(["calculator.mjs", "calculator.test.mjs"]);

export const agentArguments = {
  list_files: z.strictObject({}),
  read_file: z.strictObject({
    path: files,
    offset: z.number().int().min(0).max(65536),
    limit: z.number().int().min(1).max(4096),
  }),
  apply_patch: z.strictObject({
    path: z.literal("calculator.mjs"),
    before: text(2048).min(1),
    after: text(2048),
  }),
  run_tests: z.strictObject({ profile: z.literal("calculator") }),
  finish: z.strictObject({ summary: text(2048).trim().min(1) }),
};

export const agentActionSchema = z.discriminatedUnion("kind", [
  agentArguments.list_files.extend({ kind: z.literal("list_files") }),
  agentArguments.read_file.extend({ kind: z.literal("read_file") }),
  agentArguments.apply_patch.extend({ kind: z.literal("apply_patch") }),
  agentArguments.run_tests.extend({ kind: z.literal("run_tests") }),
  agentArguments.finish.extend({ kind: z.literal("finish") }),
]);
export type AgentAction = z.infer<typeof agentActionSchema>;

export const modelTurnSchema = z.strictObject({
  kind: z.literal("model"),
  text: text(2048).nullable(),
  calls: z
    .array(
      z.strictObject({ providerCallId: identifier, action: agentActionSchema }),
    )
    .min(1)
    .max(4),
  usage: z
    .strictObject({
      inputTokens: z.number().int().nonnegative().max(10000000),
      outputTokens: z.number().int().nonnegative().max(10000000),
    })
    .nullable(),
});
export type ModelTurn = z.infer<typeof modelTurnSchema>;
export type FinishResult = { kind: "finish"; summary: string };

const toolObservationSchema = z.strictObject({
  role: z.literal("tool"),
  providerCallId: identifier,
  result: z.union([
    sandboxResultSchema,
    agentArguments.finish.extend({ kind: z.literal("finish") }),
    z.strictObject({ kind: z.literal("fork_skipped") }),
  ]),
});
const userObservationSchema = z.strictObject({
  role: z.literal("user"),
  content: text(2048).min(1),
});
const assistantObservationSchema = z.strictObject({
  role: z.literal("assistant"),
  turn: modelTurnSchema,
});
export const agentStateSchema = z.strictObject({
  version: z.literal(1),
  messages: z
    .array(
      z.discriminatedUnion("role", [
        assistantObservationSchema,
        toolObservationSchema,
        userObservationSchema,
      ]),
    )
    .max(30),
  pending: z
    .array(
      z.strictObject({
        id: z.string().max(64),
        providerCallId: identifier,
        action: agentActionSchema,
      }),
    )
    .max(4),
  testsPassed: z.boolean(),
});
export type AgentState = z.infer<typeof agentStateSchema>;
export const agentContextBytes = 48 * 1024;
export const maxModelOutputTokens = 512;

export type AgentConfig =
  | { version: 1; provider: "scripted" }
  | {
      version: 1;
      provider: "openai-compatible";
      model: string;
      endpoint: string;
    };
export type ModelFailureCode =
  | "MODEL_INVALID_OUTPUT"
  | "MODEL_AUTH"
  | "MODEL_CONFIG"
  | "MODEL_TIMEOUT"
  | "MODEL_RATE_LIMIT"
  | "MODEL_UNAVAILABLE"
  | "BUDGET_EXHAUSTED";

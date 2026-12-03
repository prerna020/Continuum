import type {
  AgentConfig,
  AgentState,
  AttemptStatus,
  CreateRun,
  EffectFault,
  EffectReceipt,
  EffectRequest,
  FixtureId,
  ModelTurn,
  RunEvent,
  RunStatus,
  StepAction,
  StepResult,
} from "@continuum/contracts";

export type RunSummary = {
  runId: string;
  projectId: string;
  status: RunStatus;
  pauseRequested: boolean;
  nextStepIndex: number;
  createdAt: string;
  updatedAt: string;
  finishedAt: string | null;
  deadlineAt: string | null;
  parentRunId: string | null;
  forkCheckpointId: string | null;
  checkpointId: string | null;
  task: string;
  fixtureId: FixtureId;
  provider: CreateRun["provider"];
};
export type ListedRun = RunSummary & { recovered: boolean };
export type RunPage = { items: ListedRun[]; nextCursor: string | null };
export type CommittedStep = {
  stepId: string;
  logicalIndex: number;
  action: StepAction;
  result: StepResult;
  committedAt: string;
};
export type Attempt = {
  attemptId: string;
  stepId: string;
  logicalIndex: number;
  action: StepAction;
  fence: number;
  workerId: string;
  status: AttemptStatus;
  startedAt: string;
  endedAt: string | null;
  errorClass: string | null;
  reservedOutputTokens: number | null;
  observedUsage: ModelTurn["usage"];
};
export type ModelUsage = {
  reservedAttempts: number;
  reservedOutputTokens: number;
  observed: ModelTurn["usage"];
  uncertainAttempts: number;
};
export type RunEffect = EffectRequest & {
  id: string;
  stepId: string;
  status: "READY" | "INTENT" | "UNKNOWN" | "APPLIED";
  receipt: EffectReceipt | null;
};
export type RunDetails = RunSummary & {
  config: {
    fixtureId: FixtureId;
    provider: CreateRun["provider"];
    scriptVersion: 1;
    agent?: AgentConfig;
    effectFault?: EffectFault;
  };
  budget: { maxSteps: number; maxModelAttempts?: number; deadlineMs?: number };
  steps: CommittedStep[];
  attempts: Attempt[];
  effects: RunEffect[];
  modelUsage: ModelUsage;
};
export type AcceptedRun = {
  runId: string;
  status: "QUEUED";
  checkpointId: string | null;
};
export type CheckpointSummary = {
  checkpointId: string;
  runId: string;
  stepIndex: number;
  digest: string;
  imageDigest: string;
};
export type Checkpoint = CheckpointSummary & {
  parentCheckpointId: string | null;
  eventSeq: number;
  sizeBytes: number;
  createdAt: string;
  state: {
    schemaVersion: 1;
    scriptVersion: 1;
    nextStepIndex: number;
    agent?: AgentState;
  };
};
export type Entry = { path: string; mode: number } & (
  { type: "file"; digest: string; sizeBytes: number } | { type: "directory" }
);
export type FilePreview = Entry & {
  text: string | null;
  reason: "directory" | "size_limit" | "binary" | null;
};
export type Replay = {
  runId: string;
  parentRunId: string | null;
  forkCheckpointId: string | null;
  checkpoint: Checkpoint | null;
  events: RunEvent[];
  cursor: number;
  steps: CommittedStep[];
};
export type FileChange = {
  path: string;
  change: "added" | "removed" | "modified";
  before: Entry | null;
  after: Entry | null;
  lines: Array<{ kind: "context" | "added" | "removed"; text: string }> | null;
};
export type CompareSide = Pick<
  RunSummary,
  "runId" | "status" | "parentRunId" | "forkCheckpointId"
> & {
  checkpoint: CheckpointSummary;
  changesFromBase: FileChange[];
  durationMs: number;
  modelUsage: ModelUsage;
  tools: Array<{
    logicalIndex: number;
    action: StepAction;
    result:
      | Exclude<StepResult, ModelTurn | { count: number }>
      | {
          kind: "run_tests";
          exitCode: number | null;
          timedOut: boolean;
          stdoutTruncated: boolean;
          stderrTruncated: boolean;
        };
  }>;
};
export type Comparison = {
  base: CheckpointSummary;
  left: CompareSide;
  right: CompareSide;
  changes: FileChange[];
};
export type CheckpointComparison = {
  base: CheckpointSummary;
  left: CheckpointSummary;
  right: CheckpointSummary;
  changes: FileChange[];
};

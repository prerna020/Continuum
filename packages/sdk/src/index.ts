import type {
  CreateRun,
  EffectResolution,
  ForkInput,
  Readiness,
  RunEvent,
  RunStatus,
} from "@continuum/contracts";
import type {
  AcceptedRun,
  Checkpoint,
  CheckpointComparison,
  CheckpointSummary,
  Comparison,
  Entry,
  FilePreview,
  Replay,
  RunDetails,
  RunPage,
  RunSummary,
} from "./types.ts";

export type * from "./types.ts";
export type {
  EffectResolution,
  RunEvent,
  RunStatus,
} from "@continuum/contracts";
export type RunInput = Omit<CreateRun, "budget"> & {
  budget?: Partial<CreateRun["budget"]>;
};
export type ForkRequest = Omit<ForkInput, "budget"> & {
  budget?: Partial<ForkInput["budget"]>;
};

type ReadOptions = { signal?: AbortSignal };
type CursorOptions = ReadOptions & { after?: number; limit?: number };
type WriteOptions = ReadOptions & { idempotencyKey: string };

export class ContinuumError extends Error {
  readonly status: number;
  readonly code: string;
  readonly requestId?: string;

  constructor(
    status: number,
    code: string,
    message: string,
    requestId?: string,
  ) {
    super(message);
    this.name = "ContinuumError";
    this.status = status;
    this.code = code;
    this.requestId = requestId;
  }
}

const runPath = (id: string) => "/v1/runs/" + encodeURIComponent(id);
const checkpointPath = (id: string) =>
  "/v1/checkpoints/" + encodeURIComponent(id);

export class ContinuumClient {
  private readonly baseUrl: string;
  private readonly token?: string;
  private readonly transport: typeof fetch;

  constructor(options: {
    baseUrl: string;
    token?: string;
    fetch?: typeof fetch;
  }) {
    this.baseUrl = options.baseUrl.replace(/\/+$/, "");
    this.token = options.token;
    this.transport = options.fetch ?? globalThis.fetch.bind(globalThis);
  }

  private url(
    path: string,
    query: Record<string, string | number | undefined> = {},
  ) {
    const search = new URLSearchParams();
    for (const [name, value] of Object.entries(query)) {
      if (value !== undefined) search.set(name, String(value));
    }
    return this.baseUrl + path + (search.size ? "?" + search.toString() : "");
  }

  private async request<T>(
    url: string,
    signal?: AbortSignal,
    method = "GET",
    data?: unknown,
    key?: string,
  ): Promise<T> {
    const headers = new Headers({ Accept: "application/json" });
    if (this.token) headers.set("Authorization", "Bearer " + this.token);
    if (method === "POST") headers.set("X-Continuum-Request", "1");
    if (key !== undefined) headers.set("Idempotency-Key", key);
    if (data !== undefined) headers.set("Content-Type", "application/json");
    const response = await this.transport(url, {
      method,
      headers,
      signal,
      cache: "no-store",
      redirect: "error",
      body: data === undefined ? undefined : JSON.stringify(data),
    });
    if (response.ok) return response.json() as Promise<T>;
    const error: Record<string, unknown> | null = await response
      .json()
      .catch(() => null);
    throw new ContinuumError(
      response.status,
      typeof error?.code === "string" ? error.code : "HTTP_ERROR",
      typeof error?.message === "string"
        ? error.message
        : "The API returned HTTP " + response.status + ".",
      typeof error?.requestId === "string" ? error.requestId : undefined,
    );
  }

  private control(
    id: string,
    action: "pause" | "resume" | "cancel",
    options?: ReadOptions,
  ) {
    return this.request<
      Pick<RunSummary, "runId" | "status" | "pauseRequested">
    >(this.url(runPath(id) + "/" + action), options?.signal, "POST");
  }

  ready(options?: ReadOptions) {
    return this.request<Readiness>(this.url("/health/ready"), options?.signal);
  }

  private eventPage(id: string, { signal, ...query }: CursorOptions = {}) {
    return this.request<{ items: RunEvent[]; cursor: number }>(
      this.url(runPath(id) + "/events", query),
      signal,
    );
  }

  private async *iterateEvents(
    id: string,
    { signal, after = 0, limit = 100 }: CursorOptions = {},
  ) {
    let cursor = after;
    while (true) {
      const page = await this.eventPage(id, { signal, after: cursor, limit });
      yield* page.items;
      if (page.items.length < limit || page.cursor <= cursor) return;
      cursor = page.cursor;
    }
  }

  readonly runs = {
    list: ({
      signal,
      ...query
    }: ReadOptions & {
      status?: RunStatus;
      cursor?: string;
      limit?: number;
    } = {}) => this.request<RunPage>(this.url("/v1/runs", query), signal),
    create: (input: RunInput, { signal, idempotencyKey }: WriteOptions) =>
      this.request<AcceptedRun>(
        this.url("/v1/runs"),
        signal,
        "POST",
        input,
        idempotencyKey,
      ),
    get: (id: string, options?: ReadOptions) =>
      this.request<RunDetails>(this.url(runPath(id)), options?.signal),
    eventPage: (id: string, options?: CursorOptions) =>
      this.eventPage(id, options),
    events: (id: string, options?: CursorOptions) =>
      this.iterateEvents(id, options),
    streamUrl: (id: string, after?: number) =>
      this.url(runPath(id) + "/stream", { after }),
    checkpoints: (id: string, options?: ReadOptions) =>
      this.request<{ items: Checkpoint[] }>(
        this.url(runPath(id) + "/checkpoints"),
        options?.signal,
      ),
    replay: (
      id: string,
      { signal, ...query }: CursorOptions & { checkpointId?: string } = {},
    ) => this.request<Replay>(this.url(runPath(id) + "/replay", query), signal),
    compare: (id: string, otherRunId: string, options?: ReadOptions) =>
      this.request<Comparison>(
        this.url(runPath(id) + "/compare", { otherRunId }),
        options?.signal,
      ),
    fork: (
      id: string,
      input: ForkRequest,
      { signal, idempotencyKey }: WriteOptions,
    ) =>
      this.request<AcceptedRun>(
        this.url(runPath(id) + "/fork"),
        signal,
        "POST",
        input,
        idempotencyKey,
      ),
    pause: (id: string, options?: ReadOptions) =>
      this.control(id, "pause", options),
    resume: (id: string, options?: ReadOptions) =>
      this.control(id, "resume", options),
    cancel: (id: string, options?: ReadOptions) =>
      this.control(id, "cancel", options),
    resolveEffect: (
      id: string,
      effectId: string,
      input: EffectResolution,
      options?: ReadOptions,
    ) =>
      this.request<{ runId: string; status: RunStatus; effectId: string }>(
        this.url(
          runPath(id) + "/effects/" + encodeURIComponent(effectId) + "/resolve",
        ),
        options?.signal,
        "POST",
        input,
      ),
  };

  readonly checkpoints = {
    compare: (id: string, otherCheckpointId: string, options?: ReadOptions) =>
      this.request<CheckpointComparison>(
        this.url(checkpointPath(id) + "/compare", { otherCheckpointId }),
        options?.signal,
      ),
    files: (id: string, options?: ReadOptions) =>
      this.request<{ checkpoint: CheckpointSummary; items: Entry[] }>(
        this.url(checkpointPath(id) + "/files"),
        options?.signal,
      ),
    file: (id: string, path: string, options?: ReadOptions) =>
      this.request<FilePreview>(
        this.url(checkpointPath(id) + "/file", { path }),
        options?.signal,
      ),
  };
}

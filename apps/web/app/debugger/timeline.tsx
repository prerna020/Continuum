import type { Checkpoint, RunDetails, RunEvent } from "@continuum/sdk";
import { clockTime, duration, elapsed, shortId } from "./data";
import { Empty, Json, Value } from "./presentation";

const eventLabel: Record<RunEvent["type"], string> = {
  "run.created": "Run created",
  "run.started": "Run started",
  "attempt.claimed": "Attempt claimed",
  "step.committed": "Step committed",
  "attempt.expired": "Attempt expired",
  "recovery.scheduled": "Recovery scheduled",
  "run.pause_requested": "Pause requested",
  "run.paused": "Run paused",
  "run.resumed": "Run resumed",
  "run.canceled": "Run canceled",
  "run.succeeded": "Run succeeded",
  "run.failed": "Run failed",
  "attempt.failed": "Attempt failed",
  "checkpoint.committed": "Checkpoint committed",
  "model.requested": "Model request reserved",
  "model.completed": "Model output committed",
  "tool.intent_recorded": "Tool intent recorded",
  "tool.completed": "Tool completed",
  "effect.intent_recorded": "Effect intent recorded",
  "effect.unknown": "Effect outcome unknown",
  "effect.resolved": "Effect resolved",
  "run.forked": "Run forked",
};

function groupConsecutive(
  events: RunEvent[],
  keyOf: (event: RunEvent) => string,
) {
  const groups: Array<{ key: string; start: number; events: RunEvent[] }> = [];
  for (const event of events) {
    const key = keyOf(event);
    const group = groups.at(-1);
    if (group?.key === key) group.events.push(event);
    else groups.push({ key, start: event.seq, events: [event] });
  }
  return groups;
}

export function Timeline({
  events,
  run,
  active,
  select,
}: {
  events: RunEvent[];
  run: RunDetails;
  active?: number;
  select: (seq: number) => void;
}) {
  const groups = groupConsecutive(
    events,
    (event) =>
      event.stepId ??
      (event.type === "checkpoint.committed" ? "initial" : "run"),
  );
  const steps = new Map(
    [...run.steps, ...run.attempts].map((step) => [step.stepId, step]),
  );
  return (
    <section className="panel timeline" aria-label="Timeline">
      <div className="panel-heading">
        <h2>Timeline</h2>
        <span>{events.length} events</span>
      </div>
      {!events.length && <Empty>Waiting for persisted events.</Empty>}
      {groups.map((group) => {
        const step = steps.get(group.key);
        const title = step
          ? "Step " + step.logicalIndex + " · " + step.action
          : group.key === "run"
            ? "Run lifecycle"
            : group.key === "initial"
              ? "Initial checkpoint"
              : "Step " + shortId(group.key);
        const attempts = groupConsecutive(
          group.events,
          (event) => event.attemptId ?? "",
        );
        return (
          <section key={group.start} className="step-group">
            <h3>{title}</h3>
            {attempts.map((attempt) => (
              <div key={attempt.start} className="attempt-group">
                {attempt.key && (
                  <h4>
                    Attempt{" "}
                    <code title={attempt.key}>{shortId(attempt.key)}</code>
                  </h4>
                )}
                {attempt.events.map((event) => (
                  <button
                    type="button"
                    key={event.seq}
                    data-sequence={event.seq}
                    className="event-row"
                    aria-pressed={event.seq === active}
                    onClick={() => select(event.seq)}
                  >
                    <span className="event-seq">#{event.seq}</span>
                    <span>
                      {eventLabel[event.type] ?? event.type}
                      {typeof event.payload.code === "string" && (
                        <small> {event.payload.code}</small>
                      )}
                    </span>
                    <time dateTime={new Date(event.timestamp).toISOString()}>
                      {clockTime(event.timestamp)}
                    </time>
                  </button>
                ))}
              </div>
            ))}
          </section>
        );
      })}
    </section>
  );
}

export function Inspector({
  event,
  run,
  checkpoints,
}: {
  event?: RunEvent;
  run: RunDetails;
  checkpoints: Checkpoint[];
}) {
  const step = run.steps.find((item) => item.stepId === event?.stepId);
  const attempt = run.attempts.find(
    (item) => item.attemptId === event?.attemptId,
  );
  const checkpoint = checkpoints.find((item) => item.eventSeq === event?.seq);
  const location = attempt ?? step;
  const previous = location
    ? checkpoints.find((item) => item.stepIndex === location.logicalIndex - 1)
    : undefined;
  const action = location?.action;
  const result = step?.result;
  // A failed attempt may belong to a step later committed by a different attempt.
  const accepted = !event?.attemptId || attempt?.status === "COMMITTED";
  const ownResult = accepted ? result : undefined;
  const recovery = event?.type === "recovery.scheduled";
  const currentAction = previous?.state.agent?.pending[0]?.action;

  return (
    <section className="panel inspector" aria-label="Inspector">
      <div className="panel-heading">
        <h2>Inspector</h2>
        {event && <code>#{event.seq}</code>}
      </div>
      {!event ? (
        <Empty>Select an event to inspect.</Empty>
      ) : (
        <div className="stack panel-body">
          <h3>{eventLabel[event.type] ?? event.type}</h3>
          <dl className="values compact">
            {attempt && (
              <>
                <Value label="Attempt">{attempt.status}</Value>
                <Value label="Fence">{attempt.fence}</Value>
                {attempt.endedAt && (
                  <Value label="Attempt elapsed">
                    {duration(elapsed(attempt.startedAt, attempt.endedAt))}
                  </Value>
                )}
                {attempt.errorClass && (
                  <Value label="Reason">{attempt.errorClass}</Value>
                )}
              </>
            )}
            {checkpoint && (
              <Value label="SHA-256">
                <code title={checkpoint.digest}>{checkpoint.digest}</code>
              </Value>
            )}
            {recovery && typeof event.payload.retryMs === "number" && (
              <Value label="Retry backoff">
                {duration(event.payload.retryMs)}
              </Value>
            )}
          </dl>
          {action === "model" && (
            <section className="stack">
              <h4>Observable model input</h4>
              <Json
                value={{
                  task: run.task,
                  provider: run.provider,
                  model:
                    run.config.agent?.provider === "openai-compatible"
                      ? run.config.agent.model
                      : undefined,
                  observations: previous?.state.agent?.messages ?? [],
                }}
              />
            </section>
          )}
          {action && action !== "model" && currentAction?.kind === action && (
            <section className="stack">
              <h4>Tool arguments</h4>
              <Json value={currentAction} />
            </section>
          )}
          {ownResult && (
            <section className="stack">
              <h4>
                {action === "model"
                  ? "Committed model output"
                  : "Committed result"}
              </h4>
              {"kind" in ownResult && ownResult.kind === "run_tests" ? (
                <>
                  <p>
                    Exit code {ownResult.exitCode ?? "unknown"}
                    {ownResult.timedOut ? " · Timed out" : ""}
                  </p>
                  <h4>
                    Stdout{ownResult.stdoutTruncated ? " (truncated)" : ""}
                  </h4>
                  <pre className="code">{ownResult.stdout || "No output"}</pre>
                  <h4>
                    Stderr{ownResult.stderrTruncated ? " (truncated)" : ""}
                  </h4>
                  <pre className="code">{ownResult.stderr || "No output"}</pre>
                </>
              ) : (
                <Json value={ownResult} />
              )}
            </section>
          )}
          <details open>
            <summary>Event JSON</summary>
            <Json value={event} />
          </details>
        </div>
      )}
    </section>
  );
}

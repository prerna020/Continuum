"use client";

import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type FormEvent,
} from "react";
import {
  fixtureIds,
  localProjectId,
  runStatuses,
  terminalStatuses,
  type FixtureId,
} from "@continuum/contracts";
import type {
  ListedRun,
  RunDetails,
  RunInput,
  RunStatus,
  EffectResolution,
} from "@continuum/sdk";
import { Button } from "../ui/button";
import {
  client,
  dateTime,
  duration,
  elapsed,
  errorText,
  shortId,
  useEventStream,
  useResource,
} from "./data";
import { Empty, Problem, Status, Usage, Value } from "./presentation";
import { Inspector, Timeline } from "./timeline";
import { Branches, Checkpoints } from "./workspace";

const fixtures: Record<FixtureId, string> = {
  "broken-calculator": "Broken calculator",
  "text-analysis": "Text analysis",
  "effect-idempotent": "Idempotent mock effect",
  "effect-unsafe": "Unsafe mock effect",
};

function CreateRun({
  close,
  created,
}: {
  close: () => void;
  created: (id: string) => void;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const request = useRef<{ body: string; key: string } | null>(null);
  const [fixture, setFixture] = useState<FixtureId>("broken-calculator");
  const [provider, setProvider] = useState<RunInput["provider"]>("scripted");
  const [task, setTask] = useState(
    "Repair the calculator and make its tests pass.",
  );
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  useEffect(() => {
    dialog.current?.showModal();
  }, []);
  async function submit(event: FormEvent) {
    event.preventDefault();
    const input = {
      projectId: localProjectId,
      fixtureId: fixture,
      provider,
      task: task.trim(),
    };
    if (!input.task) {
      setError("Enter a task.");
      return;
    }
    const body = JSON.stringify(input);
    if (request.current?.body !== body)
      request.current = { body, key: crypto.randomUUID() };
    setBusy(true);
    setError("");
    try {
      const accepted = await client.runs.create(input, {
        idempotencyKey: request.current.key,
      });
      created(accepted.runId);
    } catch (error) {
      setError(errorText(error));
    } finally {
      setBusy(false);
    }
  }
  return (
    <dialog
      ref={dialog}
      className="run-dialog"
      onCancel={(e) => {
        e.preventDefault();
        if (!busy) close();
      }}
      aria-labelledby="create-title"
    >
      <form className="stack" onSubmit={submit}>
        <div className="form-heading">
          <h2 id="create-title">New run</h2>
          <Button
            variant="ghost"
            aria-label="Close new run"
            disabled={busy}
            onClick={close}
          >
            ×
          </Button>
        </div>
        <label>
          Fixture
          <select
            value={fixture}
            onChange={(event) => {
              const value = event.target.value as FixtureId;
              setFixture(value);
              if (value !== "broken-calculator") setProvider("scripted");
            }}
          >
            {fixtureIds.map((id) => (
              <option key={id} value={id}>
                {fixtures[id]}
              </option>
            ))}
          </select>
        </label>
        <label>
          Provider
          <select
            value={provider}
            onChange={(event) =>
              setProvider(event.target.value as RunInput["provider"])
            }
          >
            <option value="scripted">Scripted · free, local</option>
            {fixture === "broken-calculator" && (
              <option value="openai-compatible">
                OpenAI-compatible · server configured
              </option>
            )}
          </select>
        </label>
        {provider === "openai-compatible" && (
          <p className="muted">
            Uses the model and credentials configured on the API and worker.
            Your provider may charge for requests.
          </p>
        )}
        {fixture.startsWith("effect-") && (
          <p className="muted">
            The local mock ledger drops the response after recording the effect.
          </p>
        )}
        <label>
          Task
          <textarea
            required
            maxLength={4096}
            rows={3}
            value={task}
            onChange={(event) => setTask(event.target.value)}
          />
        </label>
        <Problem message={error} />
        <div className="actions justify-end">
          <Button disabled={busy} onClick={close}>
            Close
          </Button>
          <Button variant="primary" type="submit" disabled={busy}>
            {busy ? "Submitting…" : "Create run"}
          </Button>
        </div>
      </form>
    </dialog>
  );
}

function BlockedEffect({
  run,
  refresh,
}: {
  run: RunDetails;
  refresh: () => void;
}) {
  const effect = run.effects.find((item) => item.status === "UNKNOWN");
  const [decision, setDecision] =
    useState<EffectResolution["decision"]>("confirm_applied");
  const [note, setNote] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  if (run.status !== "BLOCKED" || !effect) return null;
  const effectId = effect.id;

  async function resolve(event: FormEvent) {
    event.preventDefault();
    if (!note.trim()) {
      setError("Enter an audit note.");
      return;
    }
    setBusy(true);
    setError("");
    try {
      await client.runs.resolveEffect(run.runId, effectId, { decision, note });
      refresh();
    } catch (error) {
      setError(errorText(error));
    } finally {
      setBusy(false);
    }
  }

  return (
    <section className="blocked stack" aria-label="Blocked effect">
      <h2>Effect outcome unknown</h2>
      <p>
        The unsafe mock request may have applied. Execution is blocked until the
        service ledger verifies the outcome.
      </p>
      <form className="stack" onSubmit={resolve}>
        <label>
          Expected outcome
          <select
            value={decision}
            onChange={(event) =>
              setDecision(event.target.value as EffectResolution["decision"])
            }
          >
            <option value="confirm_applied">Applied · verify receipt</option>
            <option value="confirm_not_applied">
              Not applied · verify and seal
            </option>
          </select>
        </label>
        <label>
          Audit note
          <input
            value={note}
            onChange={(event) => setNote(event.target.value)}
            required
            maxLength={500}
          />
        </label>
        <Problem message={error} />
        <Button type="submit" disabled={busy}>
          {busy ? "Verifying…" : "Verify with mock service"}
        </Button>
      </form>
    </section>
  );
}

function RunDebugger({
  id,
  runs,
  openRun,
  refreshRuns,
  tick,
}: {
  id: string;
  runs: ListedRun[];
  openRun: (id: string) => void;
  refreshRuns: () => void;
  tick: number;
}) {
  const [reconnect, setReconnect] = useState(0);
  const [revision, setRevision] = useState(0);
  const [view, setView] = useState<"Timeline" | "Checkpoints" | "Branches">(
    "Timeline",
  );
  const [eventSeq, setEventSeq] = useState<number>();
  const [error, setError] = useState("");
  const [working, setWorking] = useState("");
  const [confirmCancel, setConfirmCancel] = useState(false);
  const { events, connection } = useEventStream(id, reconnect);
  const latestSequence = events.at(-1)?.seq ?? 0;
  useEffect(() => {
    if (latestSequence) refreshRuns();
  }, [latestSequence, refreshRuns]);
  const { data: run, error: runError } = useResource(
    id,
    (signal) => client.runs.get(id, { signal }),
    latestSequence + revision + tick,
  );
  const { data: checkpoints, error: checkpointError } = useResource(
    id,
    (signal) => client.runs.checkpoints(id, { signal }),
    latestSequence + tick,
  );
  const selected = events.find((event) => event.seq === eventSeq);
  const expired = events.findLast((event) => event.type === "attempt.expired");
  const replacement =
    expired &&
    events.find(
      (event) =>
        event.seq > expired.seq &&
        event.stepId === expired.stepId &&
        event.type === "attempt.claimed",
    );
  const recoverFrom =
    expired &&
    checkpoints?.items.findLast((item) => item.eventSeq < expired.seq);

  function refresh() {
    setRevision((number) => number + 1);
    refreshRuns();
  }

  async function control(action: "pause" | "resume" | "cancel") {
    setWorking(action);
    setError("");
    try {
      await client.runs[action](id);
      setConfirmCancel(false);
      refresh();
    } catch (error) {
      setError(errorText(error));
    } finally {
      setWorking("");
    }
  }

  return (
    <main className="run-main" aria-label="Run debugger">
      <div className="run-toolbar">
        <div className="breadcrumbs">
          Runs <span aria-hidden="true">/</span>{" "}
          <code title={id}>{shortId(id)}</code>
        </div>
        <div className="actions">
          <span
            className="connection"
            data-connection={connection}
            role="status"
          >
            <i aria-hidden="true" />
            {connection === "Live" ? "Live events" : connection}
          </span>
          <Button
            variant="ghost"
            onClick={() => setReconnect((number) => number + 1)}
          >
            Reconnect
          </Button>
        </div>
      </div>
      <Problem message={runError} />
      {!run && !runError && <Empty>Loading run…</Empty>}
      {run && (
        <>
          <section className="run-header" aria-label="Run summary">
            <div className="run-title">
              <div className="stack">
                <div className="actions">
                  <Status status={run.status} />
                  {run.pauseRequested && (
                    <span className="badge">Pause requested</span>
                  )}
                  {run.parentRunId && <span className="badge">Branch</span>}
                </div>
                <h1>{run.task}</h1>
                <p className="muted">
                  {fixtures[run.fixtureId]} <span className="separator">/</span>{" "}
                  {run.provider}
                </p>
              </div>
              {!terminalStatuses.some((status) => status === run.status) && (
                <div className="actions run-controls">
                  {run.status === "PAUSED" ? (
                    <Button
                      disabled={!!working}
                      onClick={() => void control("resume")}
                    >
                      Resume
                    </Button>
                  ) : (
                    run.status !== "BLOCKED" && (
                      <Button
                        disabled={!!working || run.pauseRequested}
                        onClick={() => void control("pause")}
                      >
                        Pause
                      </Button>
                    )
                  )}
                  <Button
                    variant="danger"
                    disabled={!!working}
                    aria-expanded={confirmCancel}
                    onClick={() => setConfirmCancel(!confirmCancel)}
                  >
                    Cancel run
                  </Button>
                </div>
              )}
            </div>
            {confirmCancel &&
              !terminalStatuses.some((status) => status === run.status) && (
                <div className="actions inline-form">
                  <span>Cancel this run and stop further execution?</span>
                  <Button
                    onClick={() => setConfirmCancel(false)}
                    disabled={!!working}
                  >
                    Keep run
                  </Button>
                  <Button
                    variant="danger"
                    onClick={() => void control("cancel")}
                    disabled={!!working}
                  >
                    Confirm cancellation
                  </Button>
                </div>
              )}
            <Problem message={error} />
            <dl className="values summary-values">
              <Value label="Committed steps">
                {run.steps.length} / {run.budget.maxSteps}
              </Value>
              <Value label="Checkpoint">
                {run.checkpointId ? (
                  <button
                    type="button"
                    className="text-link"
                    title={run.checkpointId}
                    onClick={() => setView("Checkpoints")}
                  >
                    {shortId(run.checkpointId)}
                  </button>
                ) : (
                  "None"
                )}
              </Value>
              <Value label="Elapsed">
                {duration(elapsed(run.createdAt, run.finishedAt ?? Date.now()))}
              </Value>
              <Usage
                model={run.modelUsage}
                limit={run.budget.maxModelAttempts}
              />
              {run.deadlineAt && (
                <Value label="Deadline">{dateTime(run.deadlineAt)}</Value>
              )}
            </dl>
          </section>
          {expired && (
            <section className="recovery" aria-label="Recovery">
              <h2>{replacement ? "Step reclaimed" : "Attempt expired"}</h2>
              <p>
                <code>{shortId(expired.attemptId ?? "")}</code> ·{" "}
                {String(expired.payload.code ?? "Expiry recorded")}
                {replacement && (
                  <>
                    {" "}
                    → <code>
                      {shortId(replacement.attemptId ?? "")}
                    </code> after{" "}
                    {duration(
                      elapsed(expired.timestamp, replacement.timestamp),
                    )}
                  </>
                )}
                {recoverFrom && (
                  <>
                    {" "}
                    · checkpoint{" "}
                    <code title={recoverFrom.digest}>
                      {shortId(recoverFrom.digest)}
                    </code>
                  </>
                )}
              </p>
            </section>
          )}
          <BlockedEffect run={run} refresh={refresh} />
          <nav className="views" aria-label="Debugger views">
            {(["Timeline", "Checkpoints", "Branches"] as const).map((item) => (
              <button
                type="button"
                key={item}
                aria-current={item === view ? "page" : undefined}
                onClick={() => setView(item)}
              >
                {item}
              </button>
            ))}
          </nav>
          <div className="view-content">
            {view === "Timeline" && (
              <div className="timeline-grid">
                <Timeline
                  events={events}
                  run={run}
                  active={eventSeq}
                  select={setEventSeq}
                />
                <Inspector
                  event={selected}
                  run={run}
                  checkpoints={checkpoints?.items ?? []}
                />
              </div>
            )}
            {view === "Checkpoints" && (
              <Checkpoints
                run={run}
                checkpoints={checkpoints?.items ?? null}
                error={checkpointError}
                openRun={openRun}
              />
            )}
            {view === "Branches" && (
              <Branches run={run} runs={runs} openRun={openRun} />
            )}
          </div>
        </>
      )}
    </main>
  );
}

export default function Dashboard() {
  const [selected, setSelected] = useState("");
  const [showCreate, setShowCreate] = useState(false);
  const [filter, setFilter] = useState<RunStatus | "">("");
  const [loadedPages, setLoadedPages] = useState<ListedRun[]>([]);
  const [pageCursor, setPageCursor] = useState<string | null>();
  const [pageBusy, setPageBusy] = useState(false);
  const [pageError, setPageError] = useState("");
  const [tick, setTick] = useState(0);
  const [revision, setRevision] = useState(0);
  const filterEpoch = useRef(0);
  const list = useResource(
    filter || "all",
    (signal) => client.runs.list({ signal, status: filter || undefined }),
    tick + revision,
  );
  const api = useResource("ready", (signal) => client.ready({ signal }), tick);
  const newest = new Set(list.data?.items.map((item) => item.runId));
  const all = [
    ...(list.data?.items ?? []),
    ...loadedPages.filter((item) => !newest.has(item.runId)),
  ];
  const current = selected || all[0]?.runId || "";
  const more = pageCursor === undefined ? list.data?.nextCursor : pageCursor;

  const refresh = useCallback(() => setRevision((value) => value + 1), []);

  useEffect(() => {
    const readLocation = () =>
      setSelected(new URL(window.location.href).searchParams.get("run") ?? "");
    readLocation();
    window.addEventListener("popstate", readLocation);
    const timer = setInterval(() => setTick((value) => value + 1), 4000);
    return () => {
      clearInterval(timer);
      window.removeEventListener("popstate", readLocation);
    };
  }, []);

  function openRun(id: string) {
    const url = new URL(window.location.href);
    if (url.searchParams.get("run") !== id) {
      url.searchParams.set("run", id);
      window.history.pushState(null, "", url);
    }
    setSelected(id);
  }

  function changeFilter(value: RunStatus | "") {
    filterEpoch.current++;
    setFilter(value);
    setLoadedPages([]);
    setPageCursor(undefined);
    setPageBusy(false);
    setPageError("");
  }

  async function loadMore() {
    if (!more || pageBusy) return;
    const epoch = filterEpoch.current;
    setPageBusy(true);
    setPageError("");
    try {
      const page = await client.runs.list({
        cursor: more,
        status: filter || undefined,
      });
      if (filterEpoch.current === epoch) {
        setLoadedPages((items) => [...items, ...page.items]);
        setPageCursor(page.nextCursor);
      }
    } catch (error) {
      if (filterEpoch.current === epoch) setPageError(errorText(error));
    } finally {
      if (filterEpoch.current === epoch) setPageBusy(false);
    }
  }

  return (
    <div className="debugger">
      <header className="app-bar">
        <div className="brand">
          <span className="brand-mark" aria-hidden="true">
            ∥
          </span>
          <strong>Continuum</strong>
          <span className="brand-divider" />
          <span>Run debugger</span>
        </div>
        <span
          className="connection"
          data-connection={
            api.error ? "Disconnected" : api.data ? "Live" : "Connecting"
          }
          role="status"
        >
          <i aria-hidden="true" />
          {api.error
            ? "API unavailable"
            : api.data
              ? "API ready"
              : "Checking API"}
        </span>
      </header>
      <div className="dashboard-grid">
        <aside className="run-rail" aria-label="Runs">
          <div className="rail-heading">
            <h2>Runs</h2>
            <Button variant="primary" onClick={() => setShowCreate(true)}>
              + New run
            </Button>
          </div>
          <div className="rail-meta">
            <label>
              Status filter
              <select
                value={filter}
                onChange={(event) =>
                  changeFilter(event.target.value as RunStatus | "")
                }
              >
                <option value="">All statuses</option>
                {runStatuses.map((status) => (
                  <option key={status} value={status}>
                    {status}
                  </option>
                ))}
              </select>
            </label>
            {list.data && (
              <p className="muted list-count">
                {all.length} shown <span aria-hidden="true">·</span>{" "}
                {all.filter((item) => item.recovered).length} with recovery
              </p>
            )}
          </div>
          <Problem message={list.error || pageError} />
          {!list.data && !list.error && <Empty>Loading runs…</Empty>}
          {list.data && all.length === 0 && (
            <Empty>
              {filter ? "No runs with this status." : "No runs yet."}
            </Empty>
          )}
          <nav className="run-list" aria-label="Recent runs">
            {all.map((item) => (
              <button
                type="button"
                className="run-card"
                key={item.runId}
                aria-current={item.runId === current ? "true" : undefined}
                onClick={() => openRun(item.runId)}
              >
                <span className="run-card-top">
                  <Status status={item.status} />
                  <code>{shortId(item.runId)}</code>
                </span>
                <strong title={item.task}>{item.task}</strong>
                <span className="run-card-meta">
                  <span title={"Latest activity " + dateTime(item.updatedAt)}>
                    {dateTime(item.updatedAt)}
                  </span>
                  {item.recovered && <span className="badge">Recovery</span>}
                  {item.parentRunId && <span className="badge">Branch</span>}
                </span>
              </button>
            ))}
          </nav>
          {more && (
            <Button
              className="load-more"
              disabled={pageBusy}
              onClick={() => void loadMore()}
            >
              {pageBusy ? "Loading…" : "Load older runs"}
            </Button>
          )}
        </aside>
        {current ? (
          <RunDebugger
            key={current}
            id={current}
            runs={all}
            openRun={openRun}
            refreshRuns={refresh}
            tick={tick}
          />
        ) : (
          <main className="no-run">
            <span className="empty-symbol" aria-hidden="true">
              ↳
            </span>
            <h1>
              {list.error
                ? "Run history unavailable"
                : list.data
                  ? "Select a run to debug"
                  : "Loading run history"}
            </h1>
            {list.data && !filter && (
              <Button variant="primary" onClick={() => setShowCreate(true)}>
                Create a run
              </Button>
            )}
          </main>
        )}
      </div>
      {showCreate && (
        <CreateRun
          close={() => setShowCreate(false)}
          created={(id) => {
            changeFilter("");
            setShowCreate(false);
            openRun(id);
            refresh();
          }}
        />
      )}
    </div>
  );
}

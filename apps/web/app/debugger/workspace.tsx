import { useRef, useState, type FormEvent } from "react";
import type {
  Checkpoint,
  CompareSide,
  Entry,
  FileChange,
  FilePreview,
  ListedRun,
  Replay,
  RunDetails,
  RunSummary,
} from "@continuum/sdk";
import { Button } from "../ui/button";
import { client, duration, errorText, shortId, useResource } from "./data";
import { Empty, Json, Problem, Status, Usage, Value } from "./presentation";

function FileTree({
  entries,
  filter,
  path,
  select,
}: {
  entries: Entry[];
  filter: string;
  path: string;
  select: (path: string) => void;
}) {
  const byDirectory = new Map<string, Entry[]>();
  for (const entry of entries) {
    const parent = entry.path.slice(0, entry.path.lastIndexOf("/") + 1);
    const siblings = byDirectory.get(parent);
    if (siblings) siblings.push(entry);
    else byDirectory.set(parent, [entry]);
  }

  const query = filter.trim().toLowerCase();
  function list(parent: string): React.ReactNode {
    const items = (byDirectory.get(parent) ?? []).flatMap((entry) => {
      const label = entry.path.slice(parent.length);
      const children = entry.type === "directory" && list(entry.path + "/");
      if (!children && !entry.path.toLowerCase().includes(query)) return [];
      return (
        <li key={entry.path}>
          {entry.type === "directory" ? (
            <details key={query} open>
              <summary>{label}/</summary>
              {children}
            </details>
          ) : (
            <button
              type="button"
              title={entry.path}
              aria-pressed={entry.path === path}
              onClick={() => select(entry.path)}
            >
              {label}
            </button>
          )}
        </li>
      );
    });
    return items.length ? <ul className="file-tree">{items}</ul> : null;
  }

  return (
    list("") ?? <Empty>{query ? "No matching paths." : "No files."}</Empty>
  );
}

function Preview({ id, path }: { id: string; path: string }) {
  const { data, error } = useResource<FilePreview>(
    path ? id + "/" + path : "",
    (signal) => client.checkpoints.file(id, path, { signal }),
  );
  if (!path) return <Empty>Select a file.</Empty>;
  return (
    <section className="stack">
      <h3>
        <code>{path}</code>
      </h3>
      <Problem message={error} />
      {!data && !error && <Empty>Loading file…</Empty>}
      {data?.type === "file" && (
        <dl className="values compact">
          <Value label="Size">{data.sizeBytes} bytes</Value>
          <Value label="File SHA-256">
            <code>{data.digest}</code>
          </Value>
        </dl>
      )}
      {data?.type === "file" &&
        (data.text === null ? (
          <Empty>
            {data.reason === "binary"
              ? "Binary file preview unavailable."
              : "File exceeds the text preview limit."}
          </Empty>
        ) : (
          <pre className="code file-content">{data.text}</pre>
        ))}
    </section>
  );
}

function CheckpointView({
  runId,
  checkpoint,
  checkpoints,
  openRun,
  pin,
}: {
  runId: string;
  checkpoint: Checkpoint;
  checkpoints: Checkpoint[];
  openRun: (id: string) => void;
  pin: () => void;
}) {
  const id = checkpoint.checkpointId;
  const { data, error } = useResource(id, (signal) =>
    client.checkpoints.files(id, { signal }),
  );
  const [filter, setFilter] = useState("");
  const [path, setPath] = useState("");
  const [comparing, setComparing] = useState(false);
  const [replay, setReplay] = useState<Replay | null>(null);
  const [busy, setBusy] = useState("");
  const [problem, setProblem] = useState("");
  const [instruction, setInstruction] = useState("");
  const [forking, setForking] = useState(false);
  const request = useRef<{ instruction: string; key: string } | null>(null);

  async function readReplay() {
    pin();
    setBusy("replay");
    setProblem("");
    try {
      const first = await client.runs.replay(runId, { checkpointId: id });
      const events = [...first.events];
      let cursor = first.cursor;
      while (first.checkpoint && cursor < first.checkpoint.eventSeq) {
        const page = await client.runs.replay(runId, {
          checkpointId: id,
          after: cursor,
        });
        if (page.cursor <= cursor) break;
        events.push(...page.events);
        cursor = page.cursor;
      }
      setReplay({ ...first, events, cursor });
    } catch (error) {
      setProblem(errorText(error));
    } finally {
      setBusy("");
    }
  }

  async function fork(event: FormEvent) {
    event.preventDefault();
    setBusy("fork");
    setProblem("");
    const note = instruction.trim();
    if (!request.current || request.current.instruction !== note)
      request.current = { instruction: note, key: crypto.randomUUID() };
    try {
      const child = await client.runs.fork(
        runId,
        { checkpointId: id, instruction: note || undefined },
        { idempotencyKey: request.current.key },
      );
      openRun(child.runId);
    } catch (error) {
      setProblem(errorText(error));
    } finally {
      setBusy("");
    }
  }

  return (
    <div className="stack">
      <dl className="values">
        <Value label="Checkpoint ID">
          <code>{id}</code>
        </Value>
        <Value label="SHA-256">
          <code>{checkpoint.digest}</code>
        </Value>
        <Value label="Event boundary">#{checkpoint.eventSeq}</Value>
      </dl>
      <div className="actions">
        <Button disabled={!!busy} onClick={() => void readReplay()}>
          {busy === "replay" ? "Loading replay…" : "Read-only replay"}
        </Button>
        <Button
          aria-expanded={comparing}
          onClick={() => {
            pin();
            setComparing(!comparing);
          }}
        >
          Compare checkpoints
        </Button>
        <Button
          onClick={() => {
            pin();
            setForking(!forking);
          }}
          aria-expanded={forking}
        >
          Fork checkpoint
        </Button>
      </div>
      {comparing && <CheckpointDiff source={id} checkpoints={checkpoints} />}
      {forking && (
        <form className="stack inline-form" onSubmit={fork}>
          <label>
            Fork instruction (optional)
            <textarea
              maxLength={2048}
              value={instruction}
              onChange={(e) => setInstruction(e.target.value)}
            />
          </label>
          <p>
            Creates a new run from this immutable checkpoint. The parent keeps
            its own history.
          </p>
          <Button variant="primary" type="submit" disabled={!!busy}>
            {busy === "fork" ? "Creating…" : "Create branch"}
          </Button>
        </form>
      )}
      <Problem message={problem || error} />
      {replay && (
        <details open>
          <summary>
            Read-only replay · {replay.events.length} events ·{" "}
            {replay.steps.length} committed steps
          </summary>
          <Json value={{ events: replay.events, steps: replay.steps }} />
        </details>
      )}
      <div className="files">
        <nav className="stack" aria-label="Checkpoint files">
          <h3>Files</h3>
          {!data && !error && <Empty>Loading manifest…</Empty>}
          {data && (
            <>
              <label>
                Filter paths
                <input
                  type="search"
                  value={filter}
                  onChange={(event) => {
                    pin();
                    setFilter(event.target.value);
                  }}
                />
              </label>
              <FileTree
                entries={data.items}
                filter={filter}
                path={path}
                select={(file) => {
                  pin();
                  setPath(file);
                }}
              />
            </>
          )}
        </nav>
        <Preview id={id} path={path} />
      </div>
    </div>
  );
}

function checkpointLabel(checkpoint: Checkpoint) {
  return (
    (checkpoint.stepIndex < 0
      ? "Initial checkpoint"
      : "Step " + checkpoint.stepIndex) +
    " · " +
    shortId(checkpoint.digest)
  );
}

export function Checkpoints({
  run,
  checkpoints,
  error,
  openRun,
}: {
  run: RunDetails;
  checkpoints: Checkpoint[] | null;
  error: string;
  openRun: (id: string) => void;
}) {
  const [chosen, setChosen] = useState("");
  const current = checkpoints?.find(
    (checkpoint) => checkpoint.checkpointId === (chosen || run.checkpointId),
  );
  return (
    <section className="panel" aria-label="Checkpoints">
      <div className="panel-heading">
        <h2>Checkpoints</h2>
        <span>{checkpoints?.length ?? "—"} saved</span>
      </div>
      <div className="panel-body stack">
        <Problem message={error} />
        {!checkpoints && !error && <Empty>Loading checkpoints…</Empty>}
        {checkpoints?.length === 0 && (
          <Empty>No workspace checkpoints for this run.</Empty>
        )}
        {!!checkpoints?.length && (
          <label>
            Checkpoint
            <select
              aria-label="Checkpoint"
              value={chosen}
              onChange={(e) => setChosen(e.target.value)}
            >
              <option value="">Follow current boundary</option>
              {checkpoints?.map((checkpoint) => (
                <option
                  key={checkpoint.checkpointId}
                  value={checkpoint.checkpointId}
                >
                  {checkpointLabel(checkpoint)}
                </option>
              ))}
            </select>
          </label>
        )}
        {!!checkpoints?.length && !current && (
          <Empty>Loading current boundary…</Empty>
        )}
        {current && checkpoints && (
          <CheckpointView
            key={current.checkpointId}
            runId={run.runId}
            checkpoint={current}
            checkpoints={checkpoints}
            openRun={openRun}
            pin={() => setChosen(current.checkpointId)}
          />
        )}
      </div>
    </section>
  );
}

function CheckpointDiff({
  source,
  checkpoints,
}: {
  source: string;
  checkpoints: Checkpoint[];
}) {
  const [target, setTarget] = useState("");
  const [comparison, setComparison] = useState("");
  const [revision, setRevision] = useState(0);
  const { data, error } = useResource(
    comparison,
    (signal) => client.checkpoints.compare(source, comparison, { signal }),
    revision,
  );

  return (
    <section className="stack inline-form" aria-label="Checkpoint comparison">
      <form
        className="stack"
        onSubmit={(event) => {
          event.preventDefault();
          const id = new FormData(event.currentTarget).get("checkpointId");
          setComparison(target === "manual" ? String(id ?? "") : target);
          setRevision((value) => value + 1);
        }}
      >
        <label>
          Compare with checkpoint
          <select
            value={target}
            required
            onChange={(event) => setTarget(event.target.value)}
          >
            <option value="">Select a saved checkpoint</option>
            {checkpoints.map((checkpoint) => (
              <option
                key={checkpoint.checkpointId}
                value={checkpoint.checkpointId}
              >
                {checkpointLabel(checkpoint)}
              </option>
            ))}
            <option value="manual">Enter a checkpoint ID</option>
          </select>
        </label>
        {target === "manual" && (
          <label>
            Comparison checkpoint ID
            <input name="checkpointId" required pattern="\S+" maxLength={36} />
          </label>
        )}
        <Button type="submit">Compare snapshots</Button>
      </form>
      <Problem message={error} />
      {comparison && !data && !error && (
        <Empty>Comparing saved snapshots…</Empty>
      )}
      {data && (
        <section className="stack" aria-label="Checkpoint diff">
          <dl className="values">
            <Value label="From checkpoint">
              <code>{data.left.checkpointId}</code>
            </Value>
            <Value label="To checkpoint">
              <code>{data.right.checkpointId}</code>
            </Value>
            <Value label="Common ancestor">
              <code>{data.base.checkpointId}</code>
            </Value>
          </dl>
          <Diffs changes={data.changes} />
        </section>
      )}
    </section>
  );
}

function Side({ label, side }: { label: string; side: CompareSide }) {
  const tests = side.tools.filter((tool) => tool.result.kind === "run_tests");
  return (
    <div className="stack compare-side">
      <h3>
        {label} <code>{shortId(side.runId)}</code>
      </h3>
      <Status status={side.status} />
      <dl className="values compact">
        <Value label="Elapsed">{duration(side.durationMs)}</Value>
        <Value label="Files changed from base">
          {side.changesFromBase.length}
        </Value>
        <Usage model={side.modelUsage} />
      </dl>
      {!tests.length && <p>No committed tests.</p>}
      <ul>
        {tests.map(
          ({ logicalIndex, result }) =>
            result.kind === "run_tests" && (
              <li key={logicalIndex}>
                Step {logicalIndex} ·{" "}
                {result.timedOut
                  ? "Timed out"
                  : result.exitCode === 0
                    ? "Tests passed"
                    : result.exitCode === null
                      ? "Unknown outcome"
                      : "Tests failed"}{" "}
                · exit {result.exitCode ?? "unknown"}
              </li>
            ),
        )}
      </ul>
      {side.changesFromBase.length > 0 && (
        <details>
          <summary>Changes from common base</summary>
          <Diffs changes={side.changesFromBase} />
        </details>
      )}
    </div>
  );
}

function Diffs({ changes }: { changes: FileChange[] }) {
  return (
    <div className="stack diffs">
      {!changes.length && (
        <Empty>No workspace differences at these boundaries.</Empty>
      )}
      {changes.map((change) => (
        <details key={change.path} open>
          <summary>
            <code>{change.path}</code>{" "}
            <span className="muted">{change.change}</span>
          </summary>
          {!change.lines ? (
            <Json value={{ before: change.before, after: change.after }} />
          ) : (
            <pre className="code diff">
              {change.lines.map((line, index) => (
                <span key={index} data-change={line.kind}>
                  {line.kind === "added"
                    ? "+ "
                    : line.kind === "removed"
                      ? "− "
                      : "  "}
                  {line.text.endsWith("\n") ? line.text : line.text + "\n"}
                </span>
              ))}
            </pre>
          )}
        </details>
      ))}
    </div>
  );
}

function Lineage({
  run,
  runs,
  openRun,
}: {
  run: RunDetails;
  runs: ListedRun[];
  openRun: (id: string) => void;
}) {
  const { data, error } = useResource(run.runId, async (signal) => {
    const ancestors: RunSummary[] = [];
    let parent = run.parentRunId;
    const seen = new Set([run.runId]);
    while (parent && !seen.has(parent)) {
      seen.add(parent);
      const node = await client.runs.get(parent, { signal });
      ancestors.unshift(node);
      parent = node.parentRunId;
    }
    return ancestors;
  });

  function node(
    item: RunSummary,
    level: number,
    visited = new Set<string>(),
  ): React.ReactNode {
    if (visited.has(item.runId)) return null;
    const children = [
      ...new Map(
        [...(data ?? []), ...runs, run]
          .filter((candidate) => candidate.parentRunId === item.runId)
          .map((candidate) => [candidate.runId, candidate]),
      ).values(),
    ];
    const next = new Set([...visited, item.runId]);
    return (
      <li key={item.runId}>
        <button
          className="lineage-node"
          type="button"
          aria-current={item.runId === run.runId ? "true" : undefined}
          onClick={() => openRun(item.runId)}
        >
          <code>{shortId(item.runId)}</code> {item.task}{" "}
          <Status status={item.status} />
        </button>
        {item.forkCheckpointId && (
          <small className="muted">
            Forked at{" "}
            <code title={item.forkCheckpointId}>
              {shortId(item.forkCheckpointId)}
            </code>
          </small>
        )}
        {children.length > 0 && level < 32 && (
          <ul>{children.map((child) => node(child, level + 1, next))}</ul>
        )}
      </li>
    );
  }

  return (
    <>
      <Problem message={error} />
      {run.parentRunId && !data && !error && <Empty>Loading ancestors…</Empty>}
      <ul className="lineage">{node(data?.[0] ?? run, 0)}</ul>
    </>
  );
}

export function Branches({
  run,
  runs,
  openRun,
}: {
  run: RunDetails;
  runs: ListedRun[];
  openRun: (id: string) => void;
}) {
  const [other, setOther] = useState(run.parentRunId ?? "");
  const [comparison, setComparison] = useState("");
  const [revision, setRevision] = useState(0);
  const { data, error } = useResource(
    comparison,
    (signal) => client.runs.compare(run.runId, comparison, { signal }),
    revision,
  );
  return (
    <section className="panel" aria-label="Branches and comparison">
      <div className="panel-heading">
        <h2>Branches</h2>
      </div>
      <div className="panel-body stack">
        <Lineage run={run} runs={runs} openRun={openRun} />
        <form
          className="compare-form"
          onSubmit={(event) => {
            event.preventDefault();
            setComparison(other.trim());
            setRevision((number) => number + 1);
          }}
        >
          <label>
            Compare with run ID
            <input
              list="compare-runs"
              value={other}
              onChange={(event) => setOther(event.target.value)}
              required
              placeholder="Run UUID"
            />
          </label>
          <datalist id="compare-runs">
            {runs
              .filter((item) => item.runId !== run.runId && item.checkpointId)
              .map((item) => (
                <option key={item.runId} value={item.runId}>
                  {item.task}
                </option>
              ))}
          </datalist>
          <Button type="submit">Compare</Button>
        </form>
        <Problem message={error} />
        {comparison && !data && !error && (
          <Empty>Comparing committed snapshots…</Empty>
        )}
        {data && (
          <section className="stack" aria-label="Comparison result">
            <h3>Common base</h3>
            <dl className="values">
              <Value label="Checkpoint">
                <code>{data.base.checkpointId}</code>
              </Value>
              <Value label="SHA-256">
                <code>{data.base.digest}</code>
              </Value>
            </dl>
            <div className="compare-sides">
              <Side label="Selected run" side={data.left} />
              <Side label="Comparison run" side={data.right} />
            </div>
            <section aria-label="Workspace diff" className="stack">
              <h3>Workspace diff</h3>
              <Diffs changes={data.changes} />
            </section>
          </section>
        )}
      </div>
    </section>
  );
}

import type { ReactNode } from "react";
import type { ModelUsage, RunStatus } from "@continuum/sdk";

export function Status({ status }: { status: RunStatus }) {
  return (
    <span className="run-status" data-status={status}>
      <i aria-hidden="true" />
      {status}
    </span>
  );
}

export function Problem({ message }: { message: string }) {
  return message ? (
    <p className="problem" role="alert">
      {message}
    </p>
  ) : null;
}

export function Empty({ children }: { children: ReactNode }) {
  return <p className="empty">{children}</p>;
}

export function Value({
  label,
  children,
}: {
  label: string;
  children: ReactNode;
}) {
  return (
    <div className="value">
      <dt>{label}</dt>
      <dd>{children}</dd>
    </div>
  );
}

export function Usage({ model, limit }: { model: ModelUsage; limit?: number }) {
  return (
    <>
      <Value label="Model attempts">
        {model.reservedAttempts}
        {limit === undefined ? "" : " / " + limit}
      </Value>
      <Value label="Reserved output">{model.reservedOutputTokens} tokens</Value>
      <Value label="Observed tokens">
        {model.observed
          ? model.observed.inputTokens +
            " in / " +
            model.observed.outputTokens +
            " out"
          : "Unreported"}
      </Value>
      {model.uncertainAttempts > 0 && (
        <Value label="Uncertain attempts">{model.uncertainAttempts}</Value>
      )}
    </>
  );
}

export function Json({ value }: { value: unknown }) {
  return <pre className="code">{JSON.stringify(value, null, 2)}</pre>;
}

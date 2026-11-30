"use client";

import { ContinuumClient, ContinuumError, type RunEvent } from "@continuum/sdk";
import { useEffect, useRef, useState } from "react";

export const client = new ContinuumClient({ baseUrl: "/api/continuum" });

export function errorText(error: unknown) {
  if (error instanceof ContinuumError)
    return (
      error.message +
      (error.requestId ? " (request " + error.requestId + ")" : "")
    );
  return "Could not reach Continuum. Check that the API and debugger are running.";
}

type Resource<T> = { data: T | null; error: string; key: string };

export function useResource<T>(
  key: string,
  load: (signal: AbortSignal) => Promise<T>,
  revision = 0,
) {
  const latest = useRef(load);
  const [state, setState] = useState<Resource<T>>({
    data: null,
    error: "",
    key: "",
  });

  useEffect(() => {
    latest.current = load;
  }, [load]);
  useEffect(() => {
    if (!key) return;
    const controller = new AbortController();
    void latest.current(controller.signal).then(
      (data) => {
        if (!controller.signal.aborted) setState({ data, error: "", key });
      },
      (error: unknown) => {
        if (!controller.signal.aborted)
          setState((previous) => ({
            data: previous.key === key ? previous.data : null,
            error: errorText(error),
            key,
          }));
      },
    );
    return () => controller.abort();
  }, [key, revision]);

  return key && state.key === key ? state : { data: null, error: "" };
}

type Connection = "Connecting" | "Live" | "Disconnected";

export function useEventStream(runId: string, reconnect: number) {
  const [events, setEvents] = useState<RunEvent[]>([]);
  const [connection, setConnection] = useState<Connection>("Connecting");
  const cursor = useRef(0);

  useEffect(() => {
    setConnection("Connecting");
    const source = new EventSource(
      client.runs.streamUrl(runId, cursor.current),
    );
    source.onopen = () => setConnection("Live");
    source.onerror = () => setConnection("Disconnected");
    let pending: RunEvent[] = [];
    let timer: ReturnType<typeof setTimeout> | undefined;
    const flush = () => {
      if (timer !== undefined) clearTimeout(timer);
      timer = undefined;
      const batch = pending;
      pending = [];
      if (batch.length) setEvents((previous) => [...previous, ...batch]);
    };
    source.onmessage = (message) => {
      const event: RunEvent = JSON.parse(message.data);
      if (
        event.runId !== runId ||
        event.seq <= cursor.current ||
        String(event.seq) !== message.lastEventId
      )
        return;
      cursor.current = event.seq;
      pending.push(event);
      timer ??= setTimeout(flush, 120);
    };
    return () => {
      source.close();
      flush();
    };
  }, [runId, reconnect]);

  return { events, connection };
}

export const shortId = (id: string) => id.slice(0, 8);
export const clockTime = (time: string) =>
  new Date(time).toLocaleTimeString([], { hour12: false });
export const dateTime = (time: string) =>
  new Date(time).toLocaleString([], {
    dateStyle: "medium",
    timeStyle: "short",
  });
export const duration = (ms: number) =>
  ms < 1000 ? Math.round(ms) + " ms" : (ms / 1000).toFixed(1) + " s";
export const elapsed = (from: string, to: string | number) =>
  Math.max(
    0,
    (typeof to === "string" ? Date.parse(to) : to) - Date.parse(from),
  );

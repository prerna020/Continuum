import type { Entry, Snapshot } from "./snapshot.ts";

type DiffLine = { kind: "context" | "added" | "removed"; text: string };
const maxTextBytes = 8192;
const maxLines = 200;

export function entryMetadata(entry: Entry) {
  return entry.type === "file"
    ? {
        path: entry.path,
        type: entry.type,
        mode: entry.mode,
        sizeBytes: entry.size,
        digest: entry.sha256,
      }
    : { path: entry.path, type: entry.type, mode: entry.mode };
}

export function inspectFile(entry: Entry) {
  const metadata = entryMetadata(entry);
  if (entry.type !== "file")
    return { ...metadata, text: null, reason: "directory" as const };
  if (entry.size > maxTextBytes)
    return { ...metadata, text: null, reason: "size_limit" as const };
  try {
    const text = new TextDecoder("utf-8", {
      fatal: true,
      ignoreBOM: true,
    }).decode(Buffer.from(entry.data, "base64"));
    if (/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/u.test(text)) {
      return { ...metadata, text: null, reason: "binary" as const };
    }
    return { ...metadata, text, reason: null };
  } catch {
    return { ...metadata, text: null, reason: "binary" as const };
  }
}

function lineDiff(before: string, after: string): DiffLine[] | null {
  const lines = (text: string) => text.match(/[^\n]*\n|[^\n]+$/g) ?? [];
  const oldLines = lines(before);
  const newLines = lines(after);
  if (oldLines.length > maxLines || newLines.length > maxLines) return null;

  const width = newLines.length + 1;
  const matches = new Uint16Array((oldLines.length + 1) * width);
  const value = (i: number, j: number) => matches[i * width + j] ?? 0;
  for (let i = oldLines.length - 1; i >= 0; i--) {
    for (let j = newLines.length - 1; j >= 0; j--) {
      matches[i * width + j] =
        oldLines[i] === newLines[j]
          ? value(i + 1, j + 1) + 1
          : Math.max(value(i + 1, j), value(i, j + 1));
    }
  }

  const diff: DiffLine[] = [];
  let i = 0;
  let j = 0;
  while (i < oldLines.length || j < newLines.length) {
    const oldLine = oldLines[i];
    const newLine = newLines[j];
    if (oldLine !== undefined && oldLine === newLine) {
      diff.push({ kind: "context", text: oldLine });
      i++;
      j++;
    } else if (
      oldLine !== undefined &&
      (newLine === undefined || value(i + 1, j) >= value(i, j + 1))
    ) {
      diff.push({ kind: "removed", text: oldLine });
      i++;
    } else if (newLine !== undefined) {
      diff.push({ kind: "added", text: newLine });
      j++;
    }
  }
  return diff;
}

export function diffSnapshots(before: Snapshot, after: Snapshot) {
  const previous = new Map(before.entries.map((entry) => [entry.path, entry]));
  const current = new Map(after.entries.map((entry) => [entry.path, entry]));
  let remaining = 64 * 1024;

  return [...new Set([...previous.keys(), ...current.keys()])]
    .sort()
    .flatMap((path) => {
      const oldEntry = previous.get(path);
      const newEntry = current.get(path);
      if (
        oldEntry?.type === newEntry?.type &&
        oldEntry?.mode === newEntry?.mode &&
        (oldEntry?.type !== "file" ||
          (newEntry?.type === "file" && oldEntry.sha256 === newEntry.sha256))
      )
        return [];

      const left = oldEntry ? inspectFile(oldEntry) : null;
      const right = newEntry ? inspectFile(newEntry) : null;
      const oldText = left ? left.text : "";
      const newText = right ? right.text : "";
      let lines: DiffLine[] | null = null;
      if (
        oldText !== null &&
        newText !== null &&
        oldText !== newText &&
        remaining > 0
      ) {
        const candidate = lineDiff(oldText, newText);
        if (candidate) {
          const bytes = Buffer.byteLength(JSON.stringify(candidate));
          if (bytes <= remaining) {
            remaining -= bytes;
            lines = candidate;
          }
        }
      }
      return [
        {
          path,
          change: !oldEntry ? "added" : !newEntry ? "removed" : "modified",
          before: oldEntry ? entryMetadata(oldEntry) : null,
          after: newEntry ? entryMetadata(newEntry) : null,
          lines,
        },
      ];
    });
}

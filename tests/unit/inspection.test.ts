import {
  diffSnapshots,
  fileEntry,
  inspectFile,
  makeSnapshot,
} from "@continuum/artifacts";
import { expect, it } from "vitest";

const file = (path: string, text: string) => fileEntry(path, Buffer.from(text));

it("reports added, removed, modified, and mode-only files with bounded text edits", () => {
  const before = makeSnapshot([
    file("remove", "gone\n"),
    file("edit", "same\nold\n"),
    file("mode", "data"),
  ]);
  const after = makeSnapshot([
    file("add", "new\n"),
    file("edit", "same\nnew\n"),
    fileEntry("mode", Buffer.from("data"), true),
  ]);
  expect(diffSnapshots(before, after)).toMatchObject([
    { path: "add", change: "added", lines: [{ kind: "added", text: "new\n" }] },
    {
      path: "edit",
      change: "modified",
      lines: [
        { kind: "context", text: "same\n" },
        { kind: "removed", text: "old\n" },
        { kind: "added", text: "new\n" },
      ],
    },
    {
      path: "mode",
      change: "modified",
      lines: null,
      before: { mode: 420 },
      after: { mode: 493 },
    },
    {
      path: "remove",
      change: "removed",
      lines: [{ kind: "removed", text: "gone\n" }],
    },
  ]);
});

it("exposes binary and oversized files as metadata and treats markup as text", () => {
  expect(inspectFile(fileEntry("bytes", Buffer.from([0xff])))).toMatchObject({
    text: null,
    reason: "binary",
  });
  expect(inspectFile(file("large", "c".repeat(8193)))).toMatchObject({
    text: null,
    reason: "size_limit",
  });
  expect(inspectFile(file("page", "<script>text</script>"))).toMatchObject({
    text: "<script>text</script>",
    reason: null,
  });
  expect(
    diffSnapshots(
      makeSnapshot([]),
      makeSnapshot([file("many", "line\n".repeat(201))]),
    ),
  ).toMatchObject([{ change: "added", lines: null }]);
});

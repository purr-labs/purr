// The diff of one file at any context, from a few words: what git would show of the same change.
import type { DiffFile, DiffHunk, DiffLine, DiffResponse } from "@purr/api-types";

/**
 * All rows of a file, by runs from its first line: ` 5` lines that did not change, `-2` removed,
 * `+2` added, and `~1` a line whose whitespace alone changed.
 */
export const fileRows = (runs: readonly string[], ws: "shown" | "hidden" = "shown"): DiffLine[] => {
  let [oldNumber, newNumber] = [1, 1];
  const add = (text: string): DiffLine => ({
    type: "add",
    oldNumber: null,
    newNumber: newNumber++,
    text,
  });
  const del = (text: string): DiffLine => ({
    type: "del",
    oldNumber: oldNumber++,
    newNumber: null,
    text,
  });
  return runs.flatMap((run) =>
    Array.from({ length: Number(run.slice(1)) }, () => {
      const text = `const line = [${String(oldNumber)}, ${String(newNumber)}];`;
      if (run.startsWith("+")) return [add(text)];
      if (run.startsWith("-")) return [del(text)];
      if (run.startsWith("~") && ws === "shown") return [del(text), add(`  ${text}`)];
      const oldText = run.startsWith("~") ? { oldText: text } : {};
      return [
        {
          type: "context" as const,
          oldNumber: oldNumber++,
          newNumber: newNumber++,
          text: run.startsWith("~") ? `  ${text}` : text,
          ...oldText,
        },
      ];
    }).flat(),
  );
};

/** `rows` in hunks, with `context` lines around each change. */
export const hunksAt = (rows: readonly DiffLine[], context: number): DiffHunk[] => {
  const hunks: DiffHunk[] = [];
  const isChange = ({ type }: DiffLine): boolean => type !== "context";
  let last = -Infinity;
  const isNear = rows.map((row, index) => {
    if (isChange(row)) last = index;
    return index - last <= context;
  });
  let next = Infinity;
  for (let index = rows.length - 1; index >= 0; index--) {
    if (isChange(rows[index]!)) next = index;
    if (next - index <= context) isNear[index] = true;
  }
  let open: DiffHunk | null = null;
  rows.forEach((row, index) => {
    if (!isNear[index]) {
      open = null;
      return;
    }
    if (open === null) {
      const rest = rows.slice(index);
      open = {
        header: "",
        oldStart: rest.find(({ oldNumber }) => oldNumber !== null)?.oldNumber ?? 0,
        newStart: rest.find(({ newNumber }) => newNumber !== null)?.newNumber ?? 0,
        lines: [],
      };
      hunks.push(open);
    }
    open.lines.push(row);
  });
  return hunks;
};

export const diffOf = (
  path: string,
  hunks: DiffHunk[],
  over: Partial<DiffFile> = {},
): DiffResponse => {
  const count = (type: DiffLine["type"]): number =>
    hunks.flatMap(({ lines }) => lines).filter((line) => line.type === type).length;
  return {
    revs: { left: "base-sha", right: "head-sha" },
    whitespaceOnly: false,
    files: [
      {
        oldPath: path,
        path,
        displayPath: path,
        oldBlob: null,
        newBlob: null,
        status: "modified",
        binary: false,
        additions: count("add"),
        deletions: count("del"),
        hunks,
        ...over,
      },
    ],
  };
};

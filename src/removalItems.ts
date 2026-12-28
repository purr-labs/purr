// The items of the changed-since-review signal: its standing lines, grouped into what a reviewer
// reads as one thing, each with an identity, what it needs and where it goes. A line that was
// reviewed again stays in its item, so reviewing part of one neither renames nor splits it.

import { createHash } from "node:crypto";
import type {
  LineMapHunk,
  Mark,
  RemovalItem,
  RemovalKind,
  RemovalPlacement,
} from "@purr/api-types";

import type { ChangedRows, RowRef } from "./changedRows.ts";
import type { Item } from "./changedSinceReview.ts";
import { mergeIntervals } from "./marks.ts";
import { isStructural } from "./replacedLines.ts";
import { ABSENT_BLOB } from "./state.ts";

/** Where an item's text is read. */
export interface RemovalSource {
  kind: "blob";
  blob: string;
  start: number;
}

/** One line of an item: what raised it, and whether it still has to be reviewed. */
export interface Evidence {
  line: Item;
  /** Every review of it, `line` among them. */
  reviews: readonly Item[];
  standing: boolean;
}

/** An item with what the server alone needs; `item.left` is 0 once all of it was reviewed. */
export interface RemovalRun {
  item: RemovalItem;
  source: RemovalSource;
  /** One per line of the item, in order. */
  evidence: Evidence[];
  /** Of an "unread" one, the ids of the records that could not be compared, less those already reviewed as such. */
  records?: string[];
}

/** One file's lines, and what is asked about it. */
export interface RunsInput {
  /** The file's blob at head. */
  H: string;
  /** Its changed lines in All changes, or null when All changes does not list it. */
  changed: ChangedRows | null;
  /** The line of the PR's base that `line` of `blob` is, or null. */
  inBase: (blob: string, line: number) => Promise<number | null>;
  /** Every line a review raised, the reviewed ones included. */
  lines: readonly Item[];
  /** The ones among them that stand, each once. */
  standing: ReadonlySet<Item>;
  /** The identity `mark`'s file had when it was reviewed. */
  identityOf: (mark: Mark) => string;
  textOf: (blob: string) => Promise<readonly string[] | null>;
  lineIn: (from: string, to: string, line: number) => Promise<number | null>;
  /** The hunk of `blob` → head that lost `line`, or null. */
  lostHunk: (blob: string, line: number) => Promise<LineMapHunk | null>;
  /** The lines `hunk` put in that All changes shows (`newLinesIn`), read once a hunk. */
  newLines: (hunk: LineMapHunk) => Promise<readonly number[]>;
  /** Whether nothing took the place of `line`, which `hunk` lost. */
  isDropped: (blob: string, line: number, hunk: LineMapHunk) => Promise<boolean>;
  /** Whether this head line was reviewed. */
  isCovered: (line: number) => Promise<boolean>;
}

const FIRST_LINE_MAX = 200;

/** How many unchanged lines may lie between an item and the changed line it belongs to. */
const OWNER_REACH = 3;

const hashOf = (parts: Iterable<string>): string => {
  const hash = createHash("sha256");
  for (const part of parts) hash.update(part).update("\x1f");
  return hash.digest("hex").slice(0, 20);
};

/** What says that the `records` of a file could not be compared; it goes above the file's first line. */
export const unreadRun = (fileId: string, records: readonly Mark[]): RemovalRun => {
  const standing = records.filter((m) => !m.uncomparedSeen);
  const mark = standing[0] ?? records[0]!;
  const left = standing.length > 0 ? 1 : 0;
  const line: Item = { kind: "gone", mark, rank: -1, line: 1, now: [], sure: false };
  return {
    item: {
      id: hashOf(["unread", fileId]),
      version: hashOf(standing.map(({ id }) => id).toSorted()),
      kind: "unread",
      count: 1,
      left,
      done: left > 0 ? [] : [[1, 1]],
      firstLine: "",
      placements: [
        {
          key: "RIGHT:1",
          above: { side: "RIGHT", line: 1 },
          headLine: 1,
          owner: null,
          look: [],
          onChanged: false,
          done: [],
          left,
        },
      ],
    },
    source: { kind: "blob", blob: mark.newBlob, start: 1 },
    evidence: [{ line, reviews: [line], standing: left > 0 }],
    records: standing.map(({ id }) => id),
  };
};

export const blobOf = (it: Item): string =>
  it.kind === "gone" ? it.mark.newBlob : it.mark.oldBlob;

/** A reviewed line, however many reviews raised it. */
interface Position {
  blob: string;
  line: number;
  /** Every review of it, the newest first. */
  items: Item[];
  /** The one that stands, or null when it was reviewed. */
  standing: Item | null;
}

/**
 * The lines of one kind, each in the newest reviewed version that holds it, so that lines
 * reviewed at different times can stand side by side.
 */
const positionsOf = async (kind: Item["kind"], input: RunsInput): Promise<Position[]> => {
  const { H, lineIn, lostHunk } = input;
  const items = input.lines
    .filter((it) => it.kind === kind)
    .toSorted((x, y) => y.rank - x.rank || blobOf(x).localeCompare(blobOf(y)));
  const blobs = [...new Set(items.map(blobOf))];
  const byBlob = new Map(blobs.map((blob) => [blob, new Map<number, Position>()] as const));
  for (const it of items) {
    const own = blobOf(it);
    const stands = input.standing.has(it);
    for (const blob of blobs) {
      const line = blob === own ? it.line : await lineIn(own, blob, it.line);
      if (line === null) continue;
      // Line maps do not compose: a version in which head still holds the line cannot stand for it.
      const isLost =
        blob === own ||
        kind === "undone" ||
        H === ABSENT_BLOB ||
        (await lostHunk(blob, line)) !== null;
      if (!isLost) continue;
      const lines = byBlob.get(blob)!;
      const at = lines.get(line);
      if (at === undefined) {
        lines.set(line, { blob, line, items: [it], standing: stands ? it : null });
        break;
      }
      // Two lines the signal keeps apart stay apart, whatever a line map says of them.
      if (stands && at.standing !== null && blob !== own) continue;
      at.items.push(it);
      if (stands) at.standing = it;
      break;
    }
  }
  return [...byBlob.values()].flatMap((lines) =>
    [...lines.values()].toSorted((x, y) => x.line - y.line),
  );
};

interface Run {
  kind: RemovalKind;
  positions: Position[];
}

/** The lines `hunk` put in that All changes shows: without any there is no new line to read. */
export const newLinesIn = (hunk: LineMapHunk, changed: ChangedRows | null): number[] => {
  const lines: number[] = [];
  if (!changed) return lines;
  for (let n = hunk.toStart; n < hunk.toStart + hunk.toCount; n++) {
    if (changed.added.has(n)) lines.push(n);
  }
  return lines;
};

/** What a line is on its own; null for brackets and blanks, which go with the line beside them. */
const kindOf = async (p: Position, input: RunsInput): Promise<RemovalKind | null> => {
  if (p.items[0]!.kind === "undone") return p.items[0]!.sure ? "back" : "check";
  const text = await input.textOf(p.blob);
  if (isStructural(text?.[p.line - 1] ?? "")) return null;
  const hunk = await input.lostHunk(p.blob, p.line);
  if (hunk === null || (await input.newLines(hunk)).length === 0) return "removed";
  return (await input.isDropped(p.blob, p.line, hunk)) ? "removed" : "rewritten";
};

const runsOf = async (positions: readonly Position[], input: RunsInput): Promise<Run[]> => {
  const runs: { kind: RemovalKind | null; positions: Position[] }[] = [];
  for (const p of positions) {
    const kind = await kindOf(p, input);
    const run = runs.at(-1);
    const last = run?.positions.at(-1);
    if (
      run &&
      last?.blob === p.blob &&
      last.line === p.line - 1 &&
      (kind === null || run.kind === null || run.kind === kind)
    ) {
      run.positions.push(p);
      run.kind ??= kind;
    } else {
      runs.push({ kind, positions: [p] });
    }
  }
  return Promise.all(
    runs.map(async ({ kind, positions: own }) => {
      if (kind !== null) return { kind, positions: own };
      const hunk = await input.lostHunk(own[0]!.blob, own[0]!.line);
      const isReplaced = hunk !== null && (await input.newLines(hunk)).length > 0;
      return { kind: isReplaced ? "rewritten" : "removed", positions: own };
    }),
  );
};

/**
 * The row a lost run goes above. Followed only to the end of the hunk that lost it: a deleted base
 * line it stood above comes first; else the hunk's new lines, any of which may have taken its
 * place, so the first; else the line after the hunk.
 */
const rowAbove = async (run: Run, input: RunsInput): Promise<RowRef> => {
  const { blob, line } = run.positions.at(-1)!;
  const hunk = input.H === ABSENT_BLOB ? null : await input.lostHunk(blob, line);
  if (hunk === null) return { side: "RIGHT", line: 1 };
  if (input.changed && input.changed.deletedBefore.size > 0) {
    for (let x = line + 1; x < hunk.fromStart + hunk.fromCount; x++) {
      const old = await input.inBase(blob, x);
      if (old !== null && input.changed.deletedBefore.has(old)) return { side: "LEFT", line: old };
    }
  }
  return { side: "RIGHT", line: hunk.toCount > 0 ? hunk.toStart : hunk.toStart + 1 };
};

/** Whether `ranges` holds lines, all of them in `lines`. */
export const isAllIn = (
  ranges: readonly [number, number][],
  lines: ReadonlySet<number> | undefined,
): boolean =>
  ranges.length > 0 &&
  ranges.every(([start, end]) => {
    for (let n = start; n <= end; n++) if (!lines?.has(n)) return false;
    return true;
  });

const placementsOf = async (
  run: Run,
  left: number,
  input: RunsInput,
): Promise<RemovalPlacement[]> => {
  const { changed } = input;
  const placeAt = (above: RowRef, owner: RowRef | null) => ({
    key: `${above.side}:${String(above.line)}`,
    above,
    headLine:
      above.side === "RIGHT" ? above.line : (changed?.deletedBefore.get(above.line) ?? above.line),
    owner,
  });
  const coveredIn = async (ranges: readonly [number, number][]): Promise<[number, number][]> => {
    const covered: [number, number][] = [];
    for (const [start, end] of ranges) {
      for (let n = start; n <= end; n++) if (await input.isCovered(n)) covered.push([n, n]);
    }
    return mergeIntervals(covered);
  };
  if (run.kind === "rewritten") {
    // Read against the new lines, so it goes with the first of them.
    const { blob, line } = run.positions[0]!;
    const hunk = (await input.lostHunk(blob, line))!;
    const lines = await input.newLines(hunk);
    const row: RowRef = { side: "RIGHT", line: lines[0]! };
    const look = mergeIntervals(lines.map((n): [number, number] => [n, n]));
    return [{ ...placeAt(row, row), look, onChanged: true, done: await coveredIn(look), left }];
  }
  if (run.kind === "removed") {
    const above = await rowAbove(run, input);
    const owner = input.H === ABSENT_BLOB ? null : (changed?.nearest(above, OWNER_REACH) ?? null);
    return [{ ...placeAt(above, owner), look: [], onChanged: false, done: [], left }];
  }
  // Lines of one block that moved share a list: each list once.
  const lists = new Set(run.positions.map((p) => (p.standing ?? p.items[0]!).now));
  const look = mergeIntervals([...lists].flat().map((n): [number, number] => [n, n]));
  return Promise.all(
    look.map(async ([start, end]) => {
      const done = await coveredIn([[start, end]]);
      const above: RowRef = { side: "RIGHT", line: start };
      const owner = changed?.added.has(start)
        ? above
        : (changed?.nearest(above, OWNER_REACH) ?? null);
      return {
        ...placeAt(above, owner),
        look: [[start, end]],
        onChanged: isAllIn([[start, end]], changed?.added),
        done,
        left: end - start + 1 - done.reduce((sum, [from, to]) => sum + to - from + 1, 0),
      };
    }),
  );
};

/** The file's items, the fully reviewed ones included, in file order. */
export const removalRunsOf = async (input: RunsInput): Promise<RemovalRun[]> => {
  const lists = new Map<readonly number[], string>();
  const listHash = (now: readonly number[]): string => {
    let hash = lists.get(now);
    if (hash === undefined) {
      hash = now.length === 0 ? "" : hashOf(now.map(String));
      lists.set(now, hash);
    }
    return hash;
  };
  /** The line in the oldest version it was reviewed in, which later reviews of it do not change. */
  const anchorOf = ({ items }: Position): string => {
    const oldest = items.at(-1)!;
    return [input.identityOf(oldest.mark), blobOf(oldest), String(oldest.line)].join("\x1f");
  };

  const out: RemovalRun[] = [];
  for (const kind of ["gone", "undone"] as const) {
    for (const run of await runsOf(await positionsOf(kind, input), input)) {
      const { positions } = run;
      const first = positions[0]!;
      const done = positions.flatMap((p, i) => (p.standing ? [] : [i + 1]));
      const left = positions.length - done.length;
      const text = (await input.textOf(first.blob)) ?? [];
      const texts = positions.map((p) => text[p.line - 1] ?? "");
      out.push({
        item: {
          id: hashOf([kind, anchorOf(first)]),
          version: hashOf(positions.flatMap((p) => [anchorOf(p), listHash(p.items[0]!.now)])),
          kind: run.kind,
          count: positions.length,
          left,
          done: mergeIntervals(done.map((n): [number, number] => [n, n])),
          firstLine: (texts.find((line) => !isStructural(line)) ?? texts[0]!).slice(
            0,
            FIRST_LINE_MAX,
          ),
          placements: await placementsOf(run, left, input),
        },
        source: { kind: "blob", blob: first.blob, start: first.line },
        evidence: positions.map((p) => ({
          line: p.standing ?? p.items[0]!,
          reviews: p.items,
          standing: p.standing !== null,
        })),
      });
    }
  }
  return out.toSorted(
    (x, y) =>
      (x.item.placements[0]?.headLine ?? 0) - (y.item.placements[0]?.headLine ?? 0) ||
      x.source.start - y.source.start,
  );
};

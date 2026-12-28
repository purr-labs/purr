// Where the next / previous unreviewed change is: a pure walk over the view's
// files in sidebar order. No DOM, store or queries — the controller in
// actions.ts supplies each file's facts and data and lands on the answer.

import { codeKeyOf, isRemovalKey } from "./removals.ts";

/** One file of the view, as the server and the client's own queued writes describe it. */
export interface NavFile {
  path: string;
  /** The server's verdict for this view. */
  reviewed: boolean;
  /** No lines to mark (binary, rename-only, mode-only): a file target. */
  lineless: boolean;
  /** Behind "Load diff" and not loaded: a file target, never fetched. */
  gated: boolean;
  /** A later push's changes to reviewed lines still stand out, and none of the file's rows shows them. */
  outstanding: boolean;
  /** Its rows have spots a later push took reviewed lines from, so it has rows even if `lineless`. */
  hasRemovals?: boolean;
  /** All it has left are such spots, and the view hides them: no stop but for `uncounted` rows. */
  removedOnly?: boolean;
  /** A marks write for this path is still queued: its rows decide. */
  queued: boolean;
  /** Every change in the file is whitespace: never a stop. */
  nothingToReview?: boolean;
  /** All changes no longer has it (`lib/gonePath.ts`): the first of what was removed from it is its one stop. */
  isGone?: boolean;
  /** Counted as done with whitespace hidden, and its rows show it: they decide. */
  uncounted?: boolean;
}

/** A file's rows if its data is ready: every row key, the unreviewed ones among them. */
export type FileData =
  | {
      state: "ready";
      /** Every displayed row key, in display order (`rowOrder`). */
      rows: readonly string[];
      /** The unreviewed changed lines' keys, a subsequence of `rows` (`targetKeys`). */
      targets: readonly string[];
      /** Hide-whitespace hid every change the file has. */
      whitespaceOnly: boolean;
      /** The spot that `key`, a line of removed code, shows under when it is open. */
      spotOf?: (key: string) => string | undefined;
    }
  | { state: "unloaded" };

/** Where a walk starts: a row (any row), a file target landed on, or nowhere. */
export type Position =
  | { kind: "row"; path: string; key: string; inclusive: boolean }
  | { kind: "file"; path: string }
  | { kind: "none" };

export type NavResult =
  | { kind: "line"; path: string; key: string; wrapped: boolean }
  | { kind: "file"; path: string; wrapped: boolean }
  | { kind: "need"; path: string }
  | { kind: "none"; reason: "reviewed" | "not-shown" | "only" }
  /** `path` is the first of the `files`. */
  | { kind: "none"; reason: "removed-only"; files: number; path: string };

const FILE = "FILE";

/** A stop: a line key, or the file itself (FILE), at a row index (FILE sorts after every row). */
interface Stop {
  key: string;
  at: number;
}

type Stops = { kind: "stops"; stops: Stop[]; hidden: boolean } | { kind: "need" };

/** A file's line targets as stops, each at its index among the file's rows. */
const rowStops = (data: Extract<FileData, { state: "ready" }>): Stop[] => {
  const index = new Map(data.rows.map((key, i) => [key, i]));
  return data.targets.map((key) => ({ key, at: index.get(key) ?? -1 }));
};

/** The file itself as a stop, after its `rows` rows. */
const fileStop = (rows: number): Stop => ({ key: FILE, at: rows });

/** A file's stops in forward order, by the precedence of spec §2.2. */
const stopsOf = (file: NavFile, getFile: (path: string) => FileData): Stops => {
  if (file.nothingToReview || (file.removedOnly && !file.uncounted)) {
    return { kind: "stops", stops: [], hidden: false };
  }
  if (file.queued || file.uncounted) {
    const data = getFile(file.path);
    if (data.state !== "ready") return { kind: "need" };
    const stops = rowStops(data);
    return { kind: "stops", stops, hidden: file.queued && stops.length === 0 };
  }
  if (file.reviewed) return { kind: "stops", stops: [], hidden: false };
  if (file.gated || (file.lineless && !file.hasRemovals)) {
    return { kind: "stops", stops: [fileStop(0)], hidden: false };
  }
  const data = getFile(file.path);
  if (data.state !== "ready") return { kind: "need" };
  const stops = file.isGone ? rowStops(data).slice(0, 1) : rowStops(data);
  if (file.outstanding || file.lineless)
    return { kind: "stops", stops: [...stops, fileStop(data.rows.length)], hidden: false };
  if (stops.length > 0) return { kind: "stops", stops, hidden: false };
  if (data.whitespaceOnly) return { kind: "stops", stops: [], hidden: true };
  // Work the server says is here but no row shows (its verdict catching up
  // with a mark just written): the file itself is the stop. It sorts after
  // every row, as an outstanding file's does, so a walk starting inside the
  // file still reaches it rather than passing it by.
  return { kind: "stops", stops: [fileStop(data.rows.length)], hidden: false };
};

/**
 * Where a line that went above the row `key` was: just before it, or before the first row past it.
 * A removal's row stands where the row it goes above does.
 */
const indexBefore = (rows: readonly string[], key: string): number => {
  const exact = rows.findIndex((row) => codeKeyOf(row) === key);
  if (exact !== -1) return exact - 0.5;
  const [side, line] = key.split(":");
  const past = rows.findIndex((row) => {
    const [rowSide, rowLine] = codeKeyOf(row).split(":");
    return rowSide === side && Number(rowLine) > Number(line);
  });
  return (past === -1 ? rows.length : past) - 0.5;
};

/**
 * Where `from` sits among a file's rows: a row index, one between two rows, or "after everything"
 * for a file stop. `key` is the stop it stands on.
 */
const startOf = (
  from: Position,
  getFile: (path: string) => FileData,
  direction: 1 | -1,
): { at: number; key: string | null } => {
  if (from.kind !== "row") return { at: Number.POSITIVE_INFINITY, key: null };
  const { key } = from;
  const data = getFile(from.path);
  if (data.state !== "ready") return { at: -1, key };
  const at = data.rows.indexOf(key);
  if (at !== -1) return { at, key };
  // A vanished row: before the file's first row.
  if (!isRemovalKey(key)) return { at: -1, key };
  const spot = data.spotOf?.(key);
  const spotAt = spot === undefined ? -1 : data.rows.indexOf(spot);
  // Among the lines of an open removal: its folded row is behind the reader.
  if (spotAt !== -1) return { at: spotAt + 0.5, key: direction === 1 ? spot! : null };
  // Reviewed, and gone with its rows: from where it was.
  return { at: indexBefore(data.rows, codeKeyOf(key)), key: null };
};

export const nextTarget = (
  files: readonly NavFile[],
  getFile: (path: string) => FileData,
  from: Position,
  direction: 1 | -1,
): NavResult => {
  const n = files.length;
  if (n === 0) return { kind: "none", reason: "reviewed" };
  const originIndex =
    from.kind === "none" ? -1 : files.findIndex((file) => file.path === from.path);
  const { at: startAt, key: startKey } = startOf(from, getFile, direction);
  const isInclusive = from.kind === "row" && from.inclusive && from.key === startKey;
  // A file stop "is" the position when the position is that file target.
  const isStart = (path: string, stop: Stop): boolean =>
    from.kind === "file"
      ? path === from.path && stop.key === FILE
      : from.kind === "row" && path === from.path && stop.key === startKey;

  let hidden = false;
  let sawStart = false;

  /** The first stop of `file` on the far side of the start, in walk direction; `part` picks which side. */
  const pick = (
    file: NavFile,
    stops: Stop[],
    part: "after" | "before" | "all",
  ): Stop | undefined => {
    const ordered = direction === 1 ? stops : stops.toReversed();
    const fromFileStop = from.kind === "file" && file.path === from.path;
    for (const stop of ordered) {
      if (isStart(file.path, stop)) {
        sawStart = true;
        if (!isInclusive) continue;
      }
      if (part === "all") return stop;
      // Position within the origin file: rows by index, FILE after every row.
      let after: boolean;
      if (fromFileStop) {
        // From a file target: every row stop is "before" it going forward, "after" it going back.
        after = stop.key === FILE ? false : direction === -1;
      } else if (direction === 1) {
        after = isInclusive ? stop.at >= startAt : stop.at > startAt;
      } else {
        after = isInclusive ? stop.at <= startAt : stop.at < startAt;
      }
      if (part === "after" ? after : !after) return stop;
    }
    return undefined;
  };

  // Pass 1: the origin file's stops beyond the start, then the files after it.
  // Pass 2 (wrap): the files before the origin, then the origin's stops up to the start.
  const visit = (
    index: number,
    part: "after" | "before" | "all",
    wrapped: boolean,
  ): NavResult | null => {
    const file = files[index]!;
    const stops = stopsOf(file, getFile);
    if (stops.kind === "need") return { kind: "need", path: file.path };
    if (stops.hidden) hidden = true;
    const stop = pick(file, stops.stops, part);
    if (!stop) return null;
    return stop.key === FILE
      ? { kind: "file", path: file.path, wrapped }
      : { kind: "line", path: file.path, key: stop.key, wrapped };
  };

  if (originIndex === -1) {
    // No origin: the whole list, from its start (its end for `p`).
    for (let k = 0; k < n; k++) {
      const hit = visit(direction === 1 ? k : n - 1 - k, "all", false);
      if (hit) return hit;
    }
  } else {
    const hit = visit(originIndex, "after", false);
    if (hit) return hit;
    for (let k = 1; k < n; k++) {
      const i = (originIndex + k * direction + n * k) % n;
      // Reaching a file on the near side of the origin means the walk passed the end.
      const wrapped = direction === 1 ? i < originIndex : i > originIndex;
      const later = visit(i, "all", wrapped);
      if (later) return later;
    }
    const wrapHit = visit(originIndex, "before", true);
    if (wrapHit) return wrapHit;
  }
  if (sawStart) return { kind: "none", reason: "only" };
  const removedOnly = files.filter((file) => file.removedOnly);
  const [first] = removedOnly;
  if (first) {
    return { kind: "none", reason: "removed-only", files: removedOnly.length, path: first.path };
  }
  return { kind: "none", reason: hidden ? "not-shown" : "reviewed" };
};

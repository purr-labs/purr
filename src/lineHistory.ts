// One line's history, a step at a time (design 2026-10-03 §2.3–§2.6).
//
// Each step asks git which commit last changed the line (raw blame: no ignore
// list, no whitespace folding), diffs that commit's change to the file, and
// decides which old line was the previous version (`lineCorrespondence.ts`,
// in a worker). Where the line arrived from elsewhere, a parent-bounded
// `git blame -M -C -C C^!` finds the source. Each step yields one entry with
// server-built rows, and where to continue — or why the history ends there.
//
// A step never guesses: an ending names what was established. Missing objects
// and timeouts are not facts about the history, so they come back as `retry`
// outcomes for the caller to pause on, never as endings.

import type {
  DiffLine,
  LineBeforePayload,
  LineHistoryEnding,
  LineHistoryEntry,
  LineHistoryRelation,
  LineHistorySide,
} from "@purr/api-types";
import { parseHunkHeader } from "@purr/diff";

import type { CorrespondenceAnswer, CorrespondenceService } from "./correspondenceService.ts";
import {
  blameArgs,
  blobLineArray,
  diffArgs,
  noEarlierVersion,
  parseBlamePorcelain,
  readFailure,
  RepoMissingError,
  walkGit,
  type BlameLine,
  type PathRead,
} from "./git.ts";
import { responseErrorText } from "./responseErrors.ts";
import type { CorrespondenceInput } from "./lineCorrespondence.ts";
import { whitespaceSignificant } from "./whitespace.ts";

/** Where the walk stands: a line of a file at a revision. */
export interface WalkState {
  rev: string;
  path: string;
  line: number;
}

export type StepEntry = Omit<LineHistoryEntry, "index">;

export type StepResult =
  | { kind: "entry"; entry: StepEntry; next: WalkState | null; ending: LineHistoryEnding | null }
  | { kind: "retry"; reason: "unavailable" | "paused"; message?: string }
  | { kind: "error"; message: string };

export interface StepContext {
  dir: string;
  /** Deep search: the move probe looks at every file of the parent tree. */
  deep: boolean;
  prCommits: ReadonlySet<string>;
  /** The start revision's ignore list: entries for these are `ignoredByBlame`. */
  ignored: ReadonlySet<string>;
  shallowRoots: ReadonlySet<string>;
  /** Fires when nobody waits for this walk any more. */
  signal: AbortSignal;
  /** The step's deadline, as `Date.now()` milliseconds. */
  deadline: number;
  correspond: CorrespondenceService;
}

/** How long the move probe may take, at most. */
const PROBE_MS = 2000;
const ROW_CHARS = 2000;
const META_CHARS = 500;
const MAX_ENTRY_BYTES = 32 * 1024;
/** Rows of a hunk kept each side of the tracked pair, and context rows outside it. */
const WINDOW = 2;
const CONTEXT = 3;

/** A git call that ran past the step's deadline. */
class StepTimeout extends Error {}
/** A git call that needed an object the clone doesn't have. */
class ObjectMissing extends Error {}

/**
 * Runs `work` under the walk's signal and a timeout clamped to whatever is
 * left of the step (and to `capMs`).
 */
const within = async <T>(
  ctx: StepContext,
  work: (signal: AbortSignal) => Promise<T>,
  capMs = Number.POSITIVE_INFINITY,
): Promise<T> => {
  const remaining = Math.min(capMs, ctx.deadline - Date.now());
  if (remaining <= 0) throw new StepTimeout();
  const timeout = AbortSignal.timeout(remaining);
  try {
    return await work(AbortSignal.any([ctx.signal, timeout]));
  } catch (error) {
    if (ctx.signal.aborted) throw ctx.signal.reason;
    if (timeout.aborted) throw new StepTimeout();
    throw error;
  }
};

/** Runs git for the step, in the walk's environment, inside the step's time. */
const run = (
  ctx: StepContext,
  args: string[],
  capMs = Number.POSITIVE_INFINITY,
): Promise<{ status: number | null; stdout: Buffer; stderr: string }> =>
  within(ctx, (signal) => walkGit(args, { dir: ctx.dir, signal }), capMs);

type GitResult = { status: number | null; stderr: string };

/** git's own message for a failed run. */
const gitError = (result: GitResult): Error =>
  new Error(result.stderr.trim() || `git exited ${String(result.status)}`);

/**
 * Why a non-zero git run failed, asked of git (`readFailure`) for what it
 * read (`reads`: the paths it resolved), inside the step's time (and
 * `capMs`). Throws for a missing clone or an object the clone doesn't have;
 * otherwise says whether a read's path isn't there.
 */
const failed = async (
  ctx: StepContext,
  result: GitResult,
  reads: readonly PathRead[],
  capMs = Number.POSITIVE_INFINITY,
): Promise<"absent" | "error"> => {
  const stderr = result.stderr.trim();
  if (/fatal: cannot change to/.test(stderr)) throw new RepoMissingError(stderr);
  const why = await within(
    ctx,
    (signal) => readFailure(stderr, reads, { dir: ctx.dir, signal }),
    capMs,
  );
  if (why === "missing") throw new ObjectMissing(stderr);
  return why;
};

/** Fails a non-zero git run (see `failed`) with git's message. */
const check = async (
  ctx: StepContext,
  result: GitResult,
  reads: readonly PathRead[] = [],
  capMs = Number.POSITIVE_INFINITY,
): Promise<void> => {
  if (result.status === 0) return;
  await failed(ctx, result, reads, capMs);
  throw gitError(result);
};

/**
 * `previousLine` in the worker, inside the step's deadline. The deadline
 * covers waiting behind other comparisons too, not just the comparison.
 */
const correspondWithin = async (
  ctx: StepContext,
  input: CorrespondenceInput,
): Promise<CorrespondenceAnswer> => {
  const remaining = ctx.deadline - Date.now();
  if (remaining <= 0) throw new StepTimeout();
  const late = AbortSignal.timeout(remaining);
  try {
    return await ctx.correspond.run(input, AbortSignal.any([ctx.signal, late]));
  } catch (error) {
    if (!ctx.signal.aborted && late.aborted) throw new StepTimeout();
    throw error;
  }
};

/** A blob's lines, or null when the path doesn't exist at `rev`. */
const linesAt = async (ctx: StepContext, rev: string, path: string): Promise<string[] | null> => {
  const result = await run(ctx, ["cat-file", "blob", `${rev}:${path}`]);
  if (result.status !== 0) {
    if ((await failed(ctx, result, [{ rev, path }])) === "absent") return null;
    throw gitError(result);
  }
  return blobLineArray(result.stdout.toString("utf8"));
};

/** The blamed record of one line, raw: no ignore list, no move detection. */
const blameOne = async (ctx: StepContext, state: WalkState): Promise<BlameLine | null> => {
  const result = await run(
    ctx,
    blameArgs([
      "--ignore-revs-file",
      "",
      "-L",
      `${state.line},${state.line}`,
      state.rev,
      "--",
      state.path,
    ]),
  );
  await check(ctx, result, [{ rev: state.rev, path: state.path }]);
  return (
    parseBlamePorcelain(result.stdout.toString("utf8"), state.path, ctx.shallowRoots)[0] ?? null
  );
};

/** One `-U0` hunk, with its old and new lines. */
interface Hunk {
  oldStart: number;
  oldCount: number;
  newStart: number;
  newCount: number;
  oldLines: string[];
  newLines: string[];
}

/** Every hunk of a `-U0` diff between two files' blobs. Binary files have none. */
const hunksBetween = async (ctx: StepContext, from: PathRead, to: PathRead): Promise<Hunk[]> => {
  const result = await run(
    ctx,
    diffArgs(["-U0", `${from.rev}:${from.path}`, `${to.rev}:${to.path}`]),
  );
  // `git diff` exits 1 when the blobs differ.
  if (result.status !== 0 && result.status !== 1) await check(ctx, result, [from, to]);
  const hunks: Hunk[] = [];
  let current: Hunk | null = null;
  for (const line of result.stdout.toString("utf8").split("\n")) {
    if (line.startsWith("@@")) {
      const header = parseHunkHeader(line);
      if (!header) continue;
      current = { ...header, oldLines: [], newLines: [] };
      hunks.push(current);
    } else if (current && line.startsWith("-")) current.oldLines.push(line.slice(1));
    else if (current && line.startsWith("+")) current.newLines.push(line.slice(1));
  }
  return hunks;
};

/** The first line of a hunk side, as a 0-based index into its blob. */
const sideStart = (start: number, count: number): number => (count === 0 ? start : start - 1);

/** Up to `CONTEXT` unchanged lines above and below a hunk on one side. */
const around = (
  lines: readonly string[],
  start: number,
  count: number,
): { above: string[]; below: string[] } => {
  const first = sideStart(start, count);
  return {
    above: lines.slice(Math.max(0, first - CONTEXT), first),
    below: lines.slice(first + count, first + count + CONTEXT),
  };
};

const cut = (text: string, max: number): { text: string; cut: boolean } =>
  text.length > max ? { text: text.slice(0, max), cut: true } : { text, cut: false };

interface RowDraft {
  type: DiffLine["type"];
  oldNumber: number | null;
  newNumber: number | null;
  text: string;
}

/**
 * A change entry's rows: the tracked pair's neighbourhood inside the hunk,
 * then up to two unchanged lines each side. A neighbouring hunk inside that
 * window shows as a change, never as unchanged text.
 */
const changeRows = (
  hunks: readonly Hunk[],
  hunk: Hunk,
  oldBlob: readonly string[],
  newBlob: readonly string[],
  tracked: number,
  predecessor: number | null,
): { rows: RowDraft[]; trackedRow: number } => {
  const oldFirst = sideStart(hunk.oldStart, hunk.oldCount);
  const newFirst = sideStart(hunk.newStart, hunk.newCount);
  const oldAnchor =
    predecessor ?? Math.round((tracked * hunk.oldCount) / Math.max(1, hunk.newCount));
  const rows: RowDraft[] = [];
  // Above the hunk: unchanged lines, or a neighbouring hunk's lines.
  const contextAbove = (): RowDraft[] => {
    const out: RowDraft[] = [];
    let oldAt = oldFirst - 1;
    let newAt = newFirst - 1;
    while (out.length < WINDOW && newAt >= 0 && oldAt >= 0) {
      // A neighbouring change ends here, on either side: a deletion has no
      // new lines, so only its old ones can meet the window.
      const neighbour = hunks.find(
        (h) =>
          h !== hunk &&
          ((h.newCount > 0 && sideStart(h.newStart, h.newCount) + h.newCount - 1 === newAt) ||
            (h.oldCount > 0 && sideStart(h.oldStart, h.oldCount) + h.oldCount - 1 === oldAt)),
      );
      if (neighbour) break;
      out.unshift({
        type: "context",
        oldNumber: oldAt + 1,
        newNumber: newAt + 1,
        text: newBlob[newAt]!,
      });
      oldAt--;
      newAt--;
    }
    return out;
  };
  const contextBelow = (): RowDraft[] => {
    const out: RowDraft[] = [];
    let oldAt = oldFirst + hunk.oldCount;
    let newAt = newFirst + hunk.newCount;
    while (out.length < WINDOW && newAt < newBlob.length && oldAt < oldBlob.length) {
      // A deletion just below: its old lines aren't this line's neighbours.
      const deletion = hunks.some(
        (h) => h !== hunk && h.oldCount > 0 && sideStart(h.oldStart, h.oldCount) === oldAt,
      );
      const neighbour = hunks.find(
        (h) => h !== hunk && sideStart(h.newStart, h.newCount) === newAt && h.newCount > 0,
      );
      if (deletion && !neighbour) break;
      if (neighbour) {
        for (const text of neighbour.newLines.slice(0, WINDOW - out.length)) {
          out.push({ type: "add", oldNumber: null, newNumber: newAt + 1, text });
          newAt++;
        }
        break;
      }
      out.push({
        type: "context",
        oldNumber: oldAt + 1,
        newNumber: newAt + 1,
        text: newBlob[newAt]!,
      });
      oldAt++;
      newAt++;
    }
    return out;
  };
  const shownOld = (i: number): boolean => Math.abs(i - oldAnchor) <= WINDOW;
  const shownNew = (i: number): boolean => Math.abs(i - tracked) <= WINDOW;
  // Unchanged lines only border a window that reaches the hunk's edge: past a
  // trimmed part of the hunk they would read as adjacent when they aren't.
  const reachesTop = (hunk.oldCount === 0 || shownOld(0)) && (hunk.newCount === 0 || shownNew(0));
  const reachesBottom =
    (hunk.oldCount === 0 || shownOld(hunk.oldCount - 1)) &&
    (hunk.newCount === 0 || shownNew(hunk.newCount - 1));
  if (reachesTop) rows.push(...contextAbove());
  hunk.oldLines.forEach((text, i) => {
    if (shownOld(i)) rows.push({ type: "del", oldNumber: oldFirst + i + 1, newNumber: null, text });
  });
  let trackedRow = -1;
  hunk.newLines.forEach((text, i) => {
    if (shownNew(i)) {
      if (i === tracked) trackedRow = rows.length;
      rows.push({ type: "add", oldNumber: null, newNumber: newFirst + i + 1, text });
    }
  });
  if (reachesBottom) rows.push(...contextBelow());
  return { rows, trackedRow };
};

/** Up to two lines each side of `line` (1-based) in `blob`, as one kind of row. */
const windowRows = (
  blob: readonly string[],
  line: number,
  type: DiffLine["type"],
): { rows: RowDraft[]; trackedRow: number } => {
  const from = Math.max(1, line - WINDOW);
  const to = Math.min(blob.length, line + WINDOW);
  const rows: RowDraft[] = [];
  for (let n = from; n <= to; n++) {
    rows.push({
      type,
      oldNumber: type === "del" ? n : null,
      newNumber: type === "del" ? null : n,
      text: blob[n - 1]!,
    });
  }
  return { rows, trackedRow: line - from };
};

/** A commit's summary and author, cut to the popover's bound. */
export const boundCommitText = <T extends { summary: string; author: string }>(
  commit: T,
): { commit: T; cut: boolean } => {
  const summary = cut(commit.summary, META_CHARS);
  const author = cut(commit.author, META_CHARS);
  return {
    commit: { ...commit, summary: summary.text, author: author.text },
    cut: summary.cut || author.cut,
  };
};

/** Cuts long texts, then keeps the entry under `MAX_ENTRY_BYTES` of JSON. */
export const boundEntry = (entry: StepEntry): StepEntry => {
  const metadata = boundCommitText(entry.commit);
  let truncated = entry.truncated || metadata.cut;
  let rows = entry.rows.map((row) => {
    const text = cut(row.text, ROW_CHARS);
    truncated ||= text.cut;
    return { ...row, text: text.text };
  });
  let trackedRow = entry.trackedRow;
  const bounded = (): StepEntry => ({
    ...entry,
    commit: metadata.commit,
    rows,
    trackedRow,
    truncated,
  });
  const size = (): number => Buffer.byteLength(JSON.stringify(bounded()));
  // Over budget: drop rows furthest from the tracked one first, then cut the
  // tracked row's own text by bytes.
  while (size() > MAX_ENTRY_BYTES && rows.length > 1) {
    truncated = true;
    const dropFirst = trackedRow > rows.length - 1 - trackedRow;
    if (dropFirst) {
      rows = rows.slice(1);
      trackedRow--;
    } else rows = rows.slice(0, -1);
  }
  while (size() > MAX_ENTRY_BYTES && rows[trackedRow] && rows[trackedRow]!.text !== "") {
    truncated = true;
    const row = rows[trackedRow]!;
    rows = rows.map((r, i) =>
      i === trackedRow ? { ...r, text: row.text.slice(0, Math.floor(row.text.length / 2)) } : r,
    );
  }
  // Identity alone over budget (oids and paths are never cut: they are
  // navigation targets): the entry goes without rows rather than not at all.
  if (size() > MAX_ENTRY_BYTES) {
    truncated = true;
    rows = [];
    trackedRow = -1;
  }
  return bounded();
};

const commitOf = (blame: BlameLine, ctx: StepContext): StepEntry["commit"] => ({
  oid: blame.oid,
  short: blame.short,
  author: blame.author,
  authorTime: blame.authorTime,
  summary: blame.summary,
  inPr: ctx.prCommits.has(blame.oid),
});

/** A commit's parents, in order; empty for a root. */
const firstParent = async (ctx: StepContext, oid: string): Promise<string | null> => {
  const result = await run(ctx, ["rev-list", "--parents", "-n", "1", oid]);
  await check(ctx, result);
  const [, parent] = result.stdout.toString("utf8").trim().split(/\s+/);
  return parent ?? null;
};

/** Where a line the commit added came from in its parent, if git can tell. */
interface Source {
  oid: string;
  path: string;
  line: number;
}

/** Lines either side of the tracked one the move probe blames with it. */
const PROBE_SPAN = 50;

/**
 * The move probe: blame bounded to `commit` itself (`C^!`), with move and copy
 * detection. A line attributed to a boundary parent came from there.
 *
 * It blames the whole block the commit added around the line (`block`,
 * clamped to `PROBE_SPAN` each way), not the line alone: git's move and copy
 * thresholds (about 20 and 40 alphanumeric characters) apply to each blamed
 * group, so a short line probed by itself is never found.
 *
 * Detection escalates and stops at the first source: files the commit
 * modified (`-C`), then any file of the parent (`-C -C`), then, for deep
 * search only, every file of the parent's history (`-C -C -C`). A file that
 * lost the lines in the same commit explains them better than an untouched
 * duplicate elsewhere, which a wider pass alone could pick.
 */
const probe = async (
  ctx: StepContext,
  commit: string,
  path: string,
  line: number,
  block: { from: number; to: number },
): Promise<Source | null> => {
  const from = Math.max(block.from, line - PROBE_SPAN);
  const to = Math.min(block.to, line + PROBE_SPAN);
  const passes = [
    ["-M", "-C"],
    ["-M", "-C", "-C"],
    ...(ctx.deep ? [["-M", "-C", "-C", "-C"]] : []),
  ];
  const until = Date.now() + PROBE_MS;
  for (const detect of passes) {
    const result = await run(
      ctx,
      blameArgs([
        "--ignore-revs-file",
        "",
        ...detect,
        "-L",
        `${from},${to}`,
        `${commit}^!`,
        "--",
        path,
      ]),
      until - Date.now(),
    );
    await check(ctx, result, [{ rev: commit, path }], until - Date.now());
    const record = parseBlamePorcelain(result.stdout.toString("utf8"), path).find(
      (r) => r.line === line,
    );
    if (record && record.oid !== commit && record.originalLine !== undefined) {
      return { oid: record.oid, path: record.pathAtCommit ?? path, line: record.originalLine };
    }
  }
  return null;
};

/**
 * Whether a line found in the parent still exists after the commit (copied),
 * is gone (moved), or can't be told. The source file's fate comes from the
 * WHOLE comparison: a pathspec would hide where a renamed file went. Its
 * text is then counted in the source file after the commit, wherever it now
 * sits (a source relocated within its own file still survives), leaving out
 * the destination line itself for a move within one file.
 */
export const sourceFate = async (
  ctx: StepContext,
  source: Source,
  commit: string,
  destination: { path: string; line: number },
): Promise<LineHistoryRelation> => {
  const result = await run(ctx, diffArgs(["-M", "--name-status", "-z", source.oid, commit]));
  if (result.status !== 0 && result.status !== 1) await check(ctx, result);
  const fields = result.stdout.toString("utf8").split("\0");
  let after: string | null = source.path;
  for (let i = 0; i < fields.length;) {
    const status = fields[i] ?? "";
    if (status === "") break;
    if (status.startsWith("R") || status.startsWith("C")) {
      const from = fields[i + 1];
      const to = fields[i + 2];
      if (status.startsWith("R") && from === source.path) after = to ?? null;
      i += 3;
    } else {
      if (fields[i + 1] === source.path && status.startsWith("D")) after = null;
      i += 2;
    }
  }
  if (after === null) return "moved";
  const sourceLines = (await linesAt(ctx, source.oid, source.path)) ?? [];
  const text = sourceLines[source.line - 1];
  if (text === undefined) return "moved-or-copied";
  const before = sourceLines.filter((line) => line === text).length;
  const now = ((await linesAt(ctx, commit, after)) ?? []).filter(
    (line, i) => line === text && !(after === destination.path && i + 1 === destination.line),
  ).length;
  if (now === 0) return "moved";
  // Every copy the source held survives: this one was copied. Fewer, but not
  // none: which one moved can't be told.
  return now >= before ? "copied" : "moved-or-copied";
};

const side = (
  oid: string,
  path: string,
  exists: boolean,
  focusLine: number | null,
): LineHistorySide => ({
  oid,
  path,
  exists,
  focusLine,
});

const toRows = (drafts: readonly RowDraft[]): DiffLine[] => drafts.map((row) => ({ ...row }));

/**
 * The entry for the commit `blame` names, and where the walk goes next. Used
 * for every walk step, and for the popover's top (standard blame's record).
 */
/** What the walk's hunk step and `previousLine` make of a line against blame's `previous`. */
type Predecessor =
  /** No hunk holds the line: blame and the diff disagree, or git compared them as binary. */
  | { kind: "outside"; hunks: Hunk[] }
  /** The previous version's blob isn't in the clone. */
  | { kind: "missing" }
  /** The comparison ran out of time. */
  | { kind: "timeout" }
  | {
      kind: "answered";
      answer: Exclude<CorrespondenceAnswer, { kind: "timeout" }>;
      hunks: Hunk[];
      hunk: Hunk;
      before: string[];
      tracked: number;
      /** The hunk's first old line, 0-based. */
      oldFirst: number;
    };

/**
 * Where `line` of `path` at `commit` was in `previous` — the version blame
 * names as the line's predecessor: the hunk holding the line, then
 * `previousLine` within it. The walk's step and "Blame before this change"
 * both answer through this, so they never disagree about a line.
 */
const predecessorOf = async (
  ctx: StepContext,
  previous: { oid: string; path: string },
  commit: string,
  path: string,
  line: number,
  after: readonly string[],
): Promise<Predecessor> => {
  const hunks = await hunksBetween(
    ctx,
    { rev: previous.oid, path: previous.path },
    { rev: commit, path },
  );
  const hunk = hunks.find(
    (h) => h.newCount > 0 && line >= h.newStart && line < h.newStart + h.newCount,
  );
  if (!hunk) return { kind: "outside", hunks };
  const before = await linesAt(ctx, previous.oid, previous.path);
  if (before === null) return { kind: "missing" };
  const tracked = line - hunk.newStart;
  const oldContext = around(before, hunk.oldStart, hunk.oldCount);
  const newContext = around(after, hunk.newStart, hunk.newCount);
  const answer = await correspondWithin(ctx, {
    oldLines: hunk.oldLines,
    newLines: hunk.newLines,
    tracked,
    before: { old: oldContext.above, new: newContext.above },
    after: { old: oldContext.below, new: newContext.below },
    whitespace: whitespaceSignificant(path) ? "eol" : "all",
  });
  if (answer.kind === "timeout") return { kind: "timeout" };
  return {
    kind: "answered",
    answer,
    hunks,
    hunk,
    before,
    tracked,
    oldFirst: sideStart(hunk.oldStart, hunk.oldCount),
  };
};

export const entryFor = async (blame: BlameLine, ctx: StepContext): Promise<StepResult> => {
  const commit = blame.oid;
  const path = blame.pathAtCommit ?? "";
  const line = blame.originalLine ?? blame.line;
  const base = {
    commit: commitOf(blame, ctx),
    whitespaceOnly: false,
    ignoredByBlame: ctx.ignored.has(commit),
    truncated: false,
  };
  const after = await linesAt(ctx, commit, path);
  if (after === null || after[line - 1] === undefined) {
    return {
      kind: "entry",
      entry: boundEntry({
        ...base,
        kind: "first-seen",
        parent: null,
        before: null,
        after: side(commit, path, true, line),
        predecessor: null,
        rows: [],
        trackedRow: -1,
      }),
      next: null,
      ending: "inconsistent",
    };
  }
  const snapshotRows = windowRows(after, line, "context");

  if (!blame.previous) {
    if (blame.shallow) {
      return {
        kind: "entry",
        entry: boundEntry({
          ...base,
          kind: "snapshot",
          parent: null,
          before: null,
          after: side(commit, path, true, line),
          predecessor: null,
          rows: toRows(snapshotRows.rows),
          trackedRow: snapshotRows.trackedRow,
        }),
        next: null,
        ending: "shallow",
      };
    }
    const parent = await firstParent(ctx, commit);
    if (parent === null) {
      return {
        kind: "entry",
        entry: boundEntry({
          ...base,
          kind: "first-seen",
          parent: null,
          before: null,
          after: side(commit, path, true, line),
          predecessor: null,
          rows: toRows(snapshotRows.rows),
          trackedRow: snapshotRows.trackedRow,
        }),
        next: null,
        ending: "first-seen",
      };
    }
    // The file is new in this commit: did the line come from elsewhere?
    return fromElsewhere(
      ctx,
      base,
      blame,
      parent,
      after,
      line,
      side(parent, path, false, null),
      "first-seen",
    );
  }

  const parent = blame.previous.oid;
  const parentPath = blame.previous.path;
  const found = await predecessorOf(ctx, blame.previous, commit, path, line, after);
  if (found.kind === "missing") return { kind: "retry", reason: "unavailable" };
  if (found.kind === "timeout") return { kind: "retry", reason: "paused" };
  if (found.kind === "outside") {
    return {
      kind: "entry",
      entry: boundEntry({
        ...base,
        kind: "change",
        parent,
        before: side(parent, parentPath, true, null),
        after: side(commit, path, true, line),
        predecessor: null,
        rows: toRows(snapshotRows.rows),
        trackedRow: snapshotRows.trackedRow,
      }),
      next: null,
      ending: "inconsistent",
    };
  }
  const { answer, hunks, hunk, before, tracked } = found;
  if (answer.kind === "matched") {
    const previousLine = found.oldFirst + answer.oldIndex + 1;
    const drafted = changeRows(hunks, hunk, before, after, tracked, answer.oldIndex);
    return {
      kind: "entry",
      entry: boundEntry({
        ...base,
        kind: "change",
        parent,
        before: side(parent, parentPath, true, previousLine),
        after: side(commit, path, true, line),
        predecessor: { oid: parent, path: parentPath, line: previousLine },
        confidence: answer.confidence,
        shape: answer.shape,
        ...(answer.joinedCount === undefined ? {} : { joinedCount: answer.joinedCount }),
        whitespaceOnly: answer.whitespaceOnly,
        rows: toRows(drafted.rows),
        trackedRow: drafted.trackedRow,
      }),
      next: { rev: parent, path: parentPath, line: previousLine },
      ending: null,
    };
  }
  if (answer.kind === "insertion" || answer.kind === "no-match") {
    return fromElsewhere(
      ctx,
      base,
      blame,
      parent,
      after,
      line,
      side(parent, parentPath, true, null),
      answer.kind === "insertion" ? "first-seen" : "unclear-rewritten",
      { hunks, hunk, before, tracked },
    );
  }
  const drafted = changeRows(hunks, hunk, before, after, tracked, null);
  return {
    kind: "entry",
    entry: boundEntry({
      ...base,
      kind: "change",
      parent,
      before: side(parent, parentPath, true, null),
      after: side(commit, path, true, line),
      predecessor: null,
      rows: toRows(drafted.rows),
      trackedRow: drafted.trackedRow,
    }),
    next: null,
    ending: answer.kind === "ambiguous" ? "unclear-ambiguous" : "unclear-too-large",
  };
};

/**
 * The line was added by the commit (or its file is new): ask the move probe.
 * A source gives a change entry that continues there; none ends the walk.
 */
const fromElsewhere = async (
  ctx: StepContext,
  base: Pick<StepEntry, "commit" | "whitespaceOnly" | "ignoredByBlame" | "truncated">,
  blame: BlameLine,
  parent: string,
  after: readonly string[],
  line: number,
  beforeSide: LineHistorySide,
  ending: "first-seen" | "unclear-rewritten",
  change?: { hunks: Hunk[]; hunk: Hunk; before: string[]; tracked: number },
): Promise<StepResult> => {
  const commit = blame.oid;
  const path = blame.pathAtCommit ?? "";
  const block = change
    ? { from: change.hunk.newStart, to: change.hunk.newStart + change.hunk.newCount - 1 }
    : { from: 1, to: after.length };
  const source = await probe(ctx, commit, path, line, block);
  if (source) {
    const relation = await sourceFate(ctx, source, commit, { path, line });
    const sourceLines = (await linesAt(ctx, source.oid, source.path)) ?? [];
    const from = windowRows(sourceLines, source.line, "del");
    const to = windowRows(after, line, "add");
    return {
      kind: "entry",
      entry: boundEntry({
        ...base,
        kind: "change",
        parent: source.oid,
        before: beforeSide,
        after: side(commit, path, true, line),
        predecessor: { oid: source.oid, path: source.path, line: source.line },
        source: { ...source, relation },
        rows: toRows([...from.rows, ...to.rows]),
        trackedRow: from.rows.length + to.trackedRow,
      }),
      next: { rev: source.oid, path: source.path, line: source.line },
      ending: null,
    };
  }
  const drafted = change
    ? changeRows(change.hunks, change.hunk, change.before, after, change.tracked, null)
    : windowRows(after, line, "add");
  return {
    kind: "entry",
    entry: boundEntry({
      ...base,
      kind: ending === "first-seen" ? "first-seen" : "change",
      parent,
      before: beforeSide,
      after: side(commit, path, true, line),
      predecessor: null,
      rows: toRows(drafted.rows),
      trackedRow: drafted.trackedRow,
    }),
    next: null,
    ending,
  };
};

/**
 * Runs `work`, turning the walk's own failure kinds into step outcomes. A
 * cancelled walk and a missing clone propagate: neither is about this step.
 */
const outcome = async (ctx: StepContext, work: () => Promise<StepResult>): Promise<StepResult> => {
  try {
    return await work();
  } catch (error) {
    if (ctx.signal.aborted || error instanceof RepoMissingError) throw error;
    if (error instanceof StepTimeout) return { kind: "retry", reason: "paused" };
    if (error instanceof ObjectMissing) {
      return { kind: "retry", reason: "unavailable", message: error.message };
    }
    return { kind: "error", message: responseErrorText(error, null) };
  }
};

/** One step of the walk from `state`. */
export const step = (state: WalkState, ctx: StepContext): Promise<StepResult> =>
  outcome(ctx, async () => {
    const blame = await blameOne(ctx, state);
    if (!blame)
      return {
        kind: "error",
        message: `git blame returned nothing for ${state.path}:${state.line}`,
      };
    return entryFor(blame, ctx);
  });

/** The popover's top: what standard blame's commit did to the line. */
export const topEntry = (blame: BlameLine, ctx: StepContext): Promise<StepResult> =>
  outcome(ctx, () => entryFor(blame, ctx));

/** A line-before request naming a file or line the commit doesn't have. */
export class LineBeforeInputError extends Error {}

/**
 * The blamed record of one line, bounded to `commit` itself (`C^!`): a line
 * the commit changed is the commit's, with blame's `previous`; a line it
 * didn't is attributed to the parent blame went through, at its line there.
 * Git's own rule for which parent, for merges too.
 */
const blameInCommit = async (
  ctx: StepContext,
  commit: string,
  path: string,
  line: number,
): Promise<BlameLine | null> => {
  const result = await run(
    ctx,
    blameArgs(["--ignore-revs-file", "", "-L", `${line},${line}`, `${commit}^!`, "--", path]),
  );
  await check(ctx, result, [{ rev: commit, path }]);
  return parseBlamePorcelain(result.stdout.toString("utf8"), path, ctx.shallowRoots)[0] ?? null;
};

/**
 * Where `line` of `path` at `commit` was in the commit's parent ("Blame
 * before this change"): blame names the parent and the line's version there,
 * and the walk's own step (`predecessorOf`) places it — no move probe, no
 * further steps, so the walk and this never disagree about a line. Without
 * an accepted mapping the answer is positional and says so (`nearest`).
 * Running out of time, or a missing object, is a retry, never an answer.
 */
export const lineBefore = async (
  ctx: StepContext,
  commit: string,
  path: string,
  line: number,
): Promise<LineBeforePayload> => {
  try {
    const after = await linesAt(ctx, commit, path);
    if (after === null) throw new LineBeforeInputError(`${path} doesn't exist at ${commit}`);
    if (line > after.length) {
      throw new LineBeforeInputError(`${path} has ${after.length} lines at ${commit}, not ${line}`);
    }
    /** The one rule the blame gutter uses too, from this commit's own facts. */
    const earliest = async (shallow: boolean) =>
      noEarlierVersion({
        shallow,
        root: !shallow && (await firstParent(ctx, commit)) === null,
        previous: false,
      }) ?? "created";
    if (ctx.shallowRoots.has(commit)) return { kind: "none", reason: await earliest(true) };
    const blame = await blameInCommit(ctx, commit, path, line);
    if (!blame) throw new Error(`git blame returned nothing for ${path}:${line}`);
    // The commit didn't change this line: it is where blame found it.
    if (blame.oid !== commit) {
      return {
        kind: "exact",
        parent: blame.oid,
        path: blame.pathAtCommit ?? path,
        line: blame.originalLine ?? line,
        confidence: "exact",
      };
    }
    if (!blame.previous) return { kind: "none", reason: await earliest(false) };
    const { oid: parent, path: parentPath } = blame.previous;
    const found = await predecessorOf(ctx, blame.previous, commit, path, line, after);
    if (found.kind === "missing") return { kind: "retry", reason: "unavailable" };
    if (found.kind === "timeout") return { kind: "retry", reason: "paused" };
    if (found.kind === "outside") {
      // Changed, yet in no text hunk: git compared the versions as binary.
      return { kind: "none", reason: "binary" };
    }
    const { answer, hunk, before } = found;
    if (answer.kind === "matched") {
      return {
        kind: answer.confidence === "likely" ? "likely" : "exact",
        parent,
        path: parentPath,
        line: found.oldFirst + answer.oldIndex + 1,
        confidence: answer.confidence,
        shape: answer.shape,
      };
    }
    const nearest = Math.min(Math.max(1, hunk.oldStart), Math.max(1, before.length));
    return { kind: "nearest", parent, path: parentPath, line: nearest };
  } catch (error) {
    if (ctx.signal.aborted) throw error;
    if (error instanceof ObjectMissing) return { kind: "retry", reason: "unavailable" };
    if (error instanceof StepTimeout) return { kind: "retry", reason: "paused" };
    throw error;
  }
};

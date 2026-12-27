// GET .../line-history: one page of a line's history as NDJSON (design
// 2026-10-03 §2.7). The server validates and prepares everything before the
// first byte; once streaming, every outcome — more, an ending, a pause, a
// stale walk, an error — is the page's last record, `end`.

import type { ServerResponse } from "node:http";

import type {
  LineHistoryEndReason,
  LineHistoryEntry,
  LineHistoryRecord,
  LineHistoryStart,
  LineHistoryTop,
} from "@purr/api-types";

import { requireSnapshot, type RouteChange } from "./changeRoutes.ts";
import { correspondenceService, type CorrespondenceService } from "./correspondenceService.ts";
import type { ChangeRef } from "./providers/dispatch.ts";
import { responseErrorText } from "./responseErrors.ts";
import { requireKnownPath, requireKnownRev, resolveRev } from "./routeReads.ts";
import { BadRequest } from "./scope.ts";
import {
  BlameConfigError,
  readIgnoreList,
  RepoMissingError,
  shallowRoots,
  standardBlame,
  type StandardBlame,
} from "./git.ts";
import { boundCommitText, topEntry } from "./lineHistory.ts";
import {
  producerFor,
  STEP_MS,
  type IndexOutcome,
  type ProducerDeps,
  type ProducerSession,
  type Subscription,
} from "./lineHistoryProducer.ts";

export interface LineHistoryParams {
  start: LineHistoryStart;
  deep: boolean;
  walk: string | null;
  from: number;
  visible: 1 | 3 | 10;
  ws: "hide" | "show";
  ignored: "collapse" | "show";
}

/** Thrown for a malformed request, before any byte is sent (a 400). */
export class LineHistoryParamError extends Error {}

const isOneOf = <T extends string>(value: string, allowed: readonly T[]): value is T =>
  allowed.some((option) => option === value);

const oneOf = <T extends string>(
  raw: string | null,
  allowed: readonly T[],
  name: string,
  fallback: T,
): T => {
  if (raw === null) return fallback;
  if (isOneOf(raw, allowed)) return raw;
  throw new LineHistoryParamError(`${name} must be one of ${allowed.join(", ")}, got: ${raw}`);
};

const positive = (raw: string | null, name: string, min: number): number => {
  const value = Number(raw);
  if (raw === null || !Number.isInteger(value) || value < min || value > 10_000_000) {
    throw new LineHistoryParamError(`${name} must be an integer ≥ ${min}, got: ${String(raw)}`);
  }
  return value;
};

/**
 * The page's parameters. `path` and `rev` are checked against the session by
 * the caller (`requireKnownPath`, `requireKnownRev`).
 */
export const parseLineHistoryParams = (url: URL, rev: string, path: string): LineHistoryParams => {
  const visibleRaw = oneOf(url.searchParams.get("visible"), ["1", "3", "10"], "visible", "3");
  const visible = visibleRaw === "1" ? 1 : visibleRaw === "10" ? 10 : 3;
  return {
    start: {
      rev,
      path,
      line: positive(url.searchParams.get("line"), "line", 1),
      side: oneOf(url.searchParams.get("side"), ["LEFT", "RIGHT"], "side", "RIGHT"),
    },
    deep: oneOf(url.searchParams.get("deep"), ["0", "1"], "deep", "0") === "1",
    walk: url.searchParams.get("walk"),
    from:
      url.searchParams.get("from") === null ? 0 : positive(url.searchParams.get("from"), "from", 0),
    visible,
    ws: oneOf(url.searchParams.get("ws"), ["hide", "show"], "ws", "show"),
    ignored: oneOf(url.searchParams.get("ignored"), ["collapse", "show"], "ignored", "collapse"),
  };
};

/** A page ends once one of these is reached, checked between steps. */
const PAGE_STEPS = 25;
const PAGE_BYTES = 256 * 1024;
const PAGE_MS = 5000;

const collapseReason = (
  entry: LineHistoryEntry,
  params: LineHistoryParams,
): "whitespace" | "ignored" | null => {
  if (params.ws === "hide" && entry.whitespaceOnly) return "whitespace";
  if (params.ignored === "collapse" && entry.ignoredByBlame) return "ignored";
  return null;
};

export interface LineHistoryRouteDeps extends Omit<ProducerDeps, "correspond"> {
  correspond: CorrespondenceService;
}

/**
 * Streams one page. Resolves once the page's `end` is written, or once the
 * client went away (the page's subscription and its top are then cancelled).
 * Standard blame runs before the first byte: a repository whose blame can't
 * run at all (`BlameConfigError`) is the request's error, not the stream's.
 */
export const serveLineHistory = async (
  res: ServerResponse,
  session: ProducerSession,
  params: LineHistoryParams,
  deps: LineHistoryRouteDeps,
): Promise<void> => {
  const now = deps.now ?? Date.now;
  const started = now();
  // A client that left while the request was prepared never fires `close` again.
  if (res.destroyed || res.writableEnded) return;
  // The page's own cancellation: leaving stops its top as well as its steps.
  const request = new AbortController();
  let finished = false;
  let subscription: Subscription | null = null;
  res.on("close", () => {
    if (finished) return;
    request.abort(new Error("the client went away"));
    subscription?.close();
  });
  const gone = (): boolean => request.signal.aborted;

  const producer = await producerFor(session, { start: params.start, deep: params.deep }, deps);
  let blame: StandardBlame | null = null;
  let blameFailure: string | null = null;
  if (params.from === 0) {
    try {
      blame = await standardBlame(
        session.dir,
        params.start.rev,
        params.start.path,
        { from: params.start.line, to: params.start.line },
        { ignoreRevs: params.ignored === "collapse", signal: request.signal },
      );
    } catch (error) {
      if (gone()) return;
      if (error instanceof BlameConfigError || error instanceof RepoMissingError) throw error;
      blameFailure = responseErrorText(error, null);
    }
  }
  if (gone()) return;
  const page = producer.subscribe();
  subscription = page;

  let sent = 0;
  const write = (record: LineHistoryRecord): void => {
    const line = `${JSON.stringify(record)}\n`;
    sent += Buffer.byteLength(line);
    res.write(line);
  };
  const end = (reason: LineHistoryEndReason, nextIndex: number, message?: string): void => {
    write({ kind: "end", reason, nextIndex, ...(message === undefined ? {} : { message }) });
    finished = true;
    page.close();
    res.end();
  };
  /** A step's outcome other than an entry, as the page's end. */
  const endWith = (outcome: Exclude<IndexOutcome, { kind: "entry" }>, index: number): void => {
    if (outcome.kind === "end") return end(outcome.reason, index);
    if (outcome.kind === "stale") return end("stale", index);
    if (outcome.kind === "retry") return end(outcome.reason, index, outcome.message);
    return end("error", index, outcome.message);
  };

  res.writeHead(200, {
    "content-type": "application/x-ndjson; charset=utf-8",
    "cache-control": "no-store",
    "x-content-type-options": "nosniff",
  });
  write({
    kind: "walk",
    id: producer.id,
    history: producer.state === "full" ? "full" : "shallow",
    start: params.start,
    deep: params.deep,
  });
  if (params.walk !== null && params.walk !== producer.id) return end("stale", 0);

  // The top's commit: the walk's first entry isn't repeated when it's the same.
  let topCommit: string | null = null;
  try {
    if (params.from === 0) {
      const first = await page.at(0);
      if (gone()) return;
      // The walk's own answer first: a step that can be retried stays retryable.
      if (first.kind !== "entry" && first.kind !== "end") return endWith(first, 0);
      if (!blame) return end("error", 0, blameFailure ?? "git blame returned nothing");
      const top = await topOf(session, params, blame, first, deps, request.signal);
      if (gone()) return;
      topCommit = top.blame.oid;
      write({
        kind: "blame",
        top: {
          ...top,
          sameAsFirst: first.kind === "entry" && first.entry.commit.oid === top.blame.oid,
        },
      });
    }
    let index = params.from;
    let visible = 0;
    let steps = 0;
    // The collapsed run the page is in, if any.
    const runs: { open: { from: number; reason: "whitespace" | "ignored" } | null } = {
      open: null,
    };
    const closeRun = (to: number): void => {
      const open = runs.open;
      if (open) write({ kind: "collapsed", from: open.from, to, reason: open.reason });
      runs.open = null;
    };
    for (;;) {
      if (gone()) return;
      if (page.endingAt(index)) {
        // Confirmed against the history before it is told.
        const outcome = await page.at(index);
        if (gone()) return;
        if (outcome.kind !== "entry") {
          closeRun(index);
          return endWith(outcome, index);
        }
      }
      // Every limit waits for one step: a page always moves the walk on.
      if (
        visible >= params.visible ||
        steps >= PAGE_STEPS ||
        (steps > 0 && sent >= PAGE_BYTES) ||
        (steps > 0 && now() - started >= PAGE_MS)
      ) {
        closeRun(index);
        return end("more", index);
      }
      const outcome = await page.at(index);
      if (gone()) return;
      if (outcome.kind !== "entry") {
        closeRun(index);
        return endWith(outcome, index);
      }
      const reason = collapseReason(outcome.entry, params);
      if (reason !== runs.open?.reason) closeRun(index);
      write({ kind: "entry", entry: outcome.entry });
      steps++;
      if (reason) runs.open ??= { from: index, reason };
      else if (!(index === 0 && outcome.entry.commit.oid === topCommit)) visible++;
      index++;
    }
  } catch (error) {
    if (gone()) return;
    return end("error", params.from, responseErrorText(error, null));
  }
};

/**
 * The top: standard blame's line, and what its commit did to the line. When
 * the walk's first entry is that commit, it is that entry — the walk's search
 * found it, and a second, shallower search could only say less.
 */
const topOf = async (
  session: ProducerSession,
  params: LineHistoryParams,
  blame: StandardBlame,
  first: IndexOutcome,
  deps: LineHistoryRouteDeps,
  signal: AbortSignal,
): Promise<Omit<LineHistoryTop, "sameAsFirst">> => {
  const { start } = params;
  const line = blame.lines[0];
  if (!line) throw new Error(`git blame returned nothing for ${start.path}:${start.line}`);
  const bounded = boundCommitText(line).commit;
  const facts = {
    ignoredRevs: blame.ignoredRevs,
    ignoredUnavailable: blame.ignoredUnavailable,
    ignoredInvalid: blame.ignoredInvalid,
    ignoreList: blame.ignoreList,
  };
  if (first.kind === "entry" && first.entry.commit.oid === line.oid) {
    return { blame: bounded, entry: { ...first.entry, index: -1 }, ...facts };
  }
  const result = await topEntry(line, {
    dir: session.dir,
    deep: params.deep,
    prCommits: new Set(session.pr.commits.map((c) => c.oid)),
    ignored: new Set((await readIgnoreList(start.rev, session.dir)).revs),
    shallowRoots: await shallowRoots(session.dir),
    signal,
    deadline: (deps.now ?? Date.now)() + STEP_MS,
    correspond: deps.correspond,
  });
  return {
    blame: bounded,
    entry: result.kind === "entry" ? { ...result.entry, index: -1 } : null,
    ...facts,
  };
};

/**
 * A line's history (blame through its commits), streamed: the same for every change, read in
 * its session's clone against the snapshot the request was made on.
 */
export const lineHistoryRoute = async (
  res: ServerResponse,
  url: URL,
  body: unknown,
  id: ChangeRef,
  change: RouteChange,
  snapshot: string | null,
): Promise<void> => {
  const { session } = change;
  // Checked once, before it streams.
  requireSnapshot(snapshot, () => session.snapshotId);
  try {
    await change.host.prepareScopes(id, session, url, body, "GET line-history");
    const known = await requireKnownRev(session, url.searchParams.get("rev"));
    // The walk id hashes the start: one commit, one spelling (`B^` and B's parent's oid).
    const rev = await resolveRev(session.dir, known);
    if (!rev) throw new BadRequest(`unknown revision: ${known}`);
    const path = await requireKnownPath(change, url.searchParams.get("path"));
    let params: LineHistoryParams;
    try {
      params = parseLineHistoryParams(url, rev, path);
    } catch (error) {
      if (error instanceof LineHistoryParamError) throw new BadRequest(error.message);
      throw error;
    }
    change.host.ensureHistory(session);
    return await serveLineHistory(res, session, params, {
      correspond: correspondenceService(),
    });
  } catch (error) {
    // Blame can't run in this repository at all: the request's 400.
    if (error instanceof BlameConfigError && !res.headersSent) {
      throw new BadRequest(error.message);
    }
    throw error;
  }
};

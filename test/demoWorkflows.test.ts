// The review workflows each demo scenario exists to show, run end to end against the demo provider
// as the launcher registers it: the move its change makes, found and compared; a value followed
// into the moved function; a definition peeked where the scenario offers one; and lines marked on
// the first version kept through the author's push, with "Since my review" showing only the fix;
// the seeded suggestion being that fix, and Shift+X on it revealing the rest of its function.
// Every place comes from the session's own targets, so one test holds every language to the same
// bar. `PURR_DEMO_SCENARIO` (ids, comma or space separated) narrows the run: `demo:validate`.

import { spawnSync } from "node:child_process";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import {
  CLIENT_PROTOCOL,
  CLIENT_PROTOCOL_HEADER,
  DEMO_PROVIDER,
  type BlobPayload,
  type BootPayload,
  type CodeMove,
  type DefinitionPayload,
  type DemoTourPayload,
  type DiffResponse,
  type FileSymbolsPayload,
  type MarksPayload,
  type MoveComparisonResponse,
  type MovesResponse,
  type RabbitHoleEdge,
  type RabbitHolePayload,
  type RangeViewPayload,
} from "@purr/api-types";
import { findOutlineSymbol, hunkLabel } from "@purr/symbols";
import { parseComment } from "../web/src/lib/suggestions.ts";
import { demoRegistration } from "../src/providers/demo/provider.ts";
import { discoverDemoScenarios } from "../src/providers/demo/scenarios.ts";
import { startServer } from "../src/server.ts";
import { fakeGitHub } from "./helpers/fakeGitHub.ts";
import { fetchWithoutClient } from "./helpers/currentClient.ts";
import { getBuilderEnv } from "./helpers/fixtureGit.ts";
import { withEnv } from "./helpers/env.ts";
import { tmpDir } from "./helpers/tmp.ts";

/** A `GET blob` answer within the file view's size limit. */
type ShownBlob = Extract<BlobPayload, { content: string }>;

/** The scenarios this run covers: every one, or those `PURR_DEMO_SCENARIO` names. */
const SCENARIO_DATA = (await discoverDemoScenarios()).scenarios;
const SCENARIOS = SCENARIO_DATA.map(({ id }) => id);
const WANTED = (process.env.PURR_DEMO_SCENARIO ?? "").split(/[\s,]+/).filter((id) => id !== "");
const scenarios = WANTED.length === 0 ? SCENARIOS : SCENARIOS.filter((id) => WANTED.includes(id));

/** What this suite reads of the demo's session: its heads, review and tour. */
interface Session {
  head: string;
  base: string;
  commits: { oid: string }[];
  lastReview: { reviewedOid: string } | null;
  provider: { demo: DemoTourPayload };
}

/** One scenario's change, opened on a server of its own. */
interface Opened {
  base: string;
  /** `/api/pr/<locator>`. */
  path: string;
  get: <T>(tail: string) => Promise<T>;
  post: (tail: string, body: unknown) => Promise<void>;
}

const answer = async <T>(res: Response, what: string): Promise<T> => {
  const text = await res.text();
  assert.equal(res.status, 200, `${what}: ${text}`);
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- the server's own JSON answer
  return JSON.parse(text) as T;
};

/** A server with the demo registered as the launcher registers it, opened on `scenario`. */
const open = async (t: TestContext, scenario: string): Promise<Opened> => {
  withEnv(t, {
    PURR_STATE_DIR: tmpDir(t, "purr-demo-flow-state-"),
    PURR_CACHE_DIR: tmpDir(t, "purr-demo-flow-cache-"),
    PURR_GC: "0",
  });
  const gh = fakeGitHub(t, { login: "octocat" });
  const server = await startServer({
    initial: null,
    port: 0,
    open: false,
    github: gh.github,
    connectivity: gh.connectivity,
    providers: new Map([[DEMO_PROVIDER, demoRegistration()]]),
  });
  t.after(() => server.close());
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const base = `http://127.0.0.1:${address.port}`;
  const boot = await answer<BootPayload>(await fetch(`${base}/api/boot`), "boot");
  const offers = boot.localChanges.filter((offer) => offer.tour);
  const offer = offers.find((o) => o.scenario?.id === scenario);
  assert.ok(
    offer,
    `no demo offer for scenario ${scenario}; offered: ${offers.map((o) => JSON.stringify(o)).join(", ")}`,
  );
  const path = `/api/pr/${encodeURIComponent(offer.ref.locator)}`;
  return {
    base,
    path,
    get: async <T>(tail: string): Promise<T> =>
      answer<T>(await fetch(`${base}${path}${tail}`), `GET ${tail}`),
    post: async (tail, body) => {
      await answer<unknown>(
        await fetchWithoutClient(`${base}${path}${tail}`, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            [CLIENT_PROTOCOL_HEADER]: CLIENT_PROTOCOL,
          },
          body: JSON.stringify(body),
        }),
        `POST ${tail}`,
      );
    },
  };
};

const query = (params: Record<string, string | number | boolean | undefined>): string => {
  const search = new URLSearchParams();
  for (const [key, value] of Object.entries(params)) {
    if (value !== undefined) search.set(key, String(value));
  }
  return `?${search.toString()}`;
};

/** `read` again until `settled` holds of its answer: background analyses finish on their own. */
const settle = async <T>(
  read: () => Promise<T>,
  settled: (value: T) => boolean,
  what: string,
): Promise<T> => {
  const deadline = Date.now() + 30_000;
  for (;;) {
    const value = await read();
    if (settled(value)) return value;
    assert.ok(Date.now() < deadline, `${what} did not settle: ${JSON.stringify(value)}`);
    await new Promise((done) => setTimeout(done, 50));
  }
};

const contains = (range: { startLine: number; endLine: number }, line: number): boolean =>
  range.startLine <= line && line <= range.endLine;

/** The head scope's settled moves, and the one carrying the tour's moved function. */
const movedFunction = async (
  change: Opened,
  session: Session,
): Promise<{ moves: MovesResponse; move: CodeMove }> => {
  const { movedSource, movedTarget } = session.provider.demo.targets;
  const moves = await settle(
    () => change.get<MovesResponse>("/moves"),
    (found) => found.complete,
    "the head scope's moves",
  );
  assert.equal(moves.limited, false);
  const move = moves.moves.find(
    (m) =>
      m.source.path === movedSource.path &&
      contains(m.source, movedSource.line) &&
      m.target.path === movedTarget.path &&
      contains(m.target, movedTarget.line),
  );
  assert.ok(
    move,
    `no move from ${movedSource.path}:${movedSource.line} to ${movedTarget.path}:${movedTarget.line}; found ${JSON.stringify(moves.moves)}`,
  );
  return { moves, move };
};

/** The moved function's lines in its new file, as the tour names them. */
const targetSpan = ({
  movedTarget,
}: DemoTourPayload["targets"]): {
  startLine: number;
  endLine: number;
} => ({ startLine: movedTarget.line, endLine: movedTarget.endLine });

const blobAt = (change: Opened, rev: string, path: string): Promise<ShownBlob> =>
  change.get<ShownBlob>(`/blob${query({ rev, path })}`);

/** `text`'s lines with runs of whitespace collapsed: what a whitespace-only edit leaves alone. */
const meaning = (lines: readonly string[]): string[] =>
  lines.map((line) => line.trim().replace(/\s+/g, " ")).filter((line) => line !== "");

for (const scenario of scenarios) {
  void test(`${scenario}: the change's moved function is found as a move, and Compare shows its behaviour change`, async (t) => {
    const change = await open(t, scenario);
    const session = await change.get<Session>("/session");
    const { movedTarget, behaviorChange } = session.provider.demo.targets;
    const { moves, move } = await movedFunction(change, session);
    // An edited move: the function did not only change files.
    assert.equal(move.kind, "edited", JSON.stringify(move));
    // A whole function, matched by name, the whole of it in its new place.
    assert.equal(move.symbol?.newName, movedTarget.symbol, JSON.stringify(move));
    assert.ok(contains(move.target, movedTarget.endLine), JSON.stringify(move));
    const comparison = await change.get<MoveComparisonResponse>(
      `/moves/compare${query({ id: move.id, base: moves.base, head: moves.head })}`,
    );
    assert.equal(comparison.move.id, move.id);
    assert.notDeepEqual(
      meaning(comparison.sourceLines),
      meaning(comparison.targetLines),
      "Compare shows only whitespace changing",
    );
    // The behaviour change the tour asks the reviewer to find sits in the moved function, and
    // is new there: not a line the function had before it moved.
    assert.equal(behaviorChange.path, move.target.path);
    assert.ok(contains(move.target, behaviorChange.line), JSON.stringify(behaviorChange));
    assert.ok(contains(move.target, behaviorChange.endLine), JSON.stringify(behaviorChange));
    const head = await blobAt(change, session.head, behaviorChange.path);
    const source = new Set(meaning(comparison.sourceLines));
    const spanLines = head.lines.slice(behaviorChange.line - 1, behaviorChange.endLine);
    // Compare shows those very lines, where they sit in the moved function.
    const offset = behaviorChange.line - move.target.startLine;
    assert.deepEqual(comparison.targetLines.slice(offset, offset + spanLines.length), spanLines);
    const changed = meaning(spanLines);
    assert.ok(
      changed.some((line) => !source.has(line)),
      `the behaviour change ${JSON.stringify(changed)} is all in the moved-from source`,
    );
  });

  void test(`${scenario}: the value the tour follows flows into a call of the moved function`, async (t) => {
    const change = await open(t, scenario);
    const session = await change.get<Session>("/session");
    const { targets } = session.provider.demo;
    const { valueFlow, movedTarget } = targets;
    const span = targetSpan(targets);
    const flow = await change.get<RabbitHolePayload>(
      `/rabbit-hole${query({
        scope: "head",
        path: valueFlow.path,
        line: valueFlow.line,
        column: valueFlow.column,
        direction: "down",
      })}`,
    );
    assert.equal(flow.complete, true, JSON.stringify(flow.truncations));
    assert.notEqual(flow.language, null);
    assert.equal(flow.binding.name, valueFlow.symbol);
    assert.equal(flow.fileInDiff, true);
    const start = flow.appearances[flow.initialAppearanceIndex];
    assert.ok(start, JSON.stringify(flow));
    assert.equal(start.line, valueFlow.line);
    assert.ok(["def", "write"].includes(start.role), `starts at a ${start.role}`);
    // Later, it is passed as an argument to the moved function: that appearance's own edge lands
    // inside the function, in its new file.
    const passed = flow.appearances.filter((a) => a.line > valueFlow.line && a.role === "arg");
    const intoMoved = passed
      .flatMap((a) => a.edges)
      .find(
        (edge: RabbitHoleEdge) =>
          edge.direction === "down" &&
          edge.targetPath === movedTarget.path &&
          contains(span, edge.targetLine),
      );
    assert.ok(
      intoMoved,
      `no argument of ${valueFlow.symbol} flows into ${movedTarget.path}:${span.startLine}-${span.endLine}: ${JSON.stringify(passed.map((a) => [a.line, a.edges.map((e) => [e.targetPath, e.targetLine])]))}`,
    );
    // Following it, as the panel does, opens the value inside the moved function.
    const { cursor } = intoMoved;
    const inside = await change.get<RabbitHolePayload>(
      `/rabbit-hole${query({
        scope: "head",
        path: cursor.path,
        line: cursor.line,
        column: cursor.column,
        direction: "down",
        paramIndex: cursor.paramIndex,
        memberName: cursor.memberName,
        keywordName: cursor.keywordName,
        elementCarrier: cursor.elementCarrier,
        transferLabel: cursor.transferLabel,
        returnTo: cursor.returnTo && JSON.stringify(cursor.returnTo),
        returnStack: cursor.returnStack && JSON.stringify(cursor.returnStack),
      })}`,
    );
    assert.equal(inside.path, movedTarget.path);
    assert.equal(inside.binding.name, intoMoved.targetSymbol);
    assert.ok(
      inside.appearances.some((a) => contains(span, a.line) && a.line > span.startLine),
      `the value is never used inside the moved function: ${JSON.stringify(inside.appearances.map((a) => [a.line, a.role]))}`,
    );
  });

  void test(`${scenario}: a definition peek at the tour's call site lands on its definition`, async (t) => {
    const change = await open(t, scenario);
    const session = await change.get<Session>("/session");
    const { movedTarget, definition } = session.provider.demo.targets;
    if (definition === null) {
      t.skip(`${scenario} offers no definition step`);
      return;
    }
    const peek = await change.get<DefinitionPayload>(
      `/definition${query({
        scope: "head",
        path: definition.path,
        line: definition.line,
        column: definition.column,
      })}`,
    );
    assert.equal(peek.complete, true);
    assert.equal(peek.name, definition.symbol);
    // One answer, no list to pick from: the peek opens it.
    assert.equal(peek.candidates.length, 1, JSON.stringify(peek.candidates));
    const [found] = peek.candidates;
    assert.ok(found);
    if (definition.symbol === movedTarget.symbol) {
      // The moved function where it now lives, found as the change's own.
      assert.deepEqual(
        { path: found.path, line: found.line },
        {
          path: movedTarget.path,
          line: movedTarget.line,
        },
      );
      assert.notEqual(found.prStatus, "none");
    } else {
      const there = await blobAt(change, session.head, found.path);
      assert.ok(there.lines[found.line - 1]?.includes(definition.symbol), JSON.stringify(found));
    }
  });

  void test(`${scenario}: lines marked on the first version stay marked through the author's push, and Since my review shows only the fix, unreviewed`, async (t) => {
    const change = await open(t, scenario);
    const first = await change.get<Session>("/session");
    const reviewed = first.lastReview?.reviewedOid;
    assert.equal(reviewed, first.head, "the viewer reviewed the first version");
    // The viewer reads every line of every file the first version changes, and marks it.
    const firstDiff = await change.get<DiffResponse>("/diff");
    const firstBlobs = new Map<string, ShownBlob>();
    for (const { path } of firstDiff.files) {
      if (path !== null) firstBlobs.set(path, await blobAt(change, first.head, path));
    }
    await change.post("/marks/batch", {
      mode: "shown",
      scope: "head",
      expectedBase: first.base,
      expectedHead: first.head,
      changes: [...firstBlobs].map(([path, blob]) => ({
        path,
        side: "RIGHT",
        start: 1,
        end: blob.totalLines,
        on: true,
      })),
    });
    const before = await settle(
      () => change.get<MarksPayload>(`/marks${query({ scope: "head" })}`),
      (marks) => marks.complete,
      "the first version's marks",
    );
    for (const path of firstBlobs.keys()) {
      assert.ok((before.coverage[path]?.newLines.length ?? 0) > 0, `${path} reads unmarked`);
    }

    await change.post(`/${DEMO_PROVIDER}/push`, {});
    const pushed = await change.get<Session>("/session");
    assert.notEqual(pushed.head, first.head);
    assert.equal(pushed.lastReview?.reviewedOid, reviewed);
    // The push is the first version's commits again on main's tip, then the fixes.
    const rebasedTip = pushed.commits[first.commits.length - 1]?.oid;
    assert.ok(rebasedTip !== undefined && pushed.commits.length > first.commits.length);

    // What the fixes changed, line by line: the oracle, read with git, not purr.
    const scratch = tmpDir(t, "purr-demo-flow-diff-");
    const fixAdded = new Map<string, Set<number>>();
    const fixRemoved = new Map<string, Set<number>>();
    const pushedDiff = await change.get<DiffResponse>("/diff");
    const paths = new Set([...firstBlobs.keys(), ...pushedDiff.files.flatMap((f) => f.path ?? [])]);
    const pushedBlobs = new Map<string, ShownBlob>();
    for (const path of paths) {
      const now = await blobOrNull(change, pushed.head, path);
      if (now === null) continue;
      pushedBlobs.set(path, now);
      const rebased = await blobOrNull(change, rebasedTip, path);
      if (rebased?.content === now.content) continue;
      const fixed = lineMap(scratch, rebased?.content ?? "", now.content);
      fixAdded.set(path, fixed.added);
      fixRemoved.set(path, fixed.removed);
    }
    assert.ok(fixAdded.size > 0, "the push lands no fix");
    const { fix } = pushed.provider.demo.targets;
    assert.ok(fixAdded.get(fix.path)?.has(fix.line), "the fix target is no line the fixes add");

    // Since my review: exactly the files the fixes changed, nothing of main's update, and none
    // of it reviewed yet.
    const since = await settle(
      () => change.get<RangeViewPayload>(`/range${query({ since: reviewed })}`),
      (view) => view.complete,
      "Since my review",
    );
    assert.ok(["exact", "replayed"].includes(since.baseline), since.baseline);
    assert.deepEqual(
      since.files.map((f) => f.path).toSorted(),
      [...fixAdded.keys()].toSorted(),
      "Since my review lists other files than the fix",
    );
    // Its diff is the fix's own lines, as git has them: added on the right, removed on the left.
    for (const path of fixAdded.keys()) {
      const diff = await change.get<DiffResponse>(
        `/diff${query({ commit: `since:${reviewed}`, path })}`,
      );
      const lines = diff.files.flatMap((f) => f.hunks.flatMap((h) => h.lines));
      const numbers = (type: string, side: "oldNumber" | "newNumber"): number[] =>
        lines.flatMap((l) => (l.type === type && l[side] !== null ? [l[side]] : []));
      assert.deepEqual(
        { added: numbers("add", "newNumber"), removed: numbers("del", "oldNumber") },
        {
          added: [...(fixAdded.get(path) ?? [])].toSorted((a, b) => a - b),
          removed: [...(fixRemoved.get(path) ?? [])].toSorted((a, b) => a - b),
        },
        `${path}: Since my review's diff is not the fix's`,
      );
    }
    for (const file of since.files) {
      assert.ok(file.coverage, file.path);
      assert.equal(file.coverage.covered, 0, `${file.path}: the fix reads reviewed`);
      assert.ok(file.coverage.total > 0, file.path);
    }

    // The head scope after the push: every marked line the push left alone is still marked
    // where it now is; nothing the fixes added is.
    const after = await settle(
      () => change.get<MarksPayload>(`/marks${query({ scope: "head" })}`),
      (marks) => marks.complete,
      "the pushed version's marks",
    );
    for (const [path, then] of firstBlobs) {
      const now = pushedBlobs.get(path);
      if (now === undefined) continue;
      const covered = new Set(after.coverage[path]?.newLines ?? []);
      const { kept } = lineMap(scratch, then.content, now.content);
      const lost = (before.coverage[path]?.newLines ?? [])
        .filter((line) => kept.has(line))
        .filter((line) => !covered.has(kept.get(line)!));
      assert.deepEqual(lost, [], `${path}: marked lines the push did not change lost their mark`);
      const added = [...(fixAdded.get(path) ?? [])].filter((line) => covered.has(line));
      assert.deepEqual(added, [], `${path}: lines the fixes added read reviewed`);
    }
    assert.ok(
      !(after.coverage[fix.path]?.newLines ?? []).includes(fix.line),
      "the fix reads marked",
    );
  });
}

/** A line of code: neither blank, nor only a comment, nor only closing brackets. */
const isCode = (line: string): boolean => {
  const text = line.trim();
  return text !== "" && !/^(\/\/|#|\/\*|\*)/.test(text) && !/^[)\]};,]+$/.test(text);
};

for (const scenario of scenarios) {
  void test(`${scenario}: the seeded suggestion is the author's fix, and Shift+X on the fix in Since my review reveals the rest of its function`, async (t) => {
    const seeded = SCENARIO_DATA.find(({ id }) => id === scenario);
    assert.ok(seeded);
    const change = await open(t, scenario);
    const first = await change.get<Session>("/session");
    const reviewed = first.lastReview?.reviewedOid;
    assert.ok(reviewed !== undefined);
    await change.post(`/${DEMO_PROVIDER}/push`, {});
    const pushed = await change.get<Session>("/session");
    const { fix } = pushed.provider.demo.targets;

    // Accepting the reviewer's suggestion, on its anchored line, writes exactly what the author
    // pushed.
    const suggested = seeded.threads.flatMap((thread) =>
      parseComment(thread.comment.body).flatMap((segment) =>
        segment.kind === "suggestion" ? [{ thread, lines: segment.lines }] : [],
      ),
    );
    assert.ok(
      suggested.some(({ thread }) => thread.path === fix.path),
      "no seeded suggestion on the fix's file",
    );
    for (const { thread, lines } of suggested) {
      const then = (await blobAt(change, first.head, thread.path)).lines;
      const now = (await blobAt(change, pushed.head, thread.path)).lines;
      assert.deepEqual(
        then.toSpliced(thread.line - 1, 1, ...lines),
        now,
        `${thread.id}: the suggestion is not the pushed fix`,
      );
    }

    // Since my review at default context, as the diff opens it: the fix's hunk, and the symbol
    // Shift+X expands from the fix's line: the hunk label's leaf that holds it.
    const since = `since:${reviewed}`;
    const diff = await change.get<DiffResponse>(`/diff${query({ commit: since, path: fix.path })}`);
    const hunks = diff.files.flatMap((f) => f.hunks);
    const hunk = hunks.find((h) => h.lines.some((l) => l.newNumber === fix.line));
    assert.ok(hunk, `no hunk of Since my review holds ${fix.path}:${fix.line}`);
    const symbols = await change.get<FileSymbolsPayload>(
      `/symbols${query({ commit: since, path: fix.path })}`,
    );
    const { oldOutline, newOutline } = symbols;
    assert.ok(newOutline, `${fix.path} has no outline`);
    const symbol = hunkLabel(oldOutline, newOutline, hunk.lines)
      .flatMap((path) => {
        const leaf = path.at(-1);
        return leaf?.side === "RIGHT" ? (findOutlineSymbol(newOutline, leaf) ?? []) : [];
      })
      .find((leaf) => contains(leaf, fix.line));
    assert.ok(symbol, `Shift+X expands nothing from ${fix.path}:${fix.line}`);
    assert.ok(["function", "method"].includes(symbol.kind), JSON.stringify(symbol));
    // What it reveals: where the function starts, and its own logic on both sides of the fix,
    // all of which the default hunk leaves out.
    const shown = new Set(hunks.flatMap((h) => h.lines.flatMap((l) => l.newNumber ?? [])));
    assert.ok(!shown.has(symbol.startLine), `${symbol.name} starts inside the fix's hunk`);
    const head = await blobAt(change, pushed.head, fix.path);
    const hiddenCode = (from: number, to: number): string[] =>
      head.lines.slice(from - 1, to).filter((line, i) => !shown.has(from + i) && isCode(line));
    const hunkRows = hunk.lines.flatMap((l) => l.newNumber ?? []);
    const above = hiddenCode(symbol.headerEndLine + 1, Math.min(...hunkRows) - 1);
    const below = hiddenCode(Math.max(...hunkRows) + 1, symbol.endLine);
    assert.ok(
      above.length >= 1 && below.length >= 1,
      `Shift+X on ${symbol.name} reveals too little of it: ${JSON.stringify({ above, below })}`,
    );
  });
}

void test("the run covers a scenario, and every one PURR_DEMO_SCENARIO names", () => {
  assert.notDeepEqual(scenarios, [], "no demo scenario to run");
  assert.deepEqual(
    WANTED.filter((id) => !SCENARIOS.includes(id)),
    [],
    `scenarios: ${SCENARIOS.join(", ")}`,
  );
});

/** `path`'s blob at `rev`, or null when `rev` has no such file. */
const blobOrNull = async (change: Opened, rev: string, path: string): Promise<ShownBlob | null> => {
  const res = await fetch(`${change.base}${change.path}/blob${query({ rev, path })}`);
  if (res.status === 404 || res.status === 400) {
    await res.body?.cancel();
    return null;
  }
  return answer<ShownBlob>(res, `GET blob ${path}@${rev}`);
};

/**
 * How `before`'s lines land in `after`, by `git diff --no-index`: each unchanged line's new
 * number, the lines `after` adds and those `before` loses.
 */
const lineMap = (
  scratch: string,
  before: string,
  after: string,
): { kept: Map<number, number>; added: Set<number>; removed: Set<number> } => {
  const a = join(scratch, "a");
  const b = join(scratch, "b");
  writeFileSync(a, before);
  writeFileSync(b, after);
  const run = spawnSync("git", ["diff", "--no-index", "--no-color", "-U0", "--", a, b], {
    encoding: "utf8",
    env: getBuilderEnv(),
  });
  assert.ok(run.status === 0 || run.status === 1, run.stderr);
  const kept = new Map<number, number>();
  const added = new Set<number>();
  const removed = new Set<number>();
  const count = (text: string): number => text.split("\n").length - (text.endsWith("\n") ? 1 : 0);
  let oldLine = 1;
  let newLine = 1;
  for (const header of run.stdout.matchAll(/^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/gm)) {
    const oldStart = Number(header[1]);
    const oldCount = header[2] === undefined ? 1 : Number(header[2]);
    const newStart = Number(header[3]);
    const newCount = header[4] === undefined ? 1 : Number(header[4]);
    // With no lines on a side, git names the line before the hunk.
    const oldFrom = oldCount === 0 ? oldStart + 1 : oldStart;
    const newFrom = newCount === 0 ? newStart + 1 : newStart;
    for (; oldLine < oldFrom; oldLine++, newLine++) kept.set(oldLine, newLine);
    for (let line = oldFrom; line < oldFrom + oldCount; line++) removed.add(line);
    oldLine += oldCount;
    for (let line = newFrom; line < newFrom + newCount; line++) added.add(line);
    newLine = newFrom + newCount;
  }
  for (const end = count(before); oldLine <= end; oldLine++, newLine++) kept.set(oldLine, newLine);
  return { kept, added, removed };
};

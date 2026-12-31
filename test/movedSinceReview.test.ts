import { test } from "node:test";
import type { TestContext } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { execFileSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { tmpDir } from "./helpers/tmp.ts";
import { initRepo, blobAt, sessionFor, startPrServer } from "./helpers/prServer.ts";
import { flakyGit } from "./helpers/flakyGit.ts";
import { createDisposerScope } from "../src/cache.ts";
import { MoveService as BaseMoveService, type MoveServiceOptions } from "../src/moveService.ts";

class MoveService extends BaseMoveService {
  constructor(options: Partial<MoveServiceOptions> = {}) {
    super({
      scope: options.scope ?? createDisposerScope(),
      outlinesFor: async () => new Map(),
      ...options,
    });
  }
}
import { movedSinceReview } from "../src/movedSinceReview.ts";
import { scopeCoverage } from "../src/coverage.ts";
import type { ReviewState } from "../src/state.ts";
import type { Mark, MovedSinceReviewPayload, MoveComparisonResponse } from "@purr/api-types";
import { githubChangeRef } from "../src/providers/dispatch.ts";

// oxlint-disable-next-line no-unnecessary-type-parameters, no-unsafe-type-assertion
const json = async <T>(res: Response): Promise<T> => (await res.json()) as T;

const makeState = (marks: Mark[] = []): ReviewState & Record<string, unknown> => ({
  collapsed: [],
  notes: [],
  marks,
  acks: [],
  names: [],
});

const isolateMoveCache = (t: TestContext): void => {
  const previous = process.env.PURR_CACHE_DIR;
  process.env.PURR_CACHE_DIR = tmpDir(t, "purr-moved-since-cache-");
  t.after(() => {
    if (previous === undefined) delete process.env.PURR_CACHE_DIR;
    else process.env.PURR_CACHE_DIR = previous;
  });
};

const commitFiles = (
  repo: string,
  files: Record<string, string | null>,
  message: string,
): { oid: string } => {
  for (const [path, content] of Object.entries(files)) {
    const file = join(repo, path);
    if (content === null) {
      execFileSync("git", ["-C", repo, "rm", "-q", "-f", path]);
    } else {
      mkdirSync(dirname(file), { recursive: true });
      writeFileSync(file, content);
      execFileSync("git", ["-C", repo, "add", path]);
    }
  }
  execFileSync("git", ["-C", repo, "commit", "-qm", message]);
  const oid = execFileSync("git", ["-C", repo, "rev-parse", "HEAD"], { encoding: "utf8" }).trim();
  return { oid };
};

const makeMark = (
  path: string,
  markedAt: string,
  oldBlob: string,
  newBlob: string,
  newRange: [number, number] | null,
  oldRange: [number, number] | null = null,
  identityAt: string = markedAt,
): Mark => ({
  id: randomUUID(),
  path,
  markedAt,
  identityAt,
  oldBlob,
  newBlob,
  newRange,
  oldRange,
});

void test("1. Exact same-file move of a fully reviewed PR-added function (server half: witness present, coverage/progress/checkbox unchanged)", async (t) => {
  isolateMoveCache(t);
  const repo = initRepo(t, "repo-1-");
  const moveService = new MoveService();
  t.after(() => moveService.terminate());

  const filler =
    Array.from({ length: 25 }, (_, i) => `export const val_${i + 1} = ${i + 1};`).join("\n") + "\n";
  const func = `export function calculateMetrics(): number {
  const a = 1;
  const b = 2;
  return a + b;
}
`;

  // Base: filler
  const { oid: baseOid } = commitFiles(repo, { "a.ts": filler }, "base");

  // c1: function at top (lines 1-5), followed by filler (lines 7-31)
  const c1Content = func + "\n" + filler;
  const { oid: c1Oid } = commitFiles(repo, { "a.ts": c1Content }, "c1");
  const c1Blob = blobAt(repo, c1Oid, "a.ts");

  // c2 (head): filler at top (lines 1-25), function at bottom (lines 27-31)
  const c2Content = filler + "\n" + func;
  const { oid: c2Oid } = commitFiles(repo, { "a.ts": c2Content }, "c2");

  // Mark lines 1-5 at c1
  const mark = makeMark("a.ts", c1Oid, "absent", c1Blob, [1, 5]);
  const session = sessionFor(repo, [baseOid, c1Oid, c2Oid], makeState([mark]));

  // First call: pending true
  const initialPayload = await movedSinceReview(session, moveService);
  assert.equal(initialPayload.pending, true);
  assert.equal(initialPayload.moves.length, 0);

  // Await historical queue to drain
  await moveService.historicalIdle();

  // Second call: witness appears
  const finalPayload = await movedSinceReview(session, moveService);
  assert.equal(finalPayload.pending, false);
  assert.equal(finalPayload.incomplete, false);
  assert.equal(finalPayload.moves.length, 1);

  const witness = finalPayload.moves[0]!;
  assert.equal(witness.reviewedAt, c1Oid);
  assert.deepEqual(witness.comparison, { base: c1Oid, head: c2Oid });
  assert.equal(witness.source.path, "a.ts");
  assert.equal(witness.source.startLine, 1);
  assert.equal(witness.source.endLine, 5);
  assert.deepEqual(witness.reviewed, [[1, 5]]);
  assert.equal(witness.target.path, "a.ts");
  assert.equal(witness.target.startLine, 27);
  assert.equal(witness.target.endLine, 31);
  assert.deepEqual(witness.changed, [[27, 31]]);
  assert.equal(witness.anchorLine, 27);

  // Coverage, progress, checkbox unchanged by the marker
  assert.equal(session.state.marks.length, 1);
  assert.equal(session.state.marks[0], mark);
  const coverage = await scopeCoverage(session, undefined, "shown");
  const fileCov = coverage.get("a.ts");
  assert.equal(fileCov?.reviewed, false);

  // HTTP compare endpoint via startPrServer
  const { pr } = await startPrServer(t, {
    repoDir: repo,
    baseOid,
    headOid: c2Oid,
    commits: [
      { oid: c1Oid, headline: "c1" },
      { oid: c2Oid, headline: "c2" },
    ],
    state: makeState([mark]),
  });

  const sinceReviewRes = await fetch(`${pr}/moves/since-review`);
  assert.equal(sinceReviewRes.status, 200);
  const sinceReviewPayload = await json<MovedSinceReviewPayload>(sinceReviewRes);
  assert.equal(sinceReviewPayload.moves.length, 1);

  const compareRes = await fetch(`${pr}/moves/since-review/compare?id=${witness.id}`);
  assert.equal(compareRes.status, 200);
  const comparison = await json<MoveComparisonResponse>(compareRes);
  assert.equal(comparison.base, c1Oid);
  assert.equal(comparison.head, c2Oid);
  assert.equal(comparison.move.source.path, "a.ts");
  assert.equal(comparison.move.target.path, "a.ts");
  assert.equal(comparison.sourceLines.length, 5);
  assert.equal(comparison.targetLines.length, 5);
});

void test("1b. The changed lines of a target are those All changes shows with whitespace hidden", async (t) => {
  isolateMoveCache(t);
  const repo = initRepo(t, "repo-1b-");
  const moveService = new MoveService();
  t.after(() => moveService.terminate());
  const filler =
    Array.from({ length: 25 }, (_, i) => `export const val_${i + 1} = ${i + 1};`).join("\n") + "\n";
  const func = `export function calculateMetrics(): number {
  const a = 1;
  const b = 2;
  return a + b;
}
`;
  // In the base the function is at the end, indented. The PR moves it up, and then back.
  const { oid: baseOid } = commitFiles(
    repo,
    { "a.ts": `${filler}\n${func.replaceAll(/^/gm, "    ").trimEnd()}\n` },
    "base",
  );
  const { oid: c1Oid } = commitFiles(repo, { "a.ts": `${func}\n${filler}` }, "c1");
  const { oid: c2Oid } = commitFiles(repo, { "a.ts": `${filler}\n${func}` }, "c2");
  const mark = makeMark("a.ts", c1Oid, "absent", blobAt(repo, c1Oid, "a.ts"), [1, 5]);
  const session = sessionFor(repo, [baseOid, c1Oid, c2Oid], makeState([mark]));
  await movedSinceReview(session, moveService);
  await moveService.historicalIdle();

  const read = async (mode: "shown" | "hidden") => {
    const [move] = (await movedSinceReview(session, moveService, mode)).moves;
    return { changed: move?.changed, anchorLine: move?.anchorLine };
  };
  assert.deepEqual(await read("shown"), { changed: [[27, 31]], anchorLine: 27 });
  assert.deepEqual(await read("hidden"), { changed: [], anchorLine: null });
  assert.deepEqual(await read("shown"), { changed: [[27, 31]], anchorLine: 27 });
});

void test("1a. An All changes diff git failed to give is read again, not kept", async (t) => {
  isolateMoveCache(t);
  const repo = initRepo(t, "repo-1a-");
  const moveService = new MoveService();
  t.after(() => moveService.terminate());
  const filler = Array.from({ length: 25 }, (_, i) => `const filler${i} = ${i};\n`).join("");
  const func =
    "export function total(): number {\n  const x = 10;\n  const y = 20;\n  return x + y;\n}\n";
  const { oid: baseOid } = commitFiles(repo, { "a.ts": filler }, "base");
  const { oid: c1Oid } = commitFiles(repo, { "a.ts": `${func}\n${filler}` }, "c1");
  const { oid: c2Oid } = commitFiles(repo, { "a.ts": `${filler}\n${func}` }, "c2");
  const mark = makeMark("a.ts", c1Oid, "absent", blobAt(repo, c1Oid, "a.ts"), [1, 5]);
  const session = sessionFor(repo, [baseOid, c1Oid, c2Oid], makeState([mark]));
  const gits = flakyGit(t, "diff", undefined, { glob: "*--unified=1*" });
  gits.fail();
  await movedSinceReview(session, moveService);
  await moveService.historicalIdle();
  assert.equal((await movedSinceReview(session, moveService)).incomplete, true);
  gits.heal();
  const read = await movedSinceReview(session, moveService);
  assert.equal(read.incomplete, false);
  assert.deepEqual(read.moves[0]?.changed, [[27, 31]]);
});

void test("2. Exact cross-file move", async (t) => {
  isolateMoveCache(t);
  const repo = initRepo(t, "repo-2-");
  const moveService = new MoveService();
  t.after(() => moveService.terminate());

  const func = `export function computeTotal(): number {
  const x = 10;
  const y = 20;
  return x + y;
}
`;
  const { oid: baseOid } = commitFiles(
    repo,
    { "a.ts": `export const a = 1;\n`, "b.ts": `export const b = 2;\n` },
    "base",
  );

  const { oid: c1Oid } = commitFiles(repo, { "a.ts": `export const a = 1;\n` + func }, "c1");
  const c1Blob = blobAt(repo, c1Oid, "a.ts");

  // In one commit c2: remove func from a.ts and add to b.ts
  const { oid: c2Oid } = commitFiles(
    repo,
    {
      "a.ts": `export const a = 1;\n`,
      "b.ts": `export const b = 2;\n` + func,
    },
    "c2",
  );

  const mark = makeMark("a.ts", c1Oid, "absent", c1Blob, [2, 6]);
  const session = sessionFor(repo, [baseOid, c1Oid, c2Oid], makeState([mark]));

  await movedSinceReview(session, moveService);
  await moveService.historicalIdle();

  const payload = await movedSinceReview(session, moveService);
  assert.equal(payload.moves.length, 1);
  const witness = payload.moves[0]!;
  assert.equal(witness.source.path, "a.ts");
  assert.equal(witness.target.path, "b.ts");
  assert.equal(witness.source.startLine, 2);
  assert.equal(witness.source.endLine, 6);
  assert.equal(witness.target.startLine, 2);
  assert.equal(witness.target.endLine, 6);
});

void test("3. Partly reviewed source: 12 of 19 lines", async (t) => {
  isolateMoveCache(t);
  const repo = initRepo(t, "repo-3-");
  const moveService = new MoveService();
  t.after(() => moveService.terminate());

  const { oid: baseOid } = commitFiles(
    repo,
    { "a.ts": `export const a = 0;\n`, "b.ts": `export const b = 0;\n` },
    "base",
  );

  const lines19 =
    Array.from({ length: 19 }, (_, i) => `export const val_${i + 1} = ${i + 1};`).join("\n") + "\n";
  const { oid: c1Oid } = commitFiles(repo, { "a.ts": lines19 }, "c1");
  const c1Blob = blobAt(repo, c1Oid, "a.ts");

  // Moved to b.ts in c2
  const { oid: c2Oid } = commitFiles(
    repo,
    { "a.ts": `export const a = 0;\n`, "b.ts": lines19 },
    "c2",
  );

  // Mark only lines 1-12 at c1 (12 of 19 lines)
  const mark = makeMark("a.ts", c1Oid, "absent", c1Blob, [1, 12]);
  const session = sessionFor(repo, [baseOid, c1Oid, c2Oid], makeState([mark]));

  await movedSinceReview(session, moveService);
  await moveService.historicalIdle();

  const payload = await movedSinceReview(session, moveService);
  assert.equal(payload.moves.length, 1);
  const witness = payload.moves[0]!;
  assert.equal(witness.source.startLine, 1);
  assert.equal(witness.source.endLine, 19);
  assert.deepEqual(witness.reviewed, [[1, 12]]);
  const reviewedCount = witness.reviewed.reduce((sum, [s, e]) => sum + (e - s + 1), 0);
  assert.equal(reviewedCount, 12);
});

void test("4. Source wholly outside the reviewed intervals: no witness", async (t) => {
  isolateMoveCache(t);
  const repo = initRepo(t, "repo-4-");
  const moveService = new MoveService();
  t.after(() => moveService.terminate());

  const { oid: baseOid } = commitFiles(
    repo,
    { "a.ts": `export const a = 0;\n`, "b.ts": `export const b = 0;\n` },
    "base",
  );

  const movedLines = `export function f1(): void {
  const x = 1;
  const y = 2;
}
`;
  const otherLines = `export function f2(): void {
  const p = 10;
  const q = 20;
}
`;
  const c1Content = `${movedLines}\n// spacer\n${otherLines}`;
  const { oid: c1Oid } = commitFiles(repo, { "a.ts": c1Content }, "c1");
  const c1Blob = blobAt(repo, c1Oid, "a.ts");

  // In c2: f1 moves to b.ts, and f2 is deleted from a.ts (so c1 has lost lines, making it an anchor)
  const { oid: c2Oid } = commitFiles(
    repo,
    { "a.ts": `export const a = 0;\n`, "b.ts": movedLines },
    "c2",
  );

  // Mark only f2 (lines 7-10) at c1; movedLines (lines 1-4) is NOT reviewed
  const mark = makeMark("a.ts", c1Oid, "absent", c1Blob, [7, 10]);
  const session = sessionFor(repo, [baseOid, c1Oid, c2Oid], makeState([mark]));

  await movedSinceReview(session, moveService);
  await moveService.historicalIdle();

  const payload = await movedSinceReview(session, moveService);
  // Source lines 1-4 is wholly outside reviewed lines 7-10 -> no witness!
  assert.equal(payload.moves.length, 0);
});

void test("5. Edited move, copy, consolidation, a partial-column endpoint: no witness", async (t) => {
  isolateMoveCache(t);
  const repo = initRepo(t, "repo-5-");
  const moveService = new MoveService();
  t.after(() => moveService.terminate());

  const { oid: baseOid } = commitFiles(repo, { "a.ts": `export const base = true;\n` }, "base");

  const func = `export function computeSum(items: number[]): number {
  let s = 0;
  for (const x of items) {
    s += x;
  }
  return s;
}
`;
  const { oid: c1Oid } = commitFiles(repo, { "a.ts": func }, "c1");
  const c1Blob = blobAt(repo, c1Oid, "a.ts");

  // Edited move in c2 (modified loop body)
  const editedFunc = `export function computeSum(items: number[]): number {
  let s = 0;
  for (const val of items) {
    s += val * 2;
  }
  return s;
}
`;
  const { oid: c2Oid } = commitFiles(
    repo,
    { "a.ts": `export const base = true;\n`, "b.ts": editedFunc },
    "c2",
  );

  const mark = makeMark("a.ts", c1Oid, "absent", c1Blob, [1, 7]);
  const session = sessionFor(repo, [baseOid, c1Oid, c2Oid], makeState([mark]));

  await movedSinceReview(session, moveService);
  await moveService.historicalIdle();

  const payload = await movedSinceReview(session, moveService);
  assert.equal(payload.moves.length, 0);

  // Partial column test: if move has startColumn or endColumn, it is rejected
  class PartialMoveService extends MoveService {
    override async peek() {
      return {
        base: c1Oid,
        head: c2Oid,
        limited: false,
        complete: true,
        skippedFiles: 0,
        skippedPaths: [],
        moves: [
          {
            id: "m-partial",
            kind: "exact" as const,
            source: { path: "a.ts", startLine: 1, endLine: 7, startColumn: 5 },
            target: { path: "b.ts", startLine: 1, endLine: 7 },
          },
        ],
      };
    }
  }

  const payloadWithPartial = await movedSinceReview(session, new PartialMoveService());
  assert.equal(
    payloadWithPartial.moves.length,
    0,
    "partial-column endpoint must produce no witness",
  );
});

void test("7. Replay safety: R reviewed; main inserts 100 lines above the block and is merged; block moved", async (t) => {
  isolateMoveCache(t);
  const repo = initRepo(t, "repo-7-");
  const moveService = new MoveService();
  t.after(() => moveService.terminate());

  const { oid: baseOid } = commitFiles(repo, { "a.ts": `const x = 1;\n` }, "base");

  const func = `export function myLogic(): string {
  const msg = "hello";
  return msg + " world";
}
`;
  const { oid: c1Oid } = commitFiles(repo, { "a.ts": `const x = 1;\n\n` + func }, "c1");
  const c1Blob = blobAt(repo, c1Oid, "a.ts");
  const mark = makeMark("a.ts", c1Oid, "absent", c1Blob, [3, 6]);

  // Main branch diverges: 100 lines inserted above
  execFileSync("git", ["-C", repo, "checkout", "-q", "-b", "main-work", baseOid]);
  const padding =
    Array.from({ length: 100 }, (_, i) => `// comment line ${i + 1}`).join("\n") + "\n";
  commitFiles(repo, { "a.ts": padding + `const x = 1;\n` }, "main-100-lines");
  const mainHead = execFileSync("git", ["-C", repo, "rev-parse", "HEAD"], {
    encoding: "utf8",
  }).trim();

  // Merge main into PR branch
  execFileSync("git", ["-C", repo, "checkout", "-q", c1Oid]);
  execFileSync("git", ["-C", repo, "merge", "-q", "--no-ff", "-m", "merge main", mainHead], {
    env: {
      ...process.env,
      GIT_COMMITTER_NAME: "t",
      GIT_COMMITTER_EMAIL: "t@t",
      GIT_AUTHOR_NAME: "t",
      GIT_AUTHOR_EMAIL: "t@t",
    },
  });
  const mergeOid = execFileSync("git", ["-C", repo, "rev-parse", "HEAD"], {
    encoding: "utf8",
  }).trim();

  // c2 (head): moves the function to b.ts
  const { oid: c2Oid } = commitFiles(
    repo,
    {
      "a.ts": padding + `const x = 1;\n`,
      "b.ts": func,
    },
    "c2",
  );

  const session = sessionFor(repo, [mainHead, c1Oid, mergeOid, c2Oid], makeState([mark]));

  await movedSinceReview(session, moveService);
  await moveService.historicalIdle();

  const payload = await movedSinceReview(session, moveService);
  assert.equal(payload.moves.length, 1);
  const witness = payload.moves[0]!;
  // Source must be in R's coordinates (3-6), NOT the replayed tree's coordinates (103-106)!
  assert.equal(witness.source.startLine, 3);
  assert.equal(witness.source.endLine, 6);
  assert.deepEqual(witness.reviewed, [[3, 6]]);
});

void test("8. Several review revisions pointing to one target: one marker, the newest R", async (t) => {
  isolateMoveCache(t);
  const repo = initRepo(t, "repo-8-");
  const moveService = new MoveService();
  t.after(() => moveService.terminate());

  const { oid: baseOid } = commitFiles(repo, { "a.ts": `export const init = 0;\n` }, "base");

  const func = `export function sharedAlgo(): number {
  const p = 100;
  const q = 200;
  return p + q;
}
`;
  // c1: adds function
  const { oid: c1Oid } = commitFiles(repo, { "a.ts": func }, "c1");
  const c1Blob = blobAt(repo, c1Oid, "a.ts");

  // c2: touches a comment elsewhere
  const { oid: c2Oid } = commitFiles(repo, { "a.ts": func + `// updated comment\n` }, "c2");
  const c2Blob = blobAt(repo, c2Oid, "a.ts");

  // c3 (head): moves func to b.ts
  const { oid: c3Oid } = commitFiles(repo, { "a.ts": `// updated comment\n`, "b.ts": func }, "c3");

  const mark1 = makeMark("a.ts", c1Oid, "absent", c1Blob, [1, 5]);
  const mark2 = makeMark("a.ts", c2Oid, c1Blob, c2Blob, [1, 5]);

  const session = sessionFor(repo, [baseOid, c1Oid, c2Oid, c3Oid], makeState([mark1, mark2]));

  await movedSinceReview(session, moveService);
  await moveService.historicalIdle();

  const payload = await movedSinceReview(session, moveService);
  assert.equal(payload.moves.length, 1);
  assert.equal(payload.moves[0]!.reviewedAt, c2Oid);
});

void test("9. Target unchanged relative to the PR base: no inline marker (anchorLine null)", async (t) => {
  isolateMoveCache(t);
  const repo = initRepo(t, "repo-9-");
  const moveService = new MoveService();
  t.after(() => moveService.terminate());

  const func = `export function targetExistsInBase(): void {
  const a = 1;
  const b = 2;
}
`;
  // Base has func in b.ts and a.ts has init
  const { oid: baseOid } = commitFiles(
    repo,
    { "b.ts": func, "a.ts": `export const a = 0;\n` },
    "base",
  );

  // c1: a.ts has func, and b.ts deletes func (reviewed in a.ts at c1)
  const { oid: c1Oid } = commitFiles(
    repo,
    { "a.ts": func, "b.ts": `export const empty = true;\n` },
    "c1",
  );
  const c1Blob = blobAt(repo, c1Oid, "a.ts");

  // c2 (head): a.ts removes func, and b.ts restores func (identical to base!)
  const { oid: c2Oid } = commitFiles(repo, { "a.ts": `export const a = 0;\n`, "b.ts": func }, "c2");

  const mark = makeMark("a.ts", c1Oid, "absent", c1Blob, [1, 4]);
  const session = sessionFor(repo, [baseOid, c1Oid, c2Oid], makeState([mark]));

  await movedSinceReview(session, moveService);
  await moveService.historicalIdle();

  const payload = await movedSinceReview(session, moveService);
  assert.equal(payload.moves.length, 1);
  const witness = payload.moves[0]!;
  assert.equal(witness.target.path, "b.ts");
  // Target is unchanged relative to PR base: changed is empty, anchorLine is null
  assert.deepEqual(witness.changed, []);
  assert.equal(witness.anchorLine, null);
});

void test("9a. Partial overlap: target first lines unchanged in All changes, marker sits at first changed line", async (t) => {
  isolateMoveCache(t);
  const repo = initRepo(t, "repo-9a-");
  const moveService = new MoveService();
  t.after(() => moveService.terminate());

  // Base: b.ts has 2 lines
  const { oid: baseOid } = commitFiles(
    repo,
    {
      "b.ts": `export const line1 = 1;\nexport const line2 = 2;\n`,
      "a.ts": `export const a = 0;\n`,
    },
    "base",
  );

  // c1: a.ts has 5 lines, reviewed at c1
  const fiveLines = `export const line1 = 1;\nexport const line2 = 2;\nexport const line3 = 3;\nexport const line4 = 4;\nexport const line5 = 5;\n`;
  const { oid: c1Oid } = commitFiles(repo, { "a.ts": fiveLines }, "c1");
  const c1Blob = blobAt(repo, c1Oid, "a.ts");

  // c2: b.ts now has all 5 lines (lines 1-2 unchanged from base, lines 3-5 added)
  const { oid: c2Oid } = commitFiles(
    repo,
    { "a.ts": `export const a = 0;\n`, "b.ts": fiveLines },
    "c2",
  );

  const mark = makeMark("a.ts", c1Oid, "absent", c1Blob, [1, 5]);
  const session = sessionFor(repo, [baseOid, c1Oid, c2Oid], makeState([mark]));

  await movedSinceReview(session, moveService);
  await moveService.historicalIdle();

  const payload = await movedSinceReview(session, moveService);
  assert.equal(payload.moves.length, 1);
  const witness = payload.moves[0]!;
  // Changed lines in All changes are lines 3-5
  assert.deepEqual(witness.changed, [[3, 5]]);
  // anchorLine sits at the first changed line (3)
  assert.equal(witness.anchorLine, 3);
});

void test("9b. Main absorbed the reviewed block (unchanged at head relative to new base): not lost, no anchor", async (t) => {
  isolateMoveCache(t);
  const repo = initRepo(t, "repo-9b-");
  const moveService = new MoveService();
  t.after(() => moveService.terminate());

  const { oid: baseOid } = commitFiles(repo, { "a.ts": `const x = 1;\n` }, "base1");

  // c1: PR adds helper function
  const func = `export function absorbed(): number {\n  const x = 10;\n  const y = 20;\n  return x + y;\n}\n`;
  const { oid: c1Oid } = commitFiles(repo, { "a.ts": `const x = 1;\n` + func }, "c1");
  const c1Blob = blobAt(repo, c1Oid, "a.ts");

  // Main absorbs the helper function
  execFileSync("git", ["-C", repo, "checkout", "-q", "-b", "main-branch", baseOid]);
  const { oid: newBaseOid } = commitFiles(
    repo,
    { "a.ts": `const x = 1;\n` + func },
    "absorbed-in-main",
  );

  // Head of PR merges or fast-forwards to new base
  const session = sessionFor(
    repo,
    [newBaseOid, c1Oid, newBaseOid],
    makeState([makeMark("a.ts", c1Oid, "absent", c1Blob, [2, 6])]),
  );

  // At head (newBaseOid), a.ts has the function! It is present in head tree!
  // It is NOT lost, so c1 is NOT an anchor!
  const payload = await movedSinceReview(session, moveService);
  assert.equal(payload.moves.length, 0);
  assert.equal(payload.pending, false);
  assert.equal(payload.incomplete, false);
});

void test("10. No lost intervals: GET moves/since-review does no move-service work (spy)", async (t) => {
  isolateMoveCache(t);
  const repo = initRepo(t, "repo-10-");

  const { oid: baseOid } = commitFiles(repo, { "a.ts": `const a = 1;\n` }, "base");
  const { oid: c1Oid } = commitFiles(repo, { "a.ts": `const a = 1;\nconst b = 2;\n` }, "c1");
  const c1Blob = blobAt(repo, c1Oid, "a.ts");
  const { oid: c2Oid } = commitFiles(repo, { "other.ts": `const o = 1;\n` }, "c2");

  // Mark in a.ts at c1 still exists unchanged at head c2
  const mark = makeMark("a.ts", c1Oid, "absent", c1Blob, [1, 2]);

  let peekCalls = 0;
  let enqueueCalls = 0;
  class SpyService extends MoveService {
    override async peek() {
      peekCalls++;
      return null;
    }
    override async enqueueHistorical() {
      enqueueCalls++;
    }
  }

  const session = sessionFor(repo, [baseOid, c1Oid, c2Oid], makeState([mark]));

  const payload = await movedSinceReview(session, new SpyService());
  assert.equal(payload.moves.length, 0);
  assert.equal(payload.pending, false);
  assert.equal(payload.incomplete, false);
  assert.equal(peekCalls, 0, "peek should not be called when no lost intervals");
  assert.equal(enqueueCalls, 0, "enqueueHistorical should not be called when no lost intervals");
});

void test("11. Uncached: pending: true immediately; interactive move detection is not cancelled by historical queue", async (t) => {
  isolateMoveCache(t);
  const repo = initRepo(t, "repo-11-");
  const moveService = new MoveService();
  t.after(() => moveService.terminate());

  const func = `export function toMove(): void {
  const k = 10;
  const m = 20;
}
`;
  const { oid: baseOid } = commitFiles(
    repo,
    { "a.ts": `const a = 1;\n`, "b.ts": `const b = 1;\n` },
    "base",
  );

  const { oid: c1Oid } = commitFiles(repo, { "a.ts": func }, "c1");
  const c1Blob = blobAt(repo, c1Oid, "a.ts");
  const { oid: c2Oid } = commitFiles(repo, { "a.ts": `const a = 1;\n`, "b.ts": func }, "c2");

  const mark = makeMark("a.ts", c1Oid, "absent", c1Blob, [1, 4]);
  const session = sessionFor(repo, [baseOid, c1Oid, c2Oid], makeState([mark]));

  // 1. Interactive getMoves on another pair: its quick pass answers, and its
  //    full background pass is now running.
  const interactiveResult = await moveService.getMoves({
    repoDir: repo,
    baseRev: baseOid,
    headRev: c2Oid,
  });
  assert.equal(interactiveResult.base, baseOid);
  assert.equal(interactiveResult.head, c2Oid);

  // 2. While that background pass runs, movedSinceReview enqueues a historical job.
  const p1 = await movedSinceReview(session, moveService);
  assert.equal(p1.pending, true);

  // 4. Await historical queue completion
  await moveService.historicalIdle();
  // The interactive pair's background pass ran to the end: the historical job
  // waited for it rather than cutting it short.
  const deadline = Date.now() + 20_000;
  let interactive = await moveService.peek({ repoDir: repo, baseRev: baseOid, headRev: c2Oid });
  while (interactive?.complete !== true && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 50));
    interactive = await moveService.peek({ repoDir: repo, baseRev: baseOid, headRev: c2Oid });
  }
  assert.equal(
    interactive?.complete,
    true,
    `interactive pass: ${JSON.stringify(interactive && { complete: interactive.complete, limited: interactive.limited })}`,
  );

  // 5. Witness appears
  const p2 = await movedSinceReview(session, moveService);
  assert.equal(p2.pending, false);
  assert.equal(p2.moves.length, 1);
});

void test("12. More than four anchors: incomplete: true, four newest analysed; failing detection ends incomplete", async (t) => {
  isolateMoveCache(t);
  const repo = initRepo(t, "repo-12-");
  const moveService = new MoveService();
  t.after(() => moveService.terminate());

  const { oid: baseOid } = commitFiles(repo, { "a.ts": `const a = 0;\n` }, "base");

  // Create 5 intermediate commits c1..c5, each adding a function
  const cOids: string[] = [];
  const marks: Mark[] = [];
  for (let i = 1; i <= 5; i++) {
    const f = `export function f${i}(): void {\n  const x = ${i};\n  const y = ${i * 2};\n}\n`;
    const { oid } = commitFiles(repo, { "a.ts": f }, `c${i}`);
    cOids.push(oid);
    const blob = blobAt(repo, oid, "a.ts");
    marks.push(makeMark("a.ts", oid, "absent", blob, [1, 4]));
  }

  // c6 (head): deletes everything in a.ts, moves f5 to b.ts
  const { oid: c6Oid } = commitFiles(
    repo,
    {
      "a.ts": `const a = 0;\n`,
      "b.ts": `export function f5(): void {\n  const x = 5;\n  const y = 10;\n}\n`,
    },
    "c6",
  );

  const session = sessionFor(repo, [baseOid, ...cOids, c6Oid], makeState(marks));

  const p1 = await movedSinceReview(session, moveService);
  // More than 4 anchors -> incomplete must be true!
  assert.equal(p1.incomplete, true);
  assert.equal(p1.pending, true);

  await moveService.historicalIdle();

  const p2 = await movedSinceReview(session, moveService);
  assert.equal(p2.incomplete, true);
  assert.equal(p2.pending, false);
  // The 4 newest anchors (c5, c4, c3, c2) are analyzed; c5's move is found
  assert.equal(p2.moves.length, 1);
  assert.equal(p2.moves[0]!.reviewedAt, cOids[4]!);

  // A failing detection ends incomplete, not pending
  class FailingService extends MoveService {
    override async peek() {
      return null;
    }
    override async historicalStatus() {
      return "failed" as const;
    }
  }

  const pFailing = await movedSinceReview(session, new FailingService());
  assert.equal(pFailing.incomplete, true, "failing detection must report incomplete");
  assert.equal(pFailing.pending, false, "failing detection must not report pending");
});

void test("every move read and request names the session's own change", async (t) => {
  isolateMoveCache(t);
  const repo = initRepo(t, "repo-change-");
  const asked: { call: string; prRef: unknown }[] = [];
  class RecordingMoveService extends MoveService {
    override peek(...args: Parameters<BaseMoveService["peek"]>) {
      asked.push({ call: "peek", prRef: args[0].prRef });
      return super.peek(...args);
    }
    override historicalStatus(...args: Parameters<BaseMoveService["historicalStatus"]>) {
      asked.push({ call: "status", prRef: args[0].prRef });
      return super.historicalStatus(...args);
    }
  }
  const moveService = new RecordingMoveService();
  t.after(() => moveService.terminate());
  const filler =
    Array.from({ length: 25 }, (_, i) => `export const val_${i + 1} = ${i + 1};`).join("\n") + "\n";
  const func =
    "export function f(): number {\n  const a = 1;\n  const b = 2;\n  return a + b;\n}\n";
  const { oid: baseOid } = commitFiles(repo, { "a.ts": filler }, "base");
  const { oid: c1Oid } = commitFiles(repo, { "a.ts": func + "\n" + filler }, "c1");
  const { oid: c2Oid } = commitFiles(repo, { "a.ts": filler + "\n" + func }, "c2");
  const mark = makeMark("a.ts", c1Oid, "absent", blobAt(repo, c1Oid, "a.ts"), [1, 5]);
  const session = sessionFor(repo, [baseOid, c1Oid, c2Oid], makeState([mark]));

  await movedSinceReview(session, moveService);
  await moveService.historicalIdle();
  await movedSinceReview(session, moveService);
  assert.ok(asked.some(({ call }) => call === "peek"));
  for (const { call, prRef } of asked) {
    assert.deepEqual(
      prRef,
      githubChangeRef("github.com", { owner: "octo", repo: "smoke", number: 1 }),
      call,
    );
  }
});

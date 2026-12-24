import { test } from "node:test";
import type { TestContext } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { Worker } from "node:worker_threads";
import { tmpDir } from "./helpers/tmp.ts";
import { runSearch, scopePathsOf, type SearchSources } from "../src/diffSearch.ts";
import { parseDiff, rawDiffOrNull, setGitLauncherForTests } from "../src/git.ts";
import {
  createRegexSearchService,
  SearchTimedOutError,
  type RegexSearchService,
} from "../src/regexSearchService.ts";
import type { DiffFile } from "@purr/api-types";
import { plainQuery } from "@purr/search-query";

// `^(a+)+$` backtracks exponentially on a run of a's that ends in something else. Bun's
// engine gives up on one such line after most of a second (as no match), so a file of them
// holds whichever thread matches it for as long as the file is long: these take ~15 s.
const SLOW = "/^(a+)+$/";
const SLOW_LINE = `${"a".repeat(40)}!`;
const SLOW_LINES = 20;
const FAST_LINES = 1000; // one full batch, matched before the slow lines are reached
const SOME_FAST_LINES = 300; // part of the batch the slow lines cut off

const shell = (cwd: string, command: string): string =>
  execFileSync("/bin/sh", ["-c", command], { cwd, encoding: "utf8" });

/** `lines.txt`, added at head: `fast` lines that match, then the slow ones, then two more. */
const buildFixture = (t: TestContext, fast = FAST_LINES) => {
  const root = tmpDir(t, "purr-regexsearch-");
  const commit = (message: string) =>
    shell(root, `git add -A && git -c user.email=t@t -c user.name=t commit -qm '${message}'`);
  shell(root, "git init -q -b main");
  writeFileSync(join(root, "README"), "-\n"); // no `a`: git grep emits only lines.txt
  commit("base");
  const base = shell(root, "git rev-parse HEAD").trim();
  const lines = [
    ...Array.from({ length: fast }, () => "aaa"),
    ...Array.from({ length: SLOW_LINES }, () => SLOW_LINE),
    "aaa",
    "aaa",
  ];
  writeFileSync(join(root, "lines.txt"), `${lines.join("\n")}\n`);
  commit("head");
  const head = shell(root, "git rev-parse HEAD").trim();
  return { root, base, head };
};

const gitSources = (base: string, head: string, dir: string): SearchSources => {
  const diff = async (context: number): Promise<DiffFile[]> => {
    const raw = await rawDiffOrNull({ base, head, dir, context });
    if (raw === null) throw new Error("git diff failed");
    return parseDiff(raw);
  };
  return {
    left: base,
    right: head,
    dir,
    changedFiles: () => diff(1),
    contextFiles: (ctx) => diff(ctx),
    scopePaths: async () => scopePathsOf(await diff(0)),
  };
};

const service = (t: TestContext, deadlineMs: number): RegexSearchService => {
  const regex = createRegexSearchService({ deadlineMs });
  t.after(() => regex.terminate());
  return regex;
};

/** Counts the event loop's turns while `run` is pending: a blocked loop counts none. */
const countingTicks = async <T>(run: () => Promise<T>): Promise<{ value: T; ticks: number }> => {
  let ticks = 0;
  const timer = setInterval(() => (ticks += 1), 10);
  try {
    return { value: await run(), ticks };
  } finally {
    clearInterval(timer);
  }
};

for (const [mode, fast] of [
  ["repo", FAST_LINES],
  ["diff", FAST_LINES],
  ["repo", SOME_FAST_LINES],
  ["diff", SOME_FAST_LINES],
] as const) {
  void test(`a ${mode} search whose regex runs past the deadline after ${fast} matches answers them, the event loop free meanwhile`, async (t) => {
    const { root, base, head } = buildFixture(t, fast);
    const started = Date.now();
    const { value: response, ticks } = await countingTicks(() =>
      runSearch(
        gitSources(base, head, root),
        { q: SLOW, mode, ctx: null, path: null },
        undefined,
        service(t, 400),
      ),
    );
    assert.equal(response.timedOut, true);
    assert.equal(response.total, fast, "what was matched before the slow lines is kept");
    assert.equal(response.results.length, Math.min(fast, 500));
    assert.ok(
      Date.now() - started < 5_000,
      `stopped near the deadline (${Date.now() - started}ms)`,
    );
    assert.ok(ticks >= 10, `the event loop kept turning (${ticks} ticks)`);
  });
}

void test("a regex search that finishes says nothing of a deadline", async (t) => {
  const { root, base, head } = buildFixture(t);
  const response = await runSearch(
    gitSources(base, head, root),
    { q: "/^a{3}$/", mode: "repo", ctx: null, path: null },
    undefined,
    service(t, 5_000),
  );
  assert.equal(response.timedOut, undefined);
  assert.equal(response.total, FAST_LINES + 2);
});

void test("a plain-text search matches on the event loop, never in the worker", async (t) => {
  const { root, base, head } = buildFixture(t);
  const never: RegexSearchService = {
    open: () => {
      throw new Error("a plain-text search opened the regex worker");
    },
    terminate: async () => {},
  };
  const response = await runSearch(
    gitSources(base, head, root),
    { q: "aaa", mode: "repo", ctx: null, path: null },
    undefined,
    never,
  );
  assert.equal(response.total, FAST_LINES + SLOW_LINES + 2);
});

void test("an abandoned regex search stops at once with its signal's reason", async (t) => {
  const { root, base, head } = buildFixture(t);
  const controller = new AbortController();
  const reason = new Error("the user typed on");
  setTimeout(() => controller.abort(reason), 200);
  const started = Date.now();
  await assert.rejects(
    runSearch(
      gitSources(base, head, root),
      { q: SLOW, mode: "repo", ctx: null, path: null },
      controller.signal,
      service(t, 60_000),
    ),
    (error) => error === reason,
  );
  assert.ok(Date.now() - started < 5_000, `stopped when abandoned (${Date.now() - started}ms)`);
});

for (const [kind, q, files] of [
  ["a plain-text search with matches", "aaa", "the diff"],
  ["a regex search with no lines to match", "/aaa/", "no files"],
] as const) {
  void test(`${kind}, abandoned while its diff loads, stops with the signal's reason`, async (t) => {
    const { root, base, head } = buildFixture(t, 3);
    const sources = gitSources(base, head, root);
    const controller = new AbortController();
    const reason = new Error("the user typed on");
    const response = runSearch(
      {
        ...sources,
        changedFiles: async () => {
          const loaded = files === "the diff" ? await sources.changedFiles() : [];
          controller.abort(reason); // abandoned while the diff loaded
          return loaded;
        },
      },
      { q, mode: "diff", ctx: null, path: null },
      controller.signal,
      service(t, 60_000),
    );
    await assert.rejects(response, (error) => error === reason);
  });
}

void test("a repo search abandoned while its matches' files load stops with the signal's reason", async (t) => {
  const { root, base, head } = buildFixture(t, 3);
  const sources = gitSources(base, head, root);
  const controller = new AbortController();
  const reason = new Error("the user typed on");
  const response = runSearch(
    {
      ...sources,
      blobsAtRight: async () => {
        controller.abort(reason); // abandoned while the files loaded
        return {};
      },
    },
    { q: "aaa", mode: "repo", ctx: null, path: null },
    controller.signal,
    service(t, 60_000),
  );
  await assert.rejects(response, (error) => error === reason);
});

void test("the service answers the next search after ending a worker past its deadline", async (t) => {
  const regex = service(t, 300);
  const slow = regex.open(plainQuery(SLOW));
  await assert.rejects(slow.match([SLOW_LINE]), SearchTimedOutError);
  await assert.rejects(slow.match(["aaa"]), SearchTimedOutError, "a timed-out matcher stays so");
  slow.close();

  const next = regex.open(plainQuery("/b+/i"));
  assert.deepEqual(await next.match(["abba", "xyz", "B"]), [
    { start: 1, end: 3 },
    null,
    { start: 0, end: 1 },
  ]);
  next.close();
});

void test("the deadline stops a grep that has given the regex nothing to match yet", async (t) => {
  const { root, base, head } = buildFixture(t);
  // A git grep that runs long and prints nothing: the deadline still ends it.
  const restore = setGitLauncherForTests((launcher) => ({
    ...launcher,
    spawn: (args, options) =>
      args.includes("grep")
        ? spawn("/bin/sh", ["-c", "exec sleep 30"], options)
        : launcher.spawn(args, options),
  }));
  t.after(restore);
  const started = Date.now();
  const response = await runSearch(
    gitSources(base, head, root),
    { q: SLOW, mode: "repo", ctx: null, path: null },
    undefined,
    service(t, 300),
  );
  assert.equal(response.timedOut, true);
  assert.equal(response.total, 0);
  assert.ok(Date.now() - started < 5_000, `stopped at the deadline (${Date.now() - started}ms)`);
});

void test("a stopped service starts nothing, for a matcher opened before or between its batches", async (t) => {
  const regex = createRegexSearchService({ deadlineMs: 5_000 });
  const before = regex.open(plainQuery("/c[a-z]t/"));
  const between = regex.open(plainQuery("/c[a-z]t/"));
  assert.deepEqual(await between.match(["cat"]), [{ start: 0, end: 3 }]);
  await regex.terminate();
  await assert.rejects(before.match(["cat"]), /stopped/);
  await assert.rejects(between.match(["cat"]), /stopped/);
  assert.equal(before.signal.aborted, true);
  assert.throws(() => regex.open(plainQuery("/c[a-z]t/")), /stopped/);
  t.after(() => regex.terminate());
});

void test("terminate settles only once a worker a matcher was using has exited", async (t) => {
  const regex = createRegexSearchService({ deadlineMs: 5_000 });
  const matcher = regex.open(plainQuery(SLOW));
  const batch = matcher.match([SLOW_LINE]).catch(() => {});
  await new Promise((resolve) => setTimeout(resolve, 50));
  // The worker's ending is held until released.
  const release = Promise.withResolvers<void>();
  // oxlint-disable-next-line typescript/unbound-method -- called below with its worker as `this`
  const terminate = Worker.prototype.terminate;
  t.mock.method(Worker.prototype, "terminate", function (this: Worker) {
    return release.promise.then(() => terminate.call(this));
  });
  let settled = false;
  const shutdown = regex.terminate().then(() => {
    settled = true;
  });
  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.equal(settled, false, "still waiting on the worker it ended");
  release.resolve();
  await shutdown;
  await batch;
});

void test("one worker answers the same text by the options of each search", async (t) => {
  const postMessage = t.mock.method(Worker.prototype, "postMessage");
  const regex = service(t, 5_000);
  const texts = ["foobar", "Foo", "/foo/"];
  const first = async (options: { matchCase?: true; wholeWord?: true; regex?: true }) => {
    const matcher = regex.open({ ...plainQuery("/foo/"), ...options });
    try {
      return await matcher.match(texts);
    } finally {
      matcher.close();
    }
  };
  const foobar = { start: 0, end: 3 };
  const slashed = { start: 1, end: 4 };
  for (let round = 0; round < 2; round++) {
    assert.deepEqual(await first({}), [foobar, null, slashed]);
    assert.deepEqual(await first({ wholeWord: true }), [null, null, slashed]);
    assert.deepEqual(await first({ regex: true }), [null, null, { start: 0, end: 5 }]);
  }
  const matcher = regex.open({ ...plainQuery("foo"), regex: true });
  assert.deepEqual(await matcher.match(texts), [foobar, foobar, slashed]);
  matcher.close();
  const cased = regex.open({ ...plainQuery("foo"), regex: true, matchCase: true });
  assert.deepEqual(await cased.match(texts), [foobar, null, slashed]);
  cased.close();
  assert.equal(new Set(postMessage.mock.calls.map((call) => call.this)).size, 1);
});

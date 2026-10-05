// The deepen job (design §6, tests 11–18): the progress grammar, the failure
// classifier, the stepped loop against a real path remote, single-flight,
// resume, retry/backoff, `stopAll`, and the adaptive step controller.
//
// The loop tests that need timing or a specific failure inject `spawn`, `now`
// and `sleep`; the one end-to-end test drives real `git fetch --deepen` against
// the scratch fixture. No network, no `gh` (`commitsTotal` is injected).

import { test } from "node:test";
import type { TestContext } from "node:test";
import assert from "node:assert/strict";
import { join } from "node:path";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { spawn } from "node:child_process";
import { tmpDir } from "./helpers/tmp.ts";

import {
  classifyStepFailure,
  createDeepener,
  failureMessage,
  jobPercent,
  MAX_DEEPEN_STEPS,
  nextStep,
  reapTempPacks,
  parseProgressLine,
  spawnDeepenStep,
  stderrSummary,
} from "../src/deepen.ts";
import type { Deepener, DeepenerOptions, DeepenSpawn, StepHandle } from "../src/deepen.ts";
import { createFetchQueue } from "../src/fetchQueue.ts";
import { fetchPullRequest, isShallowRepository } from "../src/git.ts";
import { sizeOfDir } from "../src/storage.ts";
import {
  initShallowClone,
  makeScratchRemote,
  scratchGit,
  type ScratchRemote,
} from "./helpers/scratchRemote.ts";

const tick = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));

/** Whether a pid is still running, without signalling it. */
const alive = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

/** What a step resolves with — the shape `StepHandle.done` carries. */
type StepResult = { status: number | null; signal: string | null; stderr: string };

/** Real git, so these tests genuinely deepen a real clone. */
const realSpawn: DeepenSpawn = spawnDeepenStep;

/** Spins the event loop until `predicate` holds, or fails the test. */
/**
 * Waits on the CLOCK, not on an iteration count. An iteration budget only
 * looked like it worked because each poll used to do real work (a `du`-shaped
 * walk of the clone and a git spawn); once `state()` gained a short read cache
 * the same 20,000 iterations flew past in about a second and every job-completes
 * assertion started timing out. Real elapsed time is what these tests actually
 * mean.
 */
const until = async (
  predicate: () => boolean | Promise<boolean>,
  what: string,
  timeoutMs = 30_000,
): Promise<void> => {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  assert.fail(`timed out waiting for: ${what}`);
};

/* ----------------------------------------------------------------- test 11 */

void test("parseProgressLine reads every phase git emits, with and without the byte suffix", () => {
  // The exact shapes observed on a real `--deepen --progress` over https,
  // `\r`-separated and space-padded.
  const chunk =
    "remote: Enumerating objects: 4795, done.        \n" +
    "remote: Counting objects:  48% (2302/4795)        \r" +
    "remote: Compressing objects:  71% (10/14)        \r" +
    "Receiving objects:  33% (1582/4795), 396.00 KiB | 728.00 KiB/s        \r" +
    "Receiving objects:  99% (4750/4795)        \r" +
    "Resolving deltas:  12% (300/2500)        \r" +
    "remote: Total 42 (delta 0), reused 0 (delta 0), pack-reused 0        \n" +
    "From https://github.com/cli/cli\n";

  const events = chunk
    .split(/[\r\n]/)
    .map(parseProgressLine)
    .filter((event) => event !== null);

  assert.deepEqual(events, [
    { phase: "counting", percent: 48, done: 2302, total: 4795 },
    { phase: "compressing", percent: 71, done: 10, total: 14 },
    { phase: "receiving", percent: 33, done: 1582, total: 4795, bytes: 405_504 },
    { phase: "receiving", percent: 99, done: 4750, total: 4795 },
    { phase: "resolving", percent: 12, done: 300, total: 2500 },
  ]);

  // Garbage, and near-misses, yield null rather than a guess.
  assert.equal(parseProgressLine(""), null);
  assert.equal(parseProgressLine("Receiving objects: lots"), null);
  assert.equal(parseProgressLine("fatal: the remote end hung up unexpectedly"), null);
  // The `remote:` prefix is part of the grammar, not decoration: `Counting`
  // and `Compressing` are always the REMOTE's phases and `Receiving` is
  // always the local one, so each anchor must reject the other's spelling.
  assert.equal(parseProgressLine("Counting objects:  48% (2302/4795)"), null);
  assert.equal(parseProgressLine("Compressing objects:  71% (10/14)"), null);
  assert.equal(parseProgressLine("remote: Receiving objects:  33% (1/3)"), null);
  assert.equal(parseProgressLine("remote: Resolving deltas:  12% (300/2500)"), null);
  // MiB and the decimal KB spelling both convert.
  assert.equal(
    parseProgressLine("Receiving objects: 100% (10/10), 2.00 MiB | 1.00 MiB/s")?.bytes,
    2 * 1024 * 1024,
  );
  assert.equal(parseProgressLine("Receiving objects: 100% (10/10), 1.50 KB | 1 KB/s")?.bytes, 1500);
});

/* ----------------------------------------------------------------- test 12 */

void test("classifyStepFailure maps each stderr shape to its failure class, lock text first", () => {
  assert.equal(
    classifyStepFailure("fatal: Unable to create '/c/shallow.lock': File exists."),
    "busy",
  );
  assert.equal(classifyStepFailure("fatal: write error: No space left on device"), "disk");
  assert.equal(classifyStepFailure("remote: Authentication failed for 'https://…'"), "auth");
  assert.equal(
    classifyStepFailure("fatal: could not read Username for 'https://github.com'"),
    "auth",
  );
  assert.equal(classifyStepFailure("gh: HTTP 401 Unauthorized"), "auth");
  assert.equal(classifyStepFailure("gh: HTTP 403 Forbidden"), "auth");
  assert.equal(classifyStepFailure("remote: Repository not found."), "auth");
  assert.equal(classifyStepFailure("fatal: Could not resolve host: github.com"), "network");
  assert.equal(classifyStepFailure("fatal: unable to access '…': Failed to connect"), "network");
  assert.equal(
    classifyStepFailure("ssh: connect to host github.com: Connection timed out"),
    "network",
  );
  assert.equal(classifyStepFailure("fatal: early EOF"), "network");
  assert.equal(classifyStepFailure("error: RPC failed; curl 92"), "network");
  assert.equal(classifyStepFailure("fatal: the remote end hung up unexpectedly"), "network");
  assert.equal(classifyStepFailure("error: Recv failure: Connection reset by peer"), "network");
  assert.equal(classifyStepFailure("fatal: cannot change to '/gone': No such file"), "gone");
  assert.equal(classifyStepFailure("fatal: not a git repository"), "gone");
  assert.equal(classifyStepFailure("fatal: something nobody predicted"), "unknown");
  assert.equal(classifyStepFailure(""), "unknown");
  // Order matters: a lock failure that ALSO mentions a network word is still `busy`.
  assert.equal(
    classifyStepFailure("fatal: Unable to create 'shallow.lock': File exists.\nearly EOF"),
    "busy",
  );
});

void test("stderrSummary quotes ONE diagnostic line, never git's whole progress stream", () => {
  // git separates progress with `\r`, so a whole fetch's progress is a single
  // newline-delimited line. Splitting on `\n` alone put hundreds of
  // `Receiving objects: NN% (…)` updates into the UI's failure banner —
  // observed in a real browser before this was fixed.
  const realistic =
    "Receiving objects:  47% (228543/486260), 53.12 MiB | 26.39 MiB/s\r" +
    "Receiving objects:  79% (384146/486260), 80.11 MiB | 26.51 MiB/s\r" +
    "error: index-pack died of signal 15\r" +
    "fatal: index-pack failed\n";
  assert.equal(stderrSummary(realistic), "fatal: index-pack failed");
  const message = failureMessage("unknown", realistic);
  assert.ok(!message.includes("Receiving objects"), message);
  assert.ok(message.length < 120, `too long to be a sentence: ${message.length}`);

  // The LAST diagnostic wins: a fetch can warn before it fails.
  assert.equal(
    stderrSummary("warning: redirecting\nfatal: first\nfatal: the real one"),
    "fatal: the real one",
  );
  // No `fatal:`/`error:` at all: the last non-empty segment, still bounded.
  assert.equal(stderrSummary("something odd\n\n"), "something odd");
  assert.equal(stderrSummary(""), "");
  const long = `fatal: ${"x".repeat(500)}`;
  assert.equal(stderrSummary(long).length, 160);
  assert.ok(stderrSummary(long).endsWith("…"));

  // The classified failures never quote git at all — their copy is purr's own.
  assert.ok(!failureMessage("network", realistic).includes("Receiving"));
  assert.ok(!failureMessage("disk", realistic).includes("Receiving"));
});

/* ----------------------------------------------------------------- test 18 */

void test("the adaptive step doubles while fast, holds in the middle, and halves when slow", () => {
  // The design's schedule: 2 s, 2 s, 70 s -> --deepen=100, 200, 400, 200.
  let step = 100;
  const sizes = [step];
  for (const duration of [2_000, 2_000, 70_000]) {
    step = nextStep(step, duration);
    sizes.push(step);
  }
  assert.deepEqual(sizes, [100, 200, 400, 200]);
  // A step in the middle band changes nothing.
  assert.equal(nextStep(400, 30_000), 400);
  // Bounded both ways.
  assert.equal(nextStep(4000, 1_000), 4000);
  assert.equal(nextStep(50, 90_000), 50);
});

void test("the whole-job percent is a clamped estimate that never reads 100", () => {
  assert.equal(jobPercent(0, 12_041), 0);
  assert.equal(jobPercent(6_020, 12_041), 50);
  // The numerator counts every branch, the denominator only the default one,
  // so the ratio can legally exceed 1 before the clone is actually complete —
  // and `full`, not 100%, is what says it finished.
  assert.equal(jobPercent(12_041, 12_041), 99);
  assert.equal(jobPercent(20_000, 12_041), 99);
  // No denominator: indeterminate, not a fabricated number.
  assert.equal(jobPercent(500, null), null);
  assert.equal(jobPercent(500, 0), null);
});

/* ----------------------------- the fixture the loop tests run against */

/**
 * Every deepener created since the current test's fixture was built.
 *
 * `shallowFixture` registers a hook that stops all of them BEFORE that fixture's
 * scratch directory is removed, and that ordering is the entire point: `t.after`
 * hooks run in REGISTRATION order, so a `stopAll` registered at creation time —
 * necessarily after the fixture exists — would run AFTER the `rmSync`, leaving a
 * real `git fetch` child writing into a directory being deleted underneath it.
 * That race is what `tmpDir`'s `rmSync` retries were papering over, and a test
 * that fails or times out (so its assertions never get to stop the job) is
 * exactly when it bites.
 */
let liveDeepeners: Deepener[] = [];

/** `createDeepener`, tracked for the hook above. */
const newDeepener = (options: DeepenerOptions = {}): Deepener => {
  const deepener = createDeepener(options);
  liveDeepeners.push(deepener);
  return deepener;
};

const shallowFixture = (
  t: TestContext,
  label: string,
): Promise<{ fixture: ScratchRemote; dir: string; repo: string }> => {
  // Registered BEFORE `tmpDir`, so it runs before the removal it protects.
  const tracked: Deepener[] = [];
  liveDeepeners = tracked;
  t.after(() => {
    for (const deepener of tracked) deepener.stopAll();
  });
  const root = tmpDir(t, `purr-${label}-`);
  const fixture = makeScratchRemote(root, { baseCommits: 40, prCommits: 3 });
  const dir = initShallowClone(fixture, join(root, "cache"));
  const repo = `${fixture.owner}/${fixture.repo}`;
  return fetchPullRequest(
    {
      number: fixture.number,
      baseRefName: "main",
      commits: fixture.prCommits.map((oid) => ({ oid })),
    },
    { dir, managed: true, mergeBase: fixture.mergeBase },
  ).then(async () => {
    assert.equal(await isShallowRepository(dir), true, "the fixture clone must start shallow");
    return { fixture, dir, repo };
  });
};

/* ----------------------------------------------------------------- test 13 */

void test("a job steps a real shallow clone to complete, reports progress, and sweeps exactly once", async (t) => {
  const { fixture, dir, repo } = await shallowFixture(t, "deepen-e2e");
  const swept: string[] = [];
  const steps: number[] = [];
  const deepener = newDeepener({
    queue: createFetchQueue(),
    commitsTotal: () => Promise.resolve(41),
    onCloneComplete: (completed) => {
      swept.push(completed);
    },
    spawn: (args, onStderr) => {
      steps.push(args.length);
      // Delegate to the real git, so this really does deepen the clone.
      return realSpawn(args, onStderr);
    },
  });

  const started = await deepener.ensure(dir, repo);
  assert.equal(started.state, "deepening");
  assert.equal(started.progress?.step, 0, "no step has been attempted yet");
  assert.deepEqual(deepener.activeDirs(), new Set([dir]));

  const observedSteps: number[] = [];
  const observedPercents: (number | null)[] = [];
  await until(async () => {
    const snapshot = await deepener.state(dir, repo);
    if (snapshot.progress) {
      observedSteps.push(snapshot.progress.step);
      observedPercents.push(snapshot.progress.percent);
    }
    return snapshot.state === "full";
  }, "the job to complete");
  assert.ok(observedSteps.includes(1), `step never reached 1: ${observedSteps.join(",")}`);
  assert.ok(
    observedSteps.every((step, index) => index === 0 || step >= (observedSteps[index - 1] ?? 0)),
    `step must only count up: ${observedSteps.join(",")}`,
  );
  assert.ok(
    observedPercents.every((percent) => percent === null || (percent >= 0 && percent <= 99)),
    `percent must stay a clamped estimate: ${observedPercents.join(",")}`,
  );
  const done = await deepener.state(dir, repo);
  assert.equal(done.state, "full");
  assert.equal(done.progress, null, "a finished job carries no progress");
  assert.equal(done.error, null);
  assert.ok(done.bytes > 0);
  assert.equal(await isShallowRepository(dir), false);
  assert.ok(steps.length >= 1, "at least one step ran");
  assert.deepEqual(swept, [dir], "the cap-only sweep fires exactly once, on completion");
  assert.deepEqual(deepener.activeDirs(), new Set());

  // Every commit on the origin's default branch is local now.
  assert.equal(
    scratchGit(dir, "rev-list", "--count", "--all"),
    scratchGit(fixture.originDir, "rev-list", "--count", "refs/heads/main"),
  );
});

/* ----------------------------------------------------------------- test 14 */

void test("single-flight: two ensure calls share one job; a complete clone spawns nothing", async (t) => {
  const { dir, repo } = await shallowFixture(t, "deepen-single");
  const argv: string[][] = [];
  let concurrent = 0;
  let peak = 0;
  const deepener = newDeepener({
    queue: createFetchQueue(),
    commitsTotal: () => Promise.resolve(41),
    spawn: (args, onStderr) => {
      argv.push(args);
      concurrent += 1;
      peak = Math.max(peak, concurrent);
      const handle = realSpawn(args, onStderr);
      return {
        kill: handle.kill,
        done: handle.done.then((result) => {
          concurrent -= 1;
          return result;
        }),
      };
    },
  });

  // Both asked before either answers: their preflight reads overlap.
  const [first, second] = await Promise.all([
    deepener.ensure(dir, repo),
    deepener.ensure(dir, repo),
  ]);
  assert.equal(first.state, "deepening");
  assert.equal(second.state, "deepening");
  assert.deepEqual(deepener.activeDirs(), new Set([dir]), "one job, not two");
  await until(
    async () => (await deepener.state(dir, repo)).state === "full",
    "the job to complete",
  );
  assert.equal(peak, 1, "never two git children at once");
  // ONE job, so exactly one step at the opening size — two jobs sharing the
  // queue would still never overlap, but they would each open with their own.
  assert.equal(
    argv.filter((args) => args.includes("--deepen=100")).length,
    1,
    `two jobs ran: ${argv.map((args) => args.join(" ")).join(" | ")}`,
  );

  // A complete clone: no-op, and no spawn at all.
  const before = argv.length;
  const again = await deepener.ensure(dir, repo);
  assert.equal(again.state, "full");
  await tick();
  assert.equal(argv.length, before, "a complete clone spawns nothing");
});

/* ----------------------------------------------------------------- test 15 */

void test("resume: a job stopped after two steps continues from that depth, never from zero", async (t) => {
  const { dir, repo } = await shallowFixture(t, "deepen-resume");
  const commitsAt = (): number => Number(scratchGit(dir, "rev-list", "--count", "--all"));

  let stepsBeforeStop = 0;
  const firstDeepener = newDeepener({
    queue: createFetchQueue(),
    commitsTotal: () => Promise.resolve(41),
    // A tiny step so the fixture needs several, then kill the third child —
    // the shape of a server going away mid-download.
    spawn: (args, onStderr) => {
      stepsBeforeStop += 1;
      const handle = realSpawn(withStep(args, 5), onStderr);
      if (stepsBeforeStop >= 3) handle.kill("SIGTERM");
      return handle;
    },
  });
  await firstDeepener.ensure(dir, repo);
  await until(
    async () => (await firstDeepener.state(dir, repo)).state === "shallow",
    "the interrupted job to stop",
  );
  const afterStop = commitsAt();
  assert.ok(afterStop > 0, "the completed steps' packs are committed");
  assert.equal(await isShallowRepository(dir), true, "still a valid shallow clone");
  assert.deepEqual(firstDeepener.activeDirs(), new Set());

  // A FRESH deepener, with nothing persisted anywhere: the clone's own
  // `shallow` file is the only checkpoint there is.
  const resumed = newDeepener({
    queue: createFetchQueue(),
    commitsTotal: () => Promise.resolve(41),
    spawn: realSpawn,
  });
  const observed: number[] = [];
  await resumed.ensure(dir, repo);
  await until(async () => {
    observed.push(commitsAt());
    return (await resumed.state(dir, repo)).state === "full";
  }, "the resumed job to complete");
  assert.ok(
    observed.every((count, index) => index === 0 || count >= (observed[index - 1] ?? 0)),
    `commits local never decreased: ${observed.join(",")}`,
  );
  assert.ok(commitsAt() > afterStop, "it made progress past where it stopped");
  assert.equal(await isShallowRepository(dir), false);
});

/* ----------------------------------------------------------------- test 16 */

void test("retry: two network failures then success; a disk failure never retries", async (t) => {
  const { dir, repo } = await shallowFixture(t, "deepen-retry");
  const slept: number[] = [];
  let attempts = 0;
  const deepener = newDeepener({
    queue: createFetchQueue(),
    commitsTotal: () => Promise.resolve(41),
    sleep: (ms) => {
      slept.push(ms);
      return Promise.resolve();
    },
    spawn: (args, onStderr) => {
      attempts += 1;
      if (attempts <= 2) return failingStep("fatal: early EOF\nfatal: the remote end hung up");
      return realSpawn(args, onStderr);
    },
  });
  await deepener.ensure(dir, repo);
  await until(
    async () => (await deepener.state(dir, repo)).state === "full",
    "the retried job to complete",
  );
  assert.ok(attempts >= 3, `three or more attempts, got ${attempts}`);
  assert.deepEqual(slept, [10_000, 60_000], "the network backoff schedule, in order");
  assert.equal((await deepener.state(dir, repo)).error, null);

  // A disk failure: no retry at all, and the disk copy.
  const { dir: diskDir, repo: diskRepo } = await shallowFixture(t, "deepen-disk");
  const diskSlept: number[] = [];
  let diskAttempts = 0;
  const diskDeepener = newDeepener({
    queue: createFetchQueue(),
    commitsTotal: () => Promise.resolve(41),
    sleep: (ms) => {
      diskSlept.push(ms);
      return Promise.resolve();
    },
    spawn: () => {
      diskAttempts += 1;
      return failingStep("fatal: write error: No space left on device");
    },
  });
  await diskDeepener.ensure(diskDir, diskRepo);
  await until(
    async () => (await diskDeepener.state(diskDir, diskRepo)).state === "failed",
    "the disk failure",
  );
  const failed = await diskDeepener.state(diskDir, diskRepo);
  assert.equal(diskAttempts, 1);
  assert.deepEqual(diskSlept, []);
  assert.equal(failed.failure, "disk");
  assert.match(failed.error ?? "", /Not enough disk space/);
  assert.equal(failed.progress, null);
  assert.deepEqual(diskDeepener.activeDirs(), new Set());
});

/* ------------------- the step cap, and the finishing --unshallow fetch */

void test("a step that removes no shallow root escalates straight to --unshallow", async (t) => {
  const { dir, repo } = await shallowFixture(t, "deepen-noshrink");
  const flags: string[] = [];
  const deepener = newDeepener({
    queue: createFetchQueue(),
    commitsTotal: () => Promise.resolve(41),
    spawn: (args, onStderr) => {
      const flag = args.find((arg) => arg.startsWith("--deepen=") || arg === "--unshallow") ?? "";
      flags.push(flag);
      // Every `--deepen` succeeds while changing nothing: the shape of a root
      // reachable only along a ref this deepen does not reach far enough on.
      if (flag !== "--unshallow") {
        return { done: Promise.resolve({ status: 0, signal: null, stderr: "" }), kill: () => {} };
      }
      return realSpawn(args, onStderr);
    },
  });
  await deepener.ensure(dir, repo);
  await until(
    async () => (await deepener.state(dir, repo)).state === "full",
    "the unshallow to finish it",
  );
  // ONE deepen (which removed nothing), then the finishing fetch — not a loop.
  assert.deepEqual(flags, ["--deepen=100", "--unshallow"]);
  assert.equal(await isShallowRepository(dir), false);
});

void test("stepping is capped: after MAX_DEEPEN_STEPS the job finishes with one --unshallow", async (t) => {
  const { dir, repo } = await shallowFixture(t, "deepen-cap");
  const flags: string[] = [];
  // Tiny steps that each remove SOME root, so the shrinkage rule never fires
  // and only the cap can stop the loop — the `rails/rails` shape, where 603
  // branches keep roots alive for step after step at 100 MB a step.
  const deepener = newDeepener({
    queue: createFetchQueue(),
    commitsTotal: () => Promise.resolve(41),
    spawn: (args, onStderr) => {
      const flag = args.find((arg) => arg.startsWith("--deepen=") || arg === "--unshallow") ?? "";
      flags.push(flag);
      return realSpawn(flag === "--unshallow" ? args : withStep(args, 1), onStderr);
    },
  });
  await deepener.ensure(dir, repo);
  // A BOUND on the number of fetches, checked before waiting for completion:
  // without the finishing `--unshallow` the loop would step forever and this
  // test would hang rather than fail, which is the difference between a test
  // that reports a regression and one that stalls CI.
  await until(
    () => flags.length > MAX_DEEPEN_STEPS,
    "more than the step cap to have been attempted",
  );
  assert.ok(
    flags.length <= MAX_DEEPEN_STEPS + 1,
    `the loop must stop stepping at the cap, got ${flags.length}: ${flags.join(" ")}`,
  );
  await until(
    async () => (await deepener.state(dir, repo)).state === "full",
    "the capped job to finish",
  );
  assert.equal(flags[flags.length - 1], "--unshallow", flags.join(" "));
  assert.equal(
    flags.filter((flag) => flag.startsWith("--deepen=")).length,
    MAX_DEEPEN_STEPS,
    `exactly the cap, then the finishing fetch: ${flags.join(" ")}`,
  );
  assert.equal(await isShallowRepository(dir), false);
});

void test("roots that even --unshallow cannot resolve fail the job, without touching the review", async (t) => {
  const { dir, repo } = await shallowFixture(t, "deepen-stuck");
  const deepener = newDeepener({
    queue: createFetchQueue(),
    commitsTotal: () => Promise.resolve(41),
    // Every fetch succeeds and changes nothing at all — the clone stays
    // shallow forever, which must be a bounded failure rather than a loop.
    spawn: () => ({
      done: Promise.resolve({ status: 0, signal: null, stderr: "" }),
      kill: () => {},
    }),
  });
  await deepener.ensure(dir, repo);
  await until(
    async () => (await deepener.state(dir, repo)).state === "failed",
    "the stuck job to give up",
  );
  const failed = await deepener.state(dir, repo);
  assert.equal(failed.failure, "unknown");
  assert.match(failed.error ?? "", /shallow root\(s\) remain after an unshallow fetch/);
  // The clone is untouched and still perfectly usable for the review.
  assert.equal(await isShallowRepository(dir), true);
  assert.deepEqual(deepener.activeDirs(), new Set());
});

/* ----------------------------------------------------------------- test 17 */

void test("stopAll SIGTERMs the child, leaves the job shallow (not failed), and empties activeDirs", async (t) => {
  const { dir, repo } = await shallowFixture(t, "deepen-stop");
  const signals: string[] = [];
  let started = false;
  const deepener = newDeepener({
    queue: createFetchQueue(),
    commitsTotal: () => Promise.resolve(41),
    spawn: () => {
      started = true;
      let settle: ((result: StepResult) => void) | null = null;
      const done = new Promise<StepResult>((resolve) => {
        settle = resolve;
      });
      return {
        done,
        kill: (signal) => {
          signals.push(signal);
          settle?.({ status: null, signal, stderr: "" });
        },
      };
    },
  });

  await deepener.ensure(dir, repo);
  await until(() => started, "the first step to start");
  deepener.stopAll();

  assert.deepEqual(signals, ["SIGTERM"]);
  const state = await deepener.state(dir, repo);
  assert.equal(state.state, "shallow", "a stopped job is shallow, not failed");
  assert.equal(state.error, null);
  assert.equal(state.progress, null);
  assert.deepEqual(deepener.activeDirs(), new Set());
  assert.equal(await isShallowRepository(dir), true);
});

/* --------------------------------------------------------- test helpers */

/** Replaces `--deepen=<n>` with a smaller step, so a test needs several. */
const withStep = (args: string[], step: number): string[] =>
  args.map((arg) => (arg.startsWith("--deepen=") ? `--deepen=${step}` : arg));

/** A step that fails immediately with the given stderr. */
const failingStep = (stderr: string): StepHandle => ({
  done: Promise.resolve({ status: 128, signal: null, stderr }),
  kill: () => {},
});

/* ------------------ C6/C7/plausibles: what a stopped job leaves behind */

void test("stopAll kills the process GROUP, so a fetch's transport helpers die with it", async (t) => {
  const { dir, repo } = await shallowFixture(t, "deepen-group");
  // A real child that itself forks — the shape of `git fetch` over https, which
  // does the transfer in a `git-remote-https` child that in turn runs `curl`.
  // SIGTERM to git alone left those running, writing into a cache dir the next
  // purr's at-start sweep may rename away.
  const script = join(dir, "..", "forker.sh");
  writeFileSync(script, '#!/bin/sh\nsleep 120 &\necho $! > "$1"\nsleep 120\n', { mode: 0o755 });
  const grandchildPidFile = join(dir, "..", "grandchild.pid");
  let childPid: number | undefined;
  const deepener = newDeepener({
    queue: createFetchQueue(),
    commitsTotal: () => Promise.resolve(41),
    spawn: () => {
      const child = spawn(script, [grandchildPidFile], { stdio: "ignore", detached: true });
      childPid = child.pid;
      return {
        done: new Promise<StepResult>((resolve) => {
          child.on("close", (status, signal) => resolve({ status, signal, stderr: "" }));
        }),
        kill: (signal) => {
          if (child.pid === undefined) return;
          process.kill(-child.pid, signal);
        },
      };
    },
  });
  await deepener.ensure(dir, repo);
  await until(() => existsSync(grandchildPidFile), "the grandchild to report its pid");
  const grandchildPid = Number(readFileSync(grandchildPidFile, "utf8").trim());
  assert.ok(grandchildPid > 0);
  assert.ok(alive(grandchildPid), "the grandchild must be running before the test means anything");

  deepener.stopAll();
  await until(() => !alive(grandchildPid), "the grandchild to die with the group");
  // Killed is not yet reaped: the shell lingers as a zombie until Node collects it.
  assert.ok(childPid !== undefined);
  await until(() => !alive(childPid!), "the child to be reaped");
  assert.deepEqual(deepener.activeDirs(), new Set());
  assert.equal((await deepener.state(dir, repo)).state, "shallow");
});

void test("a step reaps the tmp_pack debris a killed fetch left, and the inventory never counted it", async (t) => {
  const { dir, repo } = await shallowFixture(t, "deepen-tmppack");
  const packDir = join(dir, "objects", "pack");
  mkdirSync(packDir, { recursive: true });
  const debris = ["tmp_pack_abc123", "tmp_idx_abc123"];
  for (const name of debris) writeFileSync(join(packDir, name), "x".repeat(4096));
  const realPack = join(packDir, "keep-me.pack");
  writeFileSync(realPack, "y".repeat(4096));

  // Never inventory: git's own prune waits two weeks, and counting the debris
  // made a SIGKILLed download look like permanent disk usage, which then drove
  // the size cap to evict OTHER repos.
  const withDebris = sizeOfDir(dir);
  rmSync(join(packDir, "tmp_pack_abc123"));
  rmSync(join(packDir, "tmp_idx_abc123"));
  assert.equal(withDebris, sizeOfDir(dir), "tmp packs must not count toward the cache's size");
  for (const name of debris) writeFileSync(join(packDir, name), "x".repeat(4096));

  // Directly, and then through a real step.
  assert.equal(reapTempPacks(dir), 2);
  assert.ok(existsSync(realPack), "a real pack must survive");
  for (const name of debris) writeFileSync(join(packDir, name), "x".repeat(4096));
  const deepener = newDeepener({
    queue: createFetchQueue(),
    commitsTotal: () => Promise.resolve(41),
    spawn: realSpawn,
  });
  await deepener.ensure(dir, repo);
  await until(async () => (await deepener.state(dir, repo)).state === "full", "the job to finish");
  for (const name of debris) {
    assert.ok(!existsSync(join(packDir, name)), `${name} must be gone`);
  }
  assert.ok(existsSync(realPack));
});

void test("a record whose first read failed is not kept: the next call reads again", async () => {
  let reads = 0;
  const deepener = newDeepener({
    exists: () => true,
    sizeOf: () => 0,
    isShallow: () => {
      reads++;
      if (reads === 1) return Promise.reject(new Error("first read"));
      return false;
    },
  });
  await assert.rejects(deepener.state("/unused", "o/r"), /first read/);
  assert.equal((await deepener.state("/unused", "o/r")).state, "full");
});

for (const stop of ["cancel", "stopAll"] as const) {
  void test(`an ensure still reading when ${stop} runs never starts a job after it`, async (t) => {
    const dir = tmpDir(t, "purr-deepen-pending-");
    const read: { entered: () => void; release: (n: number) => void } = {
      entered: () => {},
      release: () => {},
    };
    const reading = new Promise<void>((resolve) => {
      read.entered = resolve;
    });
    let reads = 0;
    let spawns = 0;
    const deepener = newDeepener({
      queue: createFetchQueue(),
      exists: () => true,
      isShallow: () => true,
      shallowRoots: () => new Set(),
      sizeOf: () => 0,
      commitsTotal: () => Promise.resolve(100),
      commitsLocal: () => {
        reads++;
        if (reads > 1) return 5;
        read.entered();
        return new Promise<number>((resolve) => {
          read.release = resolve;
        });
      },
      spawn: () => {
        spawns++;
        const step: { finish: (result: StepResult) => void } = { finish: () => {} };
        return {
          done: new Promise<StepResult>((resolve) => {
            step.finish = resolve;
          }),
          kill: () => step.finish({ status: null, signal: "SIGTERM", stderr: "" }),
        };
      },
    });
    // An automatic ensure waits on its first read...
    const older = deepener.ensure(dir, "o/r");
    await reading;
    // ...while an explicit one starts the job, which is then stopped.
    await deepener.ensure(dir, "o/r", { consented: true });
    await until(() => spawns === 1, "the started job's first step");
    if (stop === "cancel") await deepener.cancel(dir, "o/r");
    else deepener.stopAll();
    read.release(5);
    await older;
    await tick();
    await tick();
    assert.equal(spawns, 1, "the older ensure must not restart the stopped download");
    assert.deepEqual(deepener.activeDirs(), new Set());
  });
}

void test("a step queued when stopAll runs never spawns, and ensure afterwards starts exactly one loop", async (t) => {
  const { dir, repo } = await shallowFixture(t, "deepen-race");
  const spawns: string[] = [];
  const gate: { release: (() => void) | null } = { release: null };
  const queue = createFetchQueue();
  const deepener = newDeepener({
    queue,
    commitsTotal: () => Promise.resolve(41),
    spawn: (args) => {
      spawns.push(args.find((arg) => arg.startsWith("--deepen=")) ?? "");
      return {
        done: new Promise<StepResult>((resolve) => {
          gate.release = () => resolve({ status: 0, signal: null, stderr: "" });
        }),
        kill: () => gate.release?.(),
      };
    },
  });

  await deepener.ensure(dir, repo);
  await until(() => spawns.length === 1, "the first step to spawn");
  // Occupy the lane with a FOREGROUND section, so the job's next step queues
  // behind it — the window in which `stopAll` used to leave a step that would
  // spawn afterwards with nothing holding its handle.
  const foregroundGate: { release: (() => void) | null } = { release: null };
  const foreground = queue.runExclusive(
    dir,
    {},
    () =>
      new Promise<void>((resolve) => {
        foregroundGate.release = resolve;
      }),
  );
  gate.release?.();
  // The step's own git reads finish before it frees the lane.
  await until(() => foregroundGate.release !== null, "the foreground section to start");
  await tick();

  deepener.stopAll();
  const afterStop = spawns.length;

  // A Retry racing shutdown, BEFORE the stopped loop has unwound: its step is
  // still queued behind the foreground section, so both loops are alive at
  // once. This is the window the generation counter exists for — the stale
  // loop's own cleanup must not report the LIVE job as finished on its way out,
  // and its queued step must not spawn.
  await deepener.ensure(dir, repo);
  foregroundGate.release?.();
  await foreground;
  await until(() => spawns.length === afterStop + 1, "the retried job's first step");
  await tick();
  await tick();
  assert.equal(spawns.length, afterStop + 1, "exactly one loop is running");
  // WHICH step spawned, not just how many: the stale loop's queued step is the
  // NEXT one (`--deepen=200`, the adaptive controller having doubled after a fast
  // first step) and the live loop's is a fresh `--deepen=100`. A count alone
  // cannot tell them apart — and the stale one satisfies it just as well, which
  // is what made the token check in `runStep` unpinned.
  assert.equal(
    spawns[afterStop],
    "--deepen=100",
    `the live loop's first step must be what ran: ${spawns.join(" ")}`,
  );
  assert.ok(
    !spawns.slice(afterStop).includes("--deepen=200"),
    `a step queued before stopAll must never spawn: ${spawns.join(" ")}`,
  );
  assert.deepEqual(
    deepener.activeDirs(),
    new Set([dir]),
    "the previous generation's unwind must not clear the new job's `running`",
  );
  assert.equal((await deepener.state(dir, repo)).state, "deepening");
  deepener.stopAll();
});

void test("cancel stops a running job, leaves it resumable, and is a no-op when nothing runs", async (t) => {
  const { dir, repo } = await shallowFixture(t, "deepen-cancel");
  const signals: string[] = [];
  let started = false;
  const deepener = newDeepener({
    queue: createFetchQueue(),
    commitsTotal: () => Promise.resolve(41),
    spawn: () => {
      started = true;
      let settle: ((result: StepResult) => void) | null = null;
      const done = new Promise<StepResult>((resolve) => {
        settle = resolve;
      });
      return {
        done,
        kill: (signal) => {
          signals.push(signal);
          settle?.({ status: null, signal, stderr: "" });
        },
      };
    },
  });

  // Nothing running: reports the clone, changes nothing.
  const idle = await deepener.cancel(dir, repo);
  assert.equal(idle.state, "shallow");
  assert.deepEqual(signals, []);

  await deepener.ensure(dir, repo);
  await until(() => started, "the step to start");
  const cancelled = await deepener.cancel(dir, repo);
  assert.deepEqual(signals, ["SIGTERM"]);
  assert.equal(
    cancelled.state,
    "shallow",
    "cancelled, not failed — every finished step is committed",
  );
  assert.equal(cancelled.progress, null);
  assert.equal(cancelled.error, null);
  assert.deepEqual(deepener.activeDirs(), new Set());
  assert.equal(await isShallowRepository(dir), true);
  // Resumable: asking again starts a new job from where the clone is.
  const resumed = await deepener.ensure(dir, repo);
  assert.equal(resumed.state, "deepening");
  deepener.stopAll();
});

/* ---------------------- C8: consent before a multi-gigabyte finish */

void test("the finishing unshallow stops for consent above the size cap, and proceeds below it", async (t) => {
  const big = await shallowFixture(t, "deepen-large");
  const flags: string[] = [];
  const stepping = (args: string[], onStderr: (chunk: string) => void): ReturnType<DeepenSpawn> => {
    const flag = args.find((arg) => arg.startsWith("--deepen=") || arg === "--unshallow") ?? "";
    flags.push(flag);
    // Every deepen succeeds while removing no root, so the job reaches the
    // finishing fetch immediately.
    if (flag !== "--unshallow") {
      return { done: Promise.resolve({ status: 0, signal: null, stderr: "" }), kill: () => {} };
    }
    return realSpawn(args, onStderr);
  };
  const deepener = newDeepener({
    queue: createFetchQueue(),
    scale: () => Promise.resolve({ commits: 41, bytes: 900 * 1024 * 1024 }),
    autoMaxBytes: () => 500 * 1024 * 1024,
    spawn: stepping,
  });
  await deepener.ensure(big.dir, big.repo);
  await until(
    async () => (await deepener.state(big.dir, big.repo)).state === "large",
    "the consent stop",
  );
  const large = await deepener.state(big.dir, big.repo);
  assert.ok(!flags.includes("--unshallow"), `it must not have started: ${flags.join(" ")}`);
  assert.equal(large.remoteBytes, 900 * 1024 * 1024, "the size the UI puts in front of the user");
  assert.match(large.error ?? "", /900 MB/);
  assert.equal(await isShallowRepository(big.dir), true, "and the clone is untouched and usable");

  // An AUTOMATIC trigger must not restart it — that is what `large` means.
  const again = await deepener.ensure(big.dir, big.repo);
  assert.equal(again.state, "large");
  await tick();
  assert.ok(!flags.includes("--unshallow"));

  // An explicit request does, and finishes.
  await deepener.ensure(big.dir, big.repo, { consented: true });
  await until(
    async () => (await deepener.state(big.dir, big.repo)).state === "full",
    "the consented download",
  );
  assert.ok(flags.includes("--unshallow"));

  // Under the cap, nothing changes: no consent, no stop.
  const small = await shallowFixture(t, "deepen-small");
  const smallFlags: string[] = [];
  const smallDeepener = newDeepener({
    queue: createFetchQueue(),
    scale: () => Promise.resolve({ commits: 41, bytes: 10 * 1024 * 1024 }),
    autoMaxBytes: () => 500 * 1024 * 1024,
    spawn: (args, onStderr) => {
      smallFlags.push(
        args.find((arg) => arg.startsWith("--deepen=") || arg === "--unshallow") ?? "",
      );
      return stepping(args, onStderr);
    },
  });
  await smallDeepener.ensure(small.dir, small.repo);
  await until(
    async () => (await smallDeepener.state(small.dir, small.repo)).state === "full",
    "the small repo",
  );
  assert.ok(smallFlags.includes("--unshallow"));
});

void test("`eager` is exempt from the size cap, and a job that is finishing reports no percentage", async (t) => {
  const { dir, repo } = await shallowFixture(t, "deepen-eager");
  const states: { finishing: boolean; percent: number | null }[] = [];
  const deepener = newDeepener({
    queue: createFetchQueue(),
    scale: () => Promise.resolve({ commits: 41, bytes: 5 * 1024 * 1024 * 1024 }),
    autoMaxBytes: () => 1024,
    // `eager` means "clone the whole thing up front" — consent by configuration.
    eager: () => true,
    spawn: (args, onStderr) => {
      const flag = args.find((arg) => arg.startsWith("--deepen=") || arg === "--unshallow") ?? "";
      if (flag !== "--unshallow") {
        return { done: Promise.resolve({ status: 0, signal: null, stderr: "" }), kill: () => {} };
      }
      return realSpawn(args, onStderr);
    },
  });
  await deepener.ensure(dir, repo);
  await until(async () => {
    const now = await deepener.state(dir, repo);
    if (now.progress) states.push({ finishing: now.finishing, percent: now.progress.percent });
    return now.state === "full";
  }, "the exempt job to finish");
  assert.notEqual(
    (await deepener.state(dir, repo)).state,
    "large",
    "eager must never stop for consent",
  );
  const finishing = states.filter((entry) => entry.finishing);
  assert.ok(finishing.length > 0, "the finishing phase must be visible");
  assert.ok(
    finishing.every((entry) => entry.percent === null),
    "a whole-job percentage means nothing once there are no more steps",
  );
});

/* -------------------- N2: consent, and what a cancel remembers */

void test("Download now on an already-running automatic job is consent, not a no-op", async (t) => {
  // The click arrives while the automatic job is still stepping — which is
  // exactly when a user reaches for it. Dropped (`if (job.running) return`), it
  // did nothing at all: the job ran on to the size gate, stopped `large` again,
  // and the only way through was to Stop it and ask twice.
  const { dir, repo } = await shallowFixture(t, "deepen-consent-running");
  const flags: string[] = [];
  const firstStep: { release: (() => void) | null } = { release: null };
  const deepener = newDeepener({
    queue: createFetchQueue(),
    scale: () => Promise.resolve({ commits: 41, bytes: 900 * 1024 * 1024 }),
    autoMaxBytes: () => 500 * 1024 * 1024,
    spawn: (args, onStderr) => {
      const flag = args.find((arg) => arg.startsWith("--deepen=") || arg === "--unshallow") ?? "";
      flags.push(flag);
      if (flag === "--unshallow") return realSpawn(args, onStderr);
      // The first step is held open, so the consent below really does land on a
      // RUNNING job; it then succeeds while removing no root, so the job
      // escalates straight to the finishing fetch and meets the size gate.
      return {
        done: new Promise<StepResult>((resolve) => {
          firstStep.release = () => resolve({ status: 0, signal: null, stderr: "" });
        }),
        kill: () => firstStep.release?.(),
      };
    },
  });
  t.after(() => deepener.stopAll());

  await deepener.ensure(dir, repo);
  await until(() => flags.length === 1, "the automatic job's first step");
  const consented = await deepener.ensure(dir, repo, { consented: true });
  assert.equal(consented.state, "deepening", "the running job is what answers");

  firstStep.release?.();
  await until(
    async () => (await deepener.state(dir, repo)).state === "full",
    "the consented download to finish",
  );
  assert.ok(flags.includes("--unshallow"), `the finishing fetch must have run: ${flags.join(" ")}`);
  assert.notEqual((await deepener.state(dir, repo)).state, "large");
});

void test("a cancel remembers the size gate: the next automatic trigger stops without a fetch", async (t) => {
  // `cancel` re-derives `shallow` from the clone, as it must — the clone really
  // is a valid shallow clone. But that erased the `large` DECISION, so the next
  // open's automatic trigger spent a step (and a `repositoryScale` call) to
  // rediscover a size cap this process had already applied.
  const { dir, repo } = await shallowFixture(t, "deepen-large-cancel");
  const flags: string[] = [];
  let scaleCalls = 0;
  const held: { release: (() => void) | null } = { release: null };
  const deepener = newDeepener({
    queue: createFetchQueue(),
    scale: () => {
      scaleCalls += 1;
      return Promise.resolve({ commits: 41, bytes: 900 * 1024 * 1024 });
    },
    autoMaxBytes: () => 500 * 1024 * 1024,
    spawn: (args) => {
      flags.push(args.find((arg) => arg.startsWith("--deepen=") || arg === "--unshallow") ?? "");
      // Succeeds while changing nothing: straight to the size gate.
      if (!args.includes("--unshallow")) {
        return { done: Promise.resolve({ status: 0, signal: null, stderr: "" }), kill: () => {} };
      }
      return {
        done: new Promise<StepResult>((resolve) => {
          held.release = () => resolve({ status: null, signal: "SIGTERM", stderr: "" });
        }),
        kill: () => held.release?.(),
      };
    },
  });
  t.after(() => deepener.stopAll());

  await deepener.ensure(dir, repo);
  await until(async () => (await deepener.state(dir, repo)).state === "large", "the size gate");
  // Consented, then stopped half way — the shape a user who changes their mind
  // produces.
  await deepener.ensure(dir, repo, { consented: true });
  await until(() => flags.includes("--unshallow"), "the consented finishing fetch");
  const cancelled = await deepener.cancel(dir, repo);
  assert.equal(cancelled.state, "large", "still the answer for what purr does UNPROMPTED");

  const fetchesBefore = flags.length;
  const scaleBefore = scaleCalls;
  const automatic = await deepener.ensure(dir, repo);
  assert.equal(automatic.state, "large");
  await tick();
  await tick();
  assert.equal(flags.length, fetchesBefore, "no step may run to rediscover a decided cap");
  assert.equal(scaleCalls, scaleBefore, "and no GraphQL call either");
  // An explicit ask still overrides it.
  assert.equal((await deepener.ensure(dir, repo, { consented: true })).state, "deepening");
  deepener.stopAll();
});

/* ------------- N4: the loop's own hard bound on how many fetches it may run */

void test("a job that keeps stepping past the hard cap fails cleanly instead of looping", async (t) => {
  // `MAX_DEEPEN_STEPS` + the escalation rule is what normally stops the loop.
  // This raises the escalation cap out of the way, so what stops it is the hard
  // guard — the backstop for a bug in that rule, whose failure mode is otherwise
  // a job that fetches against the network forever (and a test run that never
  // ends).
  const { dir, repo } = await shallowFixture(t, "deepen-runaway");
  let fetches = 0;
  const deepener = newDeepener({
    queue: createFetchQueue(),
    commitsTotal: () => Promise.resolve(41),
    maxSteps: 1000,
    // Every step succeeds, leaves the clone shallow, and removes a root — so
    // neither the shrinkage rule nor the (raised) cap can stop it.
    isShallow: () => true,
    shallowRoots: () => new Set([`root-${fetches}`]),
    commitsLocal: () => 1,
    ungraft: () => {},
    spawn: () => {
      fetches += 1;
      return { done: Promise.resolve({ status: 0, signal: null, stderr: "" }), kill: () => {} };
    },
  });
  t.after(() => deepener.stopAll());

  await deepener.ensure(dir, repo);
  await until(
    async () => (await deepener.state(dir, repo)).state === "failed",
    "the runaway job to give up",
  );
  const failed = await deepener.state(dir, repo);
  assert.equal(failed.failure, "unknown");
  assert.match(failed.error ?? "", /stopped making progress after \d+ fetches/);
  assert.ok(
    fetches <= MAX_DEEPEN_STEPS + 2,
    `the guard must bite within one fetch of the cap, ran ${fetches}`,
  );
  assert.deepEqual(deepener.activeDirs(), new Set());
});

/* ------------------- P5: what the very first progress report can say */

void test("commitsLocal counts the PR fetch's FETCH_HEAD, so a job never starts at 0 commits", async (t) => {
  // `rev-list --count --all` answers 0 for the whole of the first step: the depth
  // fetch that opened the PR writes no ref, only `FETCH_HEAD`. So the only thing
  // the UI could say about a clone that already held the PR's commits was
  // "0 commits".
  const { dir, repo } = await shallowFixture(t, "deepen-seed");
  assert.equal(
    scratchGit(dir, "rev-list", "--count", "--all"),
    "0",
    "the fixture really has no refs/heads/* yet",
  );
  const deepener = newDeepener({
    queue: createFetchQueue(),
    commitsTotal: () => Promise.resolve(41),
    // Held open, so the assertion below reads the job's OPENING progress.
    spawn: () => ({ done: new Promise<StepResult>(() => {}), kill: () => {} }),
  });
  t.after(() => deepener.stopAll());
  const started = await deepener.ensure(dir, repo);
  assert.equal(started.progress?.step, 0, "no step has run yet");
  assert.ok(
    (started.progress?.commitsLocal ?? 0) > 0,
    `the PR's own commits are local and must be counted: ${started.progress?.commitsLocal}`,
  );
  deepener.stopAll();
});

void test("a completed job reports `full` at once, even with a long read cache", async (t) => {
  const { dir, repo } = await shallowFixture(t, "deepen-readcache");
  // A deliberately long TTL: the poll route's size/shallow reads are cached so
  // a 1 Hz poll does not walk the whole clone every tick, but every place the
  // JOB changes the clone must drop that cache. Without it a finished download
  // kept reporting `shallow` until the TTL expired — a flicker in the UI, and a
  // poll that never observes completion.
  const deepener = newDeepener({
    queue: createFetchQueue(),
    commitsTotal: () => Promise.resolve(41),
    spawn: realSpawn,
    readCacheTtlMs: 60_000,
  });
  // Warm the cache while the clone is still shallow, so a stale read has
  // something wrong to report.
  assert.equal((await deepener.state(dir, repo)).state, "shallow");
  await deepener.ensure(dir, repo);
  await until(
    async () => (await deepener.state(dir, repo)).state === "full",
    "the completed job to report `full` without waiting out the read cache",
    10_000,
  );
  assert.equal(await isShallowRepository(dir), false);
  // And the reported size is the post-download one, not the warmed read.
  assert.ok((await deepener.state(dir, repo)).bytes > 0);
});

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";

import {
  LABEL,
  PERF_WORKFLOW,
  VERDICT_JOB,
  isMeasured,
  parsePull,
  update,
  whyNotMeasured,
} from "../scripts/perfGate.ts";
import type { Gh } from "../scripts/releaseGitHub.ts";

const REPO = "purr-labs/purr";
/** Commit `name`, as a full SHA. */
const sha = (name: string): string => Buffer.from(name).toString("hex").padStart(40, "0");

interface FakePull {
  number: number;
  head: string;
  labels: string[];
}

interface Attempt {
  conclusion: string;
  completedAt: string;
}

/** A changed file of the diff against main. */
type File = string | { filename: string; patch?: string; previous_filename?: string };

/**
 * GitHub as the gate reads it. A test changes it (pushes, membership, verdicts) and runs the
 * gate's update, as any event would. `history` is each commit's own ancestors.
 */
const github = (stack: string[], history: Record<string, string[]> = {}) => {
  const pulls = new Map<number, FakePull>();
  let members: number[] = [];
  const runs = new Map<
    string,
    { conclusion: string; completedAt: string; path: string; older?: Attempt[] }[]
  >();
  const files = new Map<string, File[]>();
  const statuses = new Map<
    string,
    { context: string; state: string; description: string; targetUrl: string | null }
  >();
  const ownFiles = new Map<number, string[]>();
  const concealed = new Set<number>();
  let reversed = false;
  let oldestFirst = false;
  let commits: string[] = [];
  let afterListing: (() => void) | null = null;
  let clock = 0;
  let posts: string[] = [];
  let requests = 0;
  /** Calls naming this fail, as for a commit GitHub cannot compare or a query that times out. */
  let broken: string | null = null;
  const open = (number: number, head: string, labels: string[] = []) =>
    pulls.set(number, { number, head, labels });
  stack.forEach((head, i) => open(i + 1, head));
  if (stack.length > 1) members = stack.map((_, i) => i + 1);

  const nameOf = (full: string): string =>
    Buffer.from(full.replace(/^(00)+/, ""), "hex").toString();
  const rest = (p: FakePull) => {
    const position = members.indexOf(p.number) + 1;
    return {
      number: p.number,
      head: { sha: sha(p.head) },
      labels: p.labels.map((name) => ({ name })),
      stack: position === 0 ? null : { number: 9, position, size: members.length },
    };
  };
  /** A commit's check suites, a page of them, as the query asks for them. */
  const suites = (head: string, text: string) => {
    assert.match(text, /appId: 15368/);
    assert.match(
      text,
      /checkType: ALL, checkName: "perf verdict", conclusions: \[SUCCESS, FAILURE\]/,
    );
    const all = runs.get(head) ?? [];
    const end = Number(/before: "(\d+)"/.exec(text)?.[1] ?? all.length);
    const start = Math.max(0, end - Number(/checkSuites\(last: (\d+)/.exec(text)![1]));
    return {
      pageInfo: { hasPreviousPage: start > 0, startCursor: String(start) },
      nodes: all.slice(start, end).map(({ path, conclusion, completedAt, older = [] }, i) => ({
        workflowRun: {
          url: `run-of-${head}${start + i === 0 ? "" : `-${start + i + 1}`}`,
          file: { path },
        },
        // Newest first, as GitHub lists the attempts of one run.
        checkRuns: {
          nodes: (oldestFirst
            ? [{ conclusion, completedAt }, ...older].toReversed()
            : [{ conclusion, completedAt }, ...older]
          )
            .filter((run) => ["SUCCESS", "FAILURE"].includes(run.conclusion))
            .slice(0, Number(/checkRuns\(first: (\d+)/.exec(text)![1])),
        },
      })),
    };
  };
  const filesOf = (head: string) =>
    (files.get(head) ?? ["web/src/App.tsx"]).map((f) =>
      typeof f === "string" ? { filename: f } : f,
    );
  const answerQuery = (text: string): unknown => {
    const repository: Record<string, unknown> = {};
    for (const [, alias, full] of text.matchAll(/(commit\d*): object\(oid: "([0-9a-f]{40})"\)/g)) {
      const head = nameOf(full!);
      const status = statuses.get(head);
      repository[alias!] = {
        status: status ? { context: { ...status, state: status.state.toUpperCase() } } : null,
        checkSuites: suites(head, text),
      };
    }
    for (const [, alias, number] of text.matchAll(/(pull\d+): pullRequest\(number: (\d+)\)/g)) {
      const { head } = pulls.get(Number(number))!;
      const own = ownFiles.get(Number(number)) ?? filesOf(head).map((file) => file.filename);
      const nodes = own.slice(0, 100).map((path) => ({ path }));
      repository[alias!] = {
        state: concealed.has(Number(number)) ? "CLOSED" : "OPEN",
        headRefOid: sha(head),
        files: { nodes },
      };
    }
    return { data: { repository } };
  };
  const answer = (route: string): unknown => {
    if (route.startsWith("pulls?")) {
      const listed = [...pulls.values()].map(rest);
      afterListing?.();
      return reversed ? listed.toReversed() : listed;
    }
    const single = /^commits\/([0-9a-f]{40})\/status/.exec(route);
    if (single) {
      const status = statuses.get(nameOf(single[1]!));
      return {
        statuses: status ? [{ ...status, targetUrl: undefined, target_url: status.targetUrl }] : [],
      };
    }
    const compare = /^compare\/(.+)\.\.\.([0-9a-f]{40})$/.exec(route);
    if (compare) {
      const head = nameOf(compare[2]!);
      if (compare[1] === "main") return { files: filesOf(head) };
      return {
        status: (history[head] ?? []).includes(nameOf(compare[1]!)) ? "ahead" : "diverged",
      };
    }
    throw new Error(`unexpected route ${route}`);
  };
  const gh: Gh = async (args) => {
    requests++;
    if (broken !== null && args.some((arg) => arg.includes(broken!))) throw new Error("HTTP 502");
    if (args[1] === "graphql") return JSON.stringify(answerQuery(args.at(-1)!));
    if (args.includes("POST")) {
      const field = (name: string) =>
        args.find((a) => a.startsWith(`${name}=`))!.slice(name.length + 1);
      statuses.set(
        nameOf(
          args
            .find((a) => a.includes("/statuses/"))!
            .split("/")
            .at(-1)!,
        ),
        {
          context: field("context"),
          state: field("state"),
          description: field("description"),
          targetUrl: args.some((a) => a.startsWith("target_url=")) ? field("target_url") : null,
        },
      );
      posts.push(field("state"));
      commits.push(
        nameOf(
          args
            .find((a) => a.includes("/statuses/"))!
            .split("/")
            .at(-1)!,
        ),
      );
      return "{}";
    }
    const body = answer(args.at(-1)!.replace(`repos/${REPO}/`, ""));
    return JSON.stringify(args.includes("--slurp") ? [body] : body);
  };
  return {
    open,
    close: (number: number) => pulls.delete(number),
    push: (number: number, head: string) => (pulls.get(number)!.head = head),
    label: (number: number, ...labels: string[]) => (pulls.get(number)!.labels = labels),
    stackIs: (...numbers: number[]) => (members = numbers),
    changes: (head: string, ...changed: File[]) => files.set(head, changed),
    verdict: (head: string, conclusion: string, path = PERF_WORKFLOW) =>
      runs.set(head, [
        ...(runs.get(head) ?? []),
        {
          conclusion: conclusion.toUpperCase(),
          completedAt: new Date(Date.UTC(2026, 11, 31) + 1000 * clock++).toISOString(),
          path,
        },
      ]),
    /** Another attempt of the commit's last run. */
    rerun: (head: string, conclusion: string) => {
      const last = runs.get(head)!.at(-1)!;
      last.older = [
        { conclusion: last.conclusion, completedAt: last.completedAt },
        ...(last.older ?? []),
      ];
      last.conclusion = conclusion.toUpperCase();
      last.completedAt = new Date(Date.UTC(2026, 11, 31) + 1000 * clock++).toISOString();
    },
    /** What happens right after the pull requests were listed, before anything else is read. */
    afterListing: (happens: () => void) => (afterListing = happens),
    /** Closes it for whoever asks about it by its number. */
    conceal: (number: number) => concealed.add(number),
    listAttemptsOldestFirst: () => (oldestFirst = true),
    reverseListing: () => (reversed = true),
    /** What a layer changes itself, where that differs from what it would add to main. */
    ownChanges: (number: number, ...paths: string[]) => ownFiles.set(number, paths),
    /** The verdicts in the other order. */
    reverseVerdicts: (head: string) => runs.set(head, runs.get(head)!.toReversed()),
    breakCalls: (naming: string | null) => (broken = naming),
    /** The states written, and the calls made, since the last time this was asked. */
    traffic: () => {
      const since = { posts, commits, requests };
      posts = [];
      commits = [];
      requests = 0;
      return since;
    },
    /** Runs the gate where it is to report `error`. */
    failingUpdate: (error: RegExp) => assert.rejects(update(gh, REPO), error),
    /** As statuses written before they had links. */
    dropLinks: () => statuses.forEach((status) => (status.targetUrl = null)),
    linkOf: (head: string) => statuses.get(head)?.targetUrl,
    descriptionOf: (head: string) => statuses.get(head)?.description,
    stateOf: (head: string) => statuses.get(head)?.state,
    /** Runs the gate; each open pull request's state, by number. */
    states: async () => {
      await update(gh, REPO);
      return Object.fromEntries(
        [...pulls.values()].map((p) => [p.number, statuses.get(p.head)?.state]),
      );
    },
    description: (number: number) => statuses.get(pulls.get(number)!.head)!.description,
  };
};

/** Three layers, a below b below c. */
const threeLayers = () => github(["a", "b", "c"], { b: ["a"], c: ["a", "b"] });

void test("a pull request waits, blocked, until it is measured, with or without the label", async () => {
  const hub = github(["a"]);
  assert.deepEqual(await hub.states(), { 1: "pending" });
  assert.match(hub.description(1), /Add the perf label/);
  hub.label(1, LABEL);
  assert.deepEqual(await hub.states(), { 1: "pending" });
  assert.match(hub.description(1), /Waiting for the measurement/);
  hub.verdict("a", "success");
  assert.deepEqual(await hub.states(), { 1: "success" });
  hub.label(1);
  assert.deepEqual(await hub.states(), { 1: "success" });
});

void test("a run that was skipped or cancelled decides nothing", async () => {
  const hub = threeLayers();
  hub.label(3, LABEL);
  hub.verdict("c", "skipped");
  hub.verdict("c", "cancelled");
  assert.deepEqual(await hub.states(), { 1: "pending", 2: "pending", 3: "pending" });
});

void test("a verdict from any workflow but Perf is ignored", async () => {
  const hub = github(["a"]);
  hub.verdict("a", "success", ".github/workflows/another.yml");
  assert.deepEqual(await hub.states(), { 1: "pending" });
});

void test("lower layers name the top they wait for, and pass with it", async () => {
  const hub = threeLayers();
  assert.deepEqual(await hub.states(), { 1: "pending", 2: "pending", 3: "pending" });
  assert.match(hub.description(1), /top of the stack, #3/);
  hub.verdict("c", "success");
  assert.deepEqual(await hub.states(), { 1: "success", 2: "success", 3: "success" });
  assert.match(hub.description(1), /part of #3/);
});

void test("a failed top fails itself and leaves the layers below blocked", async () => {
  const hub = threeLayers();
  hub.verdict("c", "failure");
  assert.deepEqual(await hub.states(), { 1: "pending", 2: "pending", 3: "failure" });
});

void test("the newest verdict counts, whatever order they are listed in", async () => {
  const hub = threeLayers();
  hub.verdict("c", "success");
  await hub.states();
  hub.verdict("c", "failure");
  assert.deepEqual(await hub.states(), { 1: "pending", 2: "pending", 3: "failure" });
  hub.reverseVerdicts("c");
  assert.deepEqual(await hub.states(), { 1: "pending", 2: "pending", 3: "failure" });
  hub.verdict("c", "success");
  assert.deepEqual(await hub.states(), { 1: "success", 2: "success", 3: "success" });
});

void test("closing the top before it passes leaves the rest behind the new top", async () => {
  const hub = threeLayers();
  await hub.states();
  hub.close(3);
  assert.deepEqual(await hub.states(), { 1: "pending", 2: "pending" });
  assert.match(hub.description(1), /#2/);
  assert.match(hub.description(2), /Add the perf label/);
});

void test("closing the top after it passed takes back what it covered; reopening gives it again", async () => {
  const hub = threeLayers();
  hub.verdict("c", "success");
  await hub.states();
  hub.close(3);
  assert.deepEqual(await hub.states(), { 1: "pending", 2: "pending" });
  hub.open(3, "c");
  assert.deepEqual(await hub.states(), { 1: "success", 2: "success", 3: "success" });
});

void test("a layer that passed by itself keeps its pass when the top closes", async () => {
  const hub = threeLayers();
  hub.verdict("b", "success");
  hub.verdict("c", "success");
  await hub.states();
  hub.close(3);
  assert.deepEqual(await hub.states(), { 1: "success", 2: "success" });
});

void test("the top leaving the stack while open takes back what it covered", async () => {
  const hub = threeLayers();
  hub.verdict("c", "success");
  await hub.states();
  hub.stackIs(1, 2);
  assert.deepEqual(await hub.states(), { 1: "pending", 2: "pending", 3: "success" });
});

void test("a measured pull request that joins a stack covers the layers in it", async () => {
  const hub = threeLayers();
  hub.stackIs(1, 2);
  hub.verdict("c", "success");
  assert.deepEqual(await hub.states(), { 1: "pending", 2: "pending", 3: "success" });
  hub.stackIs(1, 2, 3);
  assert.deepEqual(await hub.states(), { 1: "success", 2: "success", 3: "success" });
});

void test("a new layer on a measured one waits; those measured keep their pass", async () => {
  const hub = threeLayers();
  hub.stackIs(1, 2);
  hub.verdict("b", "success");
  hub.stackIs(1, 2, 3);
  assert.deepEqual(await hub.states(), { 1: "success", 2: "success", 3: "pending" });
});

void test("a layer pushed since is not covered, nor when it is put back after the top closed", async () => {
  const hub = threeLayers();
  hub.verdict("c", "success");
  await hub.states();
  hub.push(1, "a2");
  assert.deepEqual(await hub.states(), { 1: "pending", 2: "success", 3: "success" });
  hub.close(3);
  await hub.states();
  hub.push(1, "a");
  assert.deepEqual(await hub.states(), { 1: "pending", 2: "pending" });
});

void test("a layer above that passed covers one that failed alone: they merge together", async () => {
  const hub = threeLayers();
  hub.verdict("b", "failure");
  assert.deepEqual(await hub.states(), { 1: "pending", 2: "failure", 3: "pending" });
  hub.verdict("c", "success");
  assert.deepEqual(await hub.states(), { 1: "success", 2: "success", 3: "success" });
});

void test("two pull requests of one commit share its pass", async () => {
  const hub = threeLayers();
  hub.verdict("c", "success");
  hub.open(4, "a");
  hub.open(5, "c");
  const states = await hub.states();
  assert.deepEqual([states[4], states[5]], ["success", "success"]);
});

void test("a change that measures nothing passes, judged against main whatever its base is", async () => {
  const hub = github(["docs"]);
  hub.changes("docs", "docs/guide.md");
  assert.deepEqual(await hub.states(), { 1: "success" });
  // The same commit once what it would add to main holds measured code.
  hub.changes("docs", "docs/guide.md", "web/src/App.tsx");
  assert.deepEqual(await hub.states(), { 1: "pending" });
});

void test("a file moved out of a measured place counts, and so does a list cut short", async () => {
  const hub = github(["moved"]);
  hub.changes("moved", { filename: "docs/a.ts", previous_filename: "src/a.ts" });
  assert.deepEqual(await hub.states(), { 1: "pending" });
  hub.changes("moved", ...Array.from({ length: 300 }, (_, i) => `docs/${i}.md`));
  assert.deepEqual(await hub.states(), { 1: "pending" });
});

void test("a release's version bump measures nothing; any other package.json change does", async () => {
  const bump =
    '@@ -1,5 +1,5 @@\n {\n   "name": "purr",\n-  "version": "0.9.0",\n+  "version": "0.10.0",';
  const hub = github(["release"]);
  const release = ["CHANGELOG.md", ".release-please-manifest.json", "desktop/Cargo.toml"];
  hub.changes("release", ...release, { filename: "package.json", patch: bump });
  assert.deepEqual(await hub.states(), { 1: "success" });
  for (const patch of [`${bump}\n-  "packageManager": "bun@1.4.5",`, undefined]) {
    hub.changes("release", { filename: "package.json", patch });
    assert.deepEqual(await hub.states(), { 1: "pending" });
  }
});

void test("an update that changes nothing writes nothing", async () => {
  const hub = threeLayers();
  await hub.states();
  assert.equal(hub.traffic().posts.length, 3);
  await hub.states();
  assert.deepEqual(hub.traffic().posts, []);
});

void test("a verdict before many runs that decided nothing still counts", async () => {
  const hub = github(["a"]);
  hub.verdict("a", "failure");
  for (let i = 0; i < 100; i++) hub.verdict("a", "skipped");
  assert.deepEqual(await hub.states(), { 1: "failure" });
});

void test("a status links to the run that decided it, or the pull request it waits for", async () => {
  const hub = threeLayers();
  await hub.states();
  const top = "https://github.com/purr-labs/purr/pull/3";
  assert.deepEqual(["a", "b", "c"].map(hub.linkOf), [top, top, null]);
  hub.verdict("b", "failure");
  await hub.states();
  assert.deepEqual(["a", "b", "c"].map(hub.linkOf), [top, "run-of-b", null]);
  hub.verdict("c", "success");
  await hub.states();
  assert.deepEqual(["a", "b", "c"].map(hub.linkOf), ["run-of-c", "run-of-c", "run-of-c"]);
  hub.dropLinks();
  await hub.states();
  assert.deepEqual(["a", "b", "c"].map(hub.linkOf), ["run-of-c", "run-of-c", "run-of-c"]);
  hub.traffic();
  await hub.states();
  assert.deepEqual(hub.traffic().posts, []);
});

void test("a newer run with the same outcome moves the link", async () => {
  const hub = github(["a"]);
  hub.verdict("a", "success");
  await hub.states();
  assert.equal(hub.linkOf("a"), "run-of-a");
  hub.verdict("a", "success");
  await hub.states();
  assert.equal(hub.linkOf("a"), "run-of-a-2");
});

void test("a layer that need not be measured links to no top it would wait for", async () => {
  const hub = threeLayers();
  hub.changes("a", "docs/guide.md");
  assert.equal((await hub.states())[1], "success");
  assert.equal(hub.linkOf("a"), null);
});

void test("a layer waits for the top still open, not one just closed", async () => {
  const hub = threeLayers();
  hub.conceal(3);
  await hub.states();
  assert.match(hub.descriptionOf("a")!, /#2/);
  assert.match(hub.descriptionOf("b")!, /Add the perf label/);
});

void test("the newest of many attempts of one run counts", async () => {
  for (const oldestFirst of [false, true])
    for (const [last, state] of [
      ["failure", "failure"],
      ["success", "success"],
    ] as const) {
      const hub = github(["a"]);
      if (oldestFirst) hub.listAttemptsOldestFirst();
      hub.verdict("a", "failure");
      for (let i = 0; i < 49; i++) hub.rerun("a", last === "failure" ? "success" : "failure");
      hub.rerun("a", last);
      assert.deepEqual(await hub.states(), { 1: state });
    }
});

void test("a top pushed to or closed while the update reads covers nothing", async () => {
  for (const happens of ["push", "close"] as const) {
    const hub = threeLayers();
    hub.verdict("c", "success");
    hub.afterListing(() => (happens === "push" ? hub.push(3, "c2") : hub.conceal(3)));
    await hub.states();
    assert.deepEqual(["a", "b", "c"].map(hub.stateOf), ["pending", "pending", undefined]);
  }
});

void test("a layer that changes measured code is measured, even if it only undoes the one below", async () => {
  const hub = threeLayers();
  hub.changes("b", "docs/guide.md");
  hub.ownChanges(2, "web/src/App.tsx");
  assert.equal((await hub.states())[2], "pending");
  hub.ownChanges(2, "docs/guide.md");
  assert.equal((await hub.states())[2], "success");
});

void test("a pull request that stays unreadable is not written to again and again", async () => {
  const hub = github(["a"]);
  hub.breakCalls("pullRequest(number: 1)");
  await hub.failingUpdate(/reading #1/);
  assert.deepEqual(hub.traffic().posts, ["pending"]);
  // With a link too, which the other way of reading it spells differently.
  hub.open(2, "b");
  hub.stackIs(1, 2);
  await hub.failingUpdate(/reading #1/);
  assert.match(hub.linkOf("a")!, /pull\/2$/);
  hub.traffic();
  await hub.failingUpdate(/reading #1/);
  assert.deepEqual(hub.traffic().posts, []);
});

void test("what fails for one pull request does not hold up another's update", async () => {
  for (const call of [`compare/main...${sha("docs")}`, "pullRequest(number: 4)"]) {
    const hub = threeLayers();
    hub.open(4, "docs");
    hub.changes("docs", "docs/guide.md");
    hub.verdict("c", "success");
    assert.deepEqual(await hub.states(), {
      1: "success",
      2: "success",
      3: "success",
      4: "success",
    });
    hub.close(3);
    hub.breakCalls(call);
    await hub.failingUpdate(/#4.*HTTP 502/);
    // The closed top's passes are taken back; what cannot be told is no pass.
    assert.deepEqual(["a", "b", "docs"].map(hub.stateOf), ["pending", "pending", "pending"]);
    assert.match(hub.description(4), /Could not be read/);
    hub.breakCalls(null);
    assert.deepEqual(await hub.states(), { 1: "pending", 2: "pending", 4: "success" });
  }
});

void test("a layer that cannot be compared with the top is not covered; the others are", async () => {
  const hub = threeLayers();
  hub.verdict("c", "success");
  hub.breakCalls(`compare/${sha("a")}`);
  await hub.failingUpdate(/comparing #1 with #3/);
  assert.deepEqual(["a", "b", "c"].map(hub.stateOf), ["pending", "success", "success"]);
});

void test("a status that cannot be written does not keep the others from it", async () => {
  const hub = threeLayers();
  hub.breakCalls(`statuses/${sha("a")}`);
  await hub.failingUpdate(/writing the status/);
  assert.deepEqual(["a", "b", "c"].map(hub.stateOf), [undefined, "pending", "pending"]);
});

void test("passes are taken back before new ones are given", async () => {
  const hub = threeLayers();
  hub.open(4, "d");
  hub.verdict("c", "success");
  await hub.states();
  hub.traffic();
  hub.close(3);
  hub.verdict("d", "success");
  hub.open(5, "e");
  hub.reverseListing();
  await hub.states();
  // #5's first status and #4's pass wait for the two taken back.
  assert.deepEqual(hub.traffic().commits.slice(0, 2).toSorted(), ["a", "b"]);
});

void test("an update of many pull requests takes few of the 1,000 calls an hour", async () => {
  const names = Array.from({ length: 6 }, (_, i) => `s${i}`);
  const hub = github(names, { s5: names.slice(0, 5) });
  for (let i = 7; i <= 40; i++) hub.open(i, `p${i}`);
  hub.verdict("s5", "success");
  await hub.states();
  hub.traffic();
  await hub.states();
  // The list, two queries, and one comparison for each layer below the measured top.
  assert.equal(hub.traffic().requests, 8);
});

void test("only the newest commit of a labelled pull request with none above it is measured", () => {
  const pull = (number: number, position: number | null, labels: string[] = []) =>
    parsePull({
      number,
      head: { sha: sha(String(number)) },
      labels: labels.map((name) => ({ name })),
      stack: position === null ? null : { number: 9, position },
    });
  const open = [pull(1, 1, [LABEL]), pull(2, 2, [LABEL]), pull(3, null, [LABEL]), pull(4, null)];
  const why = (number: number) => whyNotMeasured(number, sha(String(number)), open);
  assert.match(why(1)!, /#2 is on top/);
  assert.equal(why(2), null);
  assert.equal(why(3), null);
  assert.match(why(4)!, /no `perf` label/);
  assert.match(why(5)!, /closed/);
  assert.match(whyNotMeasured(3, sha("old"), open)!, /newer commit/);
});

void test("everything can move a measurement but what is known not to", () => {
  for (const path of [
    "web/src/a.ts",
    "packages/x/y.ts",
    "perf/a.mjs",
    ".smoke/cdp.mjs",
    "bun.lock",
    "panda.config.ts",
    "a-new-directory/a.ts",
    "test/highlightPool.perf.ts",
    "test/helpers/prServer.ts",
    ".github/workflows/perf.yml",
  ])
    assert.ok(isMeasured(path), path);
  for (const path of [
    "docs/web/a.md",
    "web/README.md",
    "web/src/a.test.tsx",
    "test/a.test.ts",
    "desktop/Cargo.toml",
    ".github/workflows/ci.yml",
  ])
    assert.ok(!isMeasured(path), path);
});

void test("the workflow's verdict job has the name the gate looks for", () => {
  const workflow = readFileSync(join(import.meta.dirname, "..", PERF_WORKFLOW), "utf8");
  assert.ok(workflow.includes(`\n  verdict:\n    name: ${VERDICT_JOB}\n`));
});

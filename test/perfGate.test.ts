import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";

import {
  LABEL,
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

/** A changed file of the diff against main. */
type File = string | { filename: string; patch?: string; previous_filename?: string };

/**
 * GitHub as the gate reads it. A test changes it (pushes, membership, verdicts) and runs the
 * gate's update, as any event would. `history` is each commit's own ancestors.
 */
const github = (stack: string[], history: Record<string, string[]> = {}) => {
  const pulls = new Map<number, FakePull>();
  let members: number[] = [];
  const checks = new Map<string, { conclusion: string; completed_at: string; slug?: string }[]>();
  const files = new Map<string, File[]>();
  const statuses = new Map<string, { context: string; state: string; description: string }>();
  let clock = 0;
  let posts = 0;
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
  const answer = (route: string): unknown => {
    if (route.startsWith("pulls?")) return [...pulls.values()].map(rest);
    const [, kind, full] = /^commits\/([0-9a-f]{40})\/(status|check-runs)/.exec(route) ?? [];
    if (kind !== undefined && full === "status") {
      const found = statuses.get(nameOf(kind));
      return { statuses: found ? [found] : [] };
    }
    if (kind !== undefined) {
      assert.match(route, /check_name=perf%20verdict&filter=all/);
      const runs = checks.get(nameOf(kind)) ?? [];
      return {
        check_runs: runs.map(({ slug = "github-actions", ...run }) => ({ ...run, app: { slug } })),
      };
    }
    const compare = /^compare\/(.+)\.\.\.([0-9a-f]{40})$/.exec(route);
    if (compare) {
      const head = nameOf(compare[2]!);
      if (compare[1] === "main") {
        const changed = files.get(head) ?? ["web/src/App.tsx"];
        return { files: changed.map((f) => (typeof f === "string" ? { filename: f } : f)) };
      }
      return {
        status: (history[head] ?? []).includes(nameOf(compare[1]!)) ? "ahead" : "diverged",
      };
    }
    throw new Error(`unexpected route ${route}`);
  };
  const gh: Gh = async (args) => {
    if (args.includes("POST")) {
      posts++;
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
        },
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
    verdict: (head: string, conclusion: string, slug?: string) =>
      checks.set(head, [
        ...(checks.get(head) ?? []),
        { conclusion, completed_at: `2026-12-31T00:00:${String(clock++).padStart(2, "0")}Z`, slug },
      ]),
    /** The verdicts listed oldest last, as GitHub may. */
    reverseVerdicts: (head: string) => checks.set(head, checks.get(head)!.toReversed()),
    posts: () => posts,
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

void test("a verdict from anything but GitHub Actions is ignored", async () => {
  const hub = github(["a"]);
  hub.verdict("a", "success", "another-app");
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
  const before = hub.posts();
  await hub.states();
  assert.equal(hub.posts(), before);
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
    "test/helpers/reviewWritePerfFixture.ts",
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
  const workflow = readFileSync(
    join(import.meta.dirname, "..", ".github", "workflows", "perf.yml"),
    "utf8",
  );
  assert.ok(workflow.includes(`\n  verdict:\n    name: ${VERDICT_JOB}\n`));
});

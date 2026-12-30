import assert from "node:assert/strict";
import { test } from "node:test";

import {
  LABEL,
  VERDICT_JOB,
  WORKFLOW_PATH,
  isMeasured,
  onMeasured,
  onPullRequest,
  parsePull,
  whyNotMeasured,
} from "../scripts/perfGate.ts";
import type { Gh } from "../scripts/releaseGitHub.ts";

const REPO = "purr-labs/purr";
const RUN = 77;
const shaOf = (n: number): string => n.toString(16).padStart(40, "0");

interface FakePull {
  number: number;
  position?: number;
  labels?: string[];
  files?: string[];
}

/** GitHub with these open pull requests; those with a position form one stack, in order. */
const github = (
  pulls: FakePull[],
  { verdict = "success", path = WORKFLOW_PATH }: { verdict?: string | null; path?: string } = {},
) => {
  const open = new Map(pulls.map((p) => [p.number, p]));
  const heads = new Map(pulls.map((p) => [p.number, shaOf(p.number)]));
  const statuses = new Map<string, { context: string; state: string; description: string }>();
  let measuredSha = "";
  const rest = (p: FakePull) => ({
    number: p.number,
    head: { sha: heads.get(p.number) },
    base: {
      ref: p.position === undefined || p.position === 1 ? "main" : `layer-${p.position - 1}`,
    },
    labels: (p.labels ?? []).map((name) => ({ name })),
    ...(p.position === undefined
      ? {}
      : { stack: { number: 9, position: p.position, size: 3, base: { ref: "main" } } }),
  });
  const answer = (route: string): unknown => {
    if (route.startsWith("pulls?")) return [...open.values()].map(rest);
    if (route === `actions/runs/${RUN}`)
      return { head_sha: measuredSha, path, html_url: "https://run" };
    if (route.startsWith(`actions/runs/${RUN}/jobs`)) {
      return { jobs: verdict === null ? [] : [{ name: VERDICT_JOB, conclusion: verdict }] };
    }
    const status = /^commits\/([0-9a-f]{40})\/status/.exec(route);
    if (status) {
      const found = statuses.get(status[1]!);
      return { statuses: found ? [found] : [] };
    }
    const compare = /^compare\/(.+)\.\.\.([0-9a-f]{40})$/.exec(route);
    if (compare) {
      const number = [...heads].find(([, sha]) => sha === compare[2])?.[0];
      const pull = pulls.find((p) => p.number === number);
      // A layer is part of a head above it only while its head is one the stack was built on.
      const known = /^0+[0-9a-f]+$/.test(compare[1]!) && [...heads.values()].includes(compare[1]!);
      return {
        status: known && !moved.has(compare[1]!) ? "ahead" : "diverged",
        files: (pull?.files ?? ["web/src/App.tsx"]).map((filename) => ({ filename })),
      };
    }
    throw new Error(`unexpected route ${route}`);
  };
  const moved = new Set<string>();
  const gh: Gh = async (args) => {
    if (args.includes("POST")) {
      const field = (name: string) =>
        args.find((a) => a.startsWith(`${name}=`))!.slice(name.length + 1);
      statuses.set(
        args
          .find((a) => a.includes("/statuses/"))!
          .split("/")
          .at(-1)!,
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
    event: (number: number, action = "synchronize", merged = false) => {
      const payload = { ...rest(pulls.find((p) => p.number === number)!), merged };
      if (action === "closed") open.delete(number);
      return onPullRequest(gh, REPO, action, payload);
    },
    /** A new commit on `number`, not contained in the heads above it. */
    push: (number: number, sha: string) => {
      heads.set(number, sha);
      moved.add(sha);
    },
    measured: (number: number) => {
      measuredSha = heads.get(number)!;
      return onMeasured(gh, REPO, RUN);
    },
    perf: (number: number) => statuses.get(heads.get(number)!),
    state: (number: number) => statuses.get(heads.get(number)!)?.state,
  };
};

const STACK: FakePull[] = [
  { number: 1, position: 1 },
  { number: 2, position: 2 },
  { number: 3, position: 3, labels: [LABEL] },
];

void test("a pull request waits, blocked, until it is measured, with or without the label", async () => {
  const hub = github([{ number: 1 }, { number: 2, labels: [LABEL] }]);
  await hub.event(1);
  await hub.event(2);
  assert.deepEqual([hub.state(1), hub.state(2)], ["pending", "pending"]);
  assert.match(hub.perf(1)!.description, /Add the perf label/);
});

void test("a change no scenario measures passes at once", async () => {
  const hub = github([{ number: 1, files: ["docs/guide.md", "package.json"] }]);
  await hub.event(1);
  assert.equal(hub.state(1), "success");
});

void test("a lower layer is pending, not green, and names the top it waits for", async () => {
  const hub = github(STACK);
  await hub.event(3);
  assert.deepEqual([hub.state(1), hub.state(2), hub.state(3)], ["pending", "pending", "pending"]);
  assert.match(hub.perf(1)!.description, /top of the stack, #3/);
});

void test("the top's pass covers the layers it contains", async () => {
  const hub = github(STACK);
  await hub.event(3);
  await hub.measured(3);
  assert.deepEqual([hub.state(1), hub.state(2), hub.state(3)], ["success", "success", "success"]);
});

void test("the top's pass does not cover a layer pushed since", async () => {
  const hub = github(STACK);
  hub.push(1, shaOf(0xabc));
  await hub.event(1);
  await hub.measured(3);
  assert.deepEqual([hub.state(1), hub.state(2)], ["pending", "success"]);
});

void test("a failed top fails itself and leaves the layers below blocked", async () => {
  const hub = github(STACK, { verdict: "failure" });
  await hub.event(3);
  await hub.measured(3);
  assert.deepEqual([hub.state(1), hub.state(2), hub.state(3)], ["pending", "pending", "failure"]);
});

void test("a run that measured nothing, or was cancelled, turns nothing green", async () => {
  for (const verdict of ["skipped", "cancelled", null]) {
    const hub = github(STACK, { verdict });
    await hub.event(3);
    await hub.measured(3);
    assert.equal(hub.state(3), "pending", String(verdict));
  }
});

void test("a run of another workflow is refused", async () => {
  const hub = github(STACK, { path: ".github/workflows/other.yml" });
  await assert.rejects(hub.measured(3), /is not a run of/);
});

void test("closing the top before it passes leaves the rest blocked, behind the new top", async () => {
  const hub = github(STACK);
  await hub.event(3);
  await hub.event(3, "closed");
  assert.deepEqual([hub.state(1), hub.state(2)], ["pending", "pending"]);
  assert.match(hub.perf(1)!.description, /#2/);
  assert.match(hub.perf(2)!.description, /Add the perf label/);
});

void test("closing the top after it passed takes back what it covered", async () => {
  const hub = github(STACK);
  await hub.measured(3);
  await hub.event(3, "closed");
  assert.deepEqual([hub.state(1), hub.state(2)], ["pending", "pending"]);
});

void test("merging the top keeps what it covered", async () => {
  const hub = github(STACK);
  await hub.measured(3);
  await hub.event(3, "closed", true);
  assert.deepEqual([hub.state(1), hub.state(2)], ["success", "success"]);
});

void test("taking the label off neither passes nor clears a result", async () => {
  const before = github([{ number: 1 }]);
  await before.event(1, "unlabeled");
  assert.equal(before.state(1), "pending");
  const after = github([{ number: 1 }]);
  await after.measured(1);
  await after.event(1, "unlabeled");
  assert.equal(after.state(1), "success");
});

void test("only a labelled pull request with none above it is measured", () => {
  const pull = (number: number, position: number | null, labels: string[] = []) =>
    parsePull({
      number,
      head: { sha: shaOf(number) },
      base: { ref: "main" },
      labels: labels.map((name) => ({ name })),
      stack: position === null ? null : { number: 9, position, size: 2, base: { ref: "main" } },
    });
  const open = [pull(1, 1, [LABEL]), pull(2, 2, [LABEL]), pull(3, null, [LABEL]), pull(4, null)];
  assert.match(whyNotMeasured(open[0]!, open)!, /#2 is on top/);
  assert.equal(whyNotMeasured(open[1]!, open), null);
  assert.equal(whyNotMeasured(open[2]!, open), null);
  assert.match(whyNotMeasured(open[3]!, open)!, /no `perf` label/);
});

void test("the paths that can move a measurement", () => {
  for (const path of [
    "web/src/a.ts",
    "packages/x/y.ts",
    "src/a.ts",
    "perf/a.mjs",
    ".smoke/cdp.mjs",
    "bun.lock",
  ])
    assert.ok(isMeasured(path), path);
  for (const path of [
    "website/a.ts",
    "docs/web/a.md",
    "package.json",
    "CHANGELOG.md",
    "desktop/Cargo.toml",
  ])
    assert.ok(!isMeasured(path), path);
});

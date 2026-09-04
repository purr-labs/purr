import { test } from "node:test";
import type { TestContext } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFileSync } from "node:child_process";

import { setFileReviewed, toggleFile } from "../src/review.ts";
import type { Session } from "../src/review.ts";

const withEnv = (t: TestContext, values: Record<string, string | undefined>): void => {
  const previous = Object.fromEntries(Object.keys(values).map((key) => [key, process.env[key]]));
  Object.assign(process.env, values);
  for (const [key, value] of Object.entries(values)) {
    if (value === undefined) delete process.env[key];
  }
  t.after(() => {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });
};

const shell = (cwd: string, command: string): string =>
  execFileSync("/bin/sh", ["-c", command], { cwd, encoding: "utf8" });

/**
 * `stable.ts` is written once and never touched again; `churn.ts` is
 * rewritten by every commit. That gives every test below both a file whose
 * commit-scope blob equals its head blob, and one where it doesn't.
 */
const buildFixture = () => {
  const root = mkdtempSync(join(tmpdir(), "purr-review-"));
  const commit = (message: string) =>
    shell(root, `git add -A && git -c user.email=t@t -c user.name=t commit -qm '${message}'`);

  shell(root, "git init -q -b main");
  writeFileSync(join(root, "stable.ts"), "export const stable = 1;\n");
  writeFileSync(join(root, "churn.ts"), "export const churn = 1;\n");
  commit("base");
  const base = shell(root, "git rev-parse HEAD").trim();

  writeFileSync(join(root, "stable.ts"), "export const stable = 2;\n");
  writeFileSync(join(root, "churn.ts"), "export const churn = 2;\n");
  commit("first");
  const first = shell(root, "git rev-parse HEAD").trim();

  writeFileSync(join(root, "churn.ts"), "export const churn = 3;\n");
  commit("second");
  const head = shell(root, "git rev-parse HEAD").trim();

  return { root, base, first, head };
};

const fakeSession = (root: string, base: string, head: string): Session => ({
  repo: "o/r",
  // Only `.id` is read (for the GitHub Viewed push); the rest of the real
  // shape is irrelevant to setFileReviewed/toggleFile.
  // oxlint-disable-next-line no-unsafe-type-assertion -- test double
  pr: { id: "PR_kwDO_fake", number: 1 } as Session["pr"],
  head,
  base,
  state: { approved: {}, drafts: [], reviewBody: "", collapsed: [] },
  dir: root,
});

/** Isolates every test's `persist()` call from the real state dir. */
const isolateState = (t: TestContext): void => {
  withEnv(t, { PURR_STATE_DIR: mkdtempSync(join(tmpdir(), "purr-review-state-")) });
};

void test("marking a file reviewed at head flips headChanged true", (t) => {
  isolateState(t);
  const { root, base, head } = buildFixture();
  const session = fakeSession(root, base, head);
  const result = setFileReviewed(session, { path: "stable.ts", reviewed: true });
  assert.equal(result.headChanged, true);
});

void test("re-marking an already head-reviewed file reports no head change", (t) => {
  isolateState(t);
  const { root, base, head } = buildFixture();
  const session = fakeSession(root, base, head);
  setFileReviewed(session, { path: "stable.ts", reviewed: true });
  const again = setFileReviewed(session, { path: "stable.ts", reviewed: true });
  assert.equal(again.headChanged, false);
});

void test("marking reviewed at a commit a later commit rewrites leaves head-status untouched", (t) => {
  isolateState(t);
  const { root, base, first, head } = buildFixture();
  const session = fakeSession(root, base, head);
  // churn.ts's blob at `first` differs from its blob at `head` — "second" rewrites it.
  const result = setFileReviewed(session, { path: "churn.ts", commit: first, reviewed: true });
  assert.equal(result.headChanged, false, "the head blob is still unreviewed");
});

void test("marking reviewed at a commit whose file is untouched afterward flips head status", (t) => {
  isolateState(t);
  const { root, base, first, head } = buildFixture();
  const session = fakeSession(root, base, head);
  // stable.ts isn't touched by "second", so its blob at `first` equals its blob at head.
  const result = setFileReviewed(session, { path: "stable.ts", commit: first, reviewed: true });
  assert.equal(result.headChanged, true);
});

void test("unmarking a head-reviewed file flips headChanged back to true", (t) => {
  isolateState(t);
  const { root, base, head } = buildFixture();
  const session = fakeSession(root, base, head);
  setFileReviewed(session, { path: "stable.ts", reviewed: true });
  const result = setFileReviewed(session, { path: "stable.ts", reviewed: false });
  assert.equal(result.headChanged, true);
});

void test("unmarking a file whose commit-scope blob was never the head blob reports no head change", (t) => {
  isolateState(t);
  const { root, base, first, head } = buildFixture();
  const session = fakeSession(root, base, head);
  setFileReviewed(session, { path: "churn.ts", commit: first, reviewed: true }); // headChanged: false
  const result = setFileReviewed(session, { path: "churn.ts", commit: first, reviewed: false });
  assert.equal(result.headChanged, false);
});

void test("a bulk-style loop over several paths reports headChanged independently per path", (t) => {
  isolateState(t);
  const { root, base, first, head } = buildFixture();
  const session = fakeSession(root, base, head);
  const results = [
    setFileReviewed(session, { path: "stable.ts", commit: first, reviewed: true }),
    setFileReviewed(session, { path: "churn.ts", commit: first, reviewed: true }),
  ];
  assert.deepEqual(
    results.map((r) => [r.path, r.headChanged]),
    [
      ["stable.ts", true],
      ["churn.ts", false],
    ],
  );
});

void test("toggleFile mirrors setFileReviewed's headChanged semantics", (t) => {
  isolateState(t);
  const { root, base, head } = buildFixture();
  const session = fakeSession(root, base, head);
  const first = toggleFile(session, { path: "stable.ts" });
  assert.equal(first.reviewed, true);
  assert.equal(first.headChanged, true);
  const second = toggleFile(session, { path: "stable.ts" });
  assert.equal(second.reviewed, false);
  assert.equal(second.headChanged, true);
});

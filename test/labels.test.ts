// Purr-local named labels: state CRUD, request validation, and blob+line
// resolution (head vs an older known commit vs genuinely stale).

import { test } from "node:test";
import type { TestContext } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFileSync } from "node:child_process";

import { addLabel, removeLabel, updateLabel } from "../src/state.ts";
import type { ReviewState } from "../src/state.ts";
import { asLabelCreateBody, asLabelPatchBody } from "../src/server.ts";
import { commitViews, resolveLabels } from "../src/review.ts";
import type { Session } from "../src/review.ts";

/* --------------------------------------------------------------- state CRUD */

const freshState = (): ReviewState => ({ approved: {}, collapsed: [], labels: [] });

void test("addLabel appends a label with a generated id", () => {
  const state = freshState();
  const label = addLabel(state, { blobSha: "abc", line: 3, side: "RIGHT", name: "TODO" });
  assert.equal(state.labels.length, 1);
  assert.equal(state.labels[0], label);
  assert.ok(label.id.length > 0);
  assert.equal(label.blobSha, "abc");
  assert.equal(label.line, 3);
  assert.equal(label.side, "RIGHT");
  assert.equal(label.name, "TODO");
  assert.equal("note" in label, false);
});

void test("addLabel keeps a note only when one is given", () => {
  const state = freshState();
  const label = addLabel(state, {
    blobSha: "abc",
    line: 1,
    side: "LEFT",
    name: "x",
    note: "revisit",
  });
  assert.equal(label.note, "revisit");
});

void test("updateLabel renames and/or replaces the note of an existing label", () => {
  const state = freshState();
  const label = addLabel(state, { blobSha: "abc", line: 1, side: "RIGHT", name: "old" });
  const renamed = updateLabel(state, label.id, { name: "new" });
  assert.equal(renamed?.name, "new");
  const noted = updateLabel(state, label.id, { note: "why" });
  assert.equal(noted?.note, "why");
  // An empty note clears it rather than storing an empty string.
  const cleared = updateLabel(state, label.id, { note: "" });
  assert.equal("note" in (cleared ?? {}), false);
});

void test("updateLabel returns null for an unknown id", () => {
  const state = freshState();
  assert.equal(updateLabel(state, "nope", { name: "x" }), null);
});

void test("removeLabel drops a label by id and reports whether one existed", () => {
  const state = freshState();
  const label = addLabel(state, { blobSha: "abc", line: 1, side: "RIGHT", name: "x" });
  assert.equal(removeLabel(state, label.id), true);
  assert.equal(state.labels.length, 0);
  assert.equal(removeLabel(state, label.id), false);
});

/* ------------------------------------------------------------- validation */

// A well-formed 40-character hex sha, matching what git actually produces —
// `asLabelCreateBody` rejects anything shorter or non-hex (see below).
const SHA = "deadbeefdeadbeefdeadbeefdeadbeefdeadbeef";

void test("asLabelCreateBody accepts a well-formed label", () => {
  const parsed = asLabelCreateBody({
    blobSha: SHA,
    line: 5,
    side: "RIGHT",
    name: "  needs tests  ",
    note: "before merge",
  });
  // The name is trimmed.
  assert.deepEqual(parsed, {
    blobSha: SHA,
    line: 5,
    side: "RIGHT",
    name: "needs tests",
    note: "before merge",
  });
});

void test("asLabelCreateBody rejects an empty or overlong name", () => {
  const base = { blobSha: SHA, line: 1, side: "RIGHT" as const };
  assert.throws(() => asLabelCreateBody({ ...base, name: "" }), /must not be empty/);
  assert.throws(() => asLabelCreateBody({ ...base, name: "   " }), /must not be empty/);
  assert.throws(
    () => asLabelCreateBody({ ...base, name: "x".repeat(51) }),
    /50 characters or fewer/,
  );
  assert.doesNotThrow(() => asLabelCreateBody({ ...base, name: "x".repeat(50) }));
});

void test("asLabelCreateBody rejects a non-positive or fractional line", () => {
  const base = { blobSha: SHA, side: "RIGHT" as const, name: "x" };
  assert.throws(() => asLabelCreateBody({ ...base, line: 0 }), /positive integer/);
  assert.throws(() => asLabelCreateBody({ ...base, line: -1 }), /positive integer/);
  assert.throws(() => asLabelCreateBody({ ...base, line: 1.5 }), /positive integer/);
});

void test("asLabelCreateBody rejects a side that is not LEFT or RIGHT", () => {
  assert.throws(
    () => asLabelCreateBody({ blobSha: SHA, line: 1, side: "UP", name: "x" }),
    /LEFT or RIGHT/,
  );
  assert.throws(() => asLabelCreateBody({ blobSha: SHA, line: 1, name: "x" }), /LEFT or RIGHT/);
});

void test("asLabelCreateBody rejects a missing blobSha", () => {
  assert.throws(
    () => asLabelCreateBody({ line: 1, side: "RIGHT", name: "x" }),
    /blobSha must be a string/,
  );
});

void test("asLabelCreateBody rejects an empty or non-40-hex blobSha", () => {
  const base = { line: 1, side: "RIGHT" as const, name: "x" };
  assert.throws(() => asLabelCreateBody({ ...base, blobSha: "" }), /40-character hex sha/);
  assert.throws(() => asLabelCreateBody({ ...base, blobSha: "deadbeef" }), /40-character hex sha/);
  assert.throws(
    // Right length, but not hex.
    () => asLabelCreateBody({ ...base, blobSha: "g".repeat(40) }),
    /40-character hex sha/,
  );
  assert.throws(
    // Uppercase hex isn't what git prints — reject rather than silently lowercasing.
    () => asLabelCreateBody({ ...base, blobSha: SHA.toUpperCase() }),
    /40-character hex sha/,
  );
  assert.doesNotThrow(() => asLabelCreateBody({ ...base, blobSha: SHA }));
});

void test("asLabelPatchBody requires at least a name or a note", () => {
  assert.throws(() => asLabelPatchBody({}), /name or note must be provided/);
  assert.deepEqual(asLabelPatchBody({ name: "renamed" }), { name: "renamed" });
  assert.deepEqual(asLabelPatchBody({ note: "why" }), { note: "why" });
});

void test("asLabelPatchBody validates a provided name the same way create does", () => {
  assert.throws(() => asLabelPatchBody({ name: "" }), /must not be empty/);
  assert.throws(() => asLabelPatchBody({ name: "x".repeat(51) }), /50 characters or fewer/);
});

/* -------------------------------------------------------------- resolution */

const shell = (cwd: string, command: string): string =>
  execFileSync("/bin/sh", ["-c", command], { cwd, encoding: "utf8" });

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

const isolateState = (t: TestContext): void => {
  withEnv(t, { PURR_STATE_DIR: mkdtempSync(join(tmpdir(), "purr-labels-state-")) });
};

/**
 * `stable.ts` is written once and never touched again; `churn.ts` is
 * rewritten by the second commit — giving one file whose blob at an earlier
 * commit still equals its head blob, and one where a later commit moved it
 * on to a different blob.
 */
const buildFixture = (): { root: string; base: string; first: string; head: string } => {
  const root = mkdtempSync(join(tmpdir(), "purr-labels-"));
  const commit = (message: string): string => {
    shell(root, `git add -A && git -c user.email=t@t -c user.name=t commit -qm '${message}'`);
    return shell(root, "git rev-parse HEAD").trim();
  };
  shell(root, "git init -q -b main");
  writeFileSync(join(root, "stable.ts"), "export const stable = 1;\n");
  writeFileSync(join(root, "churn.ts"), "export const churn = 1;\n");
  const base = commit("base");
  writeFileSync(join(root, "churn.ts"), "export const churn = 2;\n");
  const first = commit("first");
  writeFileSync(join(root, "churn.ts"), "export const churn = 3;\n");
  const head = commit("second");
  return { root, base, first, head };
};

const fakeSession = (
  root: string,
  base: string,
  first: string,
  head: string,
  state: ReviewState,
): Session => ({
  repo: "o/r",
  // oxlint-disable-next-line no-unsafe-type-assertion -- test double
  pr: {
    id: "PR_kwDO_fake",
    number: 1,
    commits: [{ oid: first }, { oid: head }],
  } as Session["pr"],
  head,
  base,
  state,
  dir: root,
});

const blobAt = (root: string, rev: string, path: string): string =>
  shell(root, `git rev-parse ${rev}:${path}`).trim();

void test("resolveLabels resolves a label whose blob is still the head blob", (t) => {
  isolateState(t);
  const { root, base, first, head } = buildFixture();
  const state = freshState();
  // churn.ts is part of the base..head diff (it changed); a label on its
  // current (head) blob must resolve there rather than falling back to an
  // earlier commit that also touched the same path.
  const label = addLabel(state, {
    blobSha: blobAt(root, head, "churn.ts"),
    line: 1,
    side: "RIGHT",
    name: "keep",
  });
  const session = fakeSession(root, base, first, head, state);
  const [resolved] = resolveLabels(session, commitViews(session));
  assert.equal(resolved?.id, label.id);
  assert.deepEqual(resolved?.resolved, { scope: "head", path: "churn.ts" });
});

void test("resolveLabels falls back to the commit where a since-rewritten blob still lives", (t) => {
  isolateState(t);
  const { root, base, first, head } = buildFixture();
  const state = freshState();
  addLabel(state, {
    blobSha: blobAt(root, first, "churn.ts"),
    line: 1,
    side: "RIGHT",
    name: "old churn",
  });
  const session = fakeSession(root, base, first, head, state);
  const [resolved] = resolveLabels(session, commitViews(session));
  assert.deepEqual(resolved?.resolved, { scope: first, path: "churn.ts" });
});

void test("resolveLabels marks a label stale when its blob matches no known commit", (t) => {
  isolateState(t);
  const { root, base, first, head } = buildFixture();
  const state = freshState();
  addLabel(state, {
    blobSha: "0000000000000000000000000000000000000000",
    line: 1,
    side: "RIGHT",
    name: "gone",
  });
  const session = fakeSession(root, base, first, head, state);
  const [resolved] = resolveLabels(session, commitViews(session));
  assert.equal(resolved?.resolved, null);
});

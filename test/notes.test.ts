// Purr-local named notes: state CRUD, request validation, blob+line
// resolution (head vs an older known commit vs genuinely stale), and the
// legacy `labels` → `notes` on-disk migration.

import { sessionChangeOf } from "./helpers/sessionChange.ts";
import { test } from "node:test";
import type { TestContext } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, writeFileSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { tmpDir } from "./helpers/tmp.ts";
import { execFileSync } from "node:child_process";

import { addNote, load, removeNote, save, stateDir, updateNote } from "../src/state.ts";
import type { ReviewState } from "../src/state.ts";
import { asNoteCreateBody, asNotePatchBody } from "../src/changeNotes.ts";
import { commitViews, noteLocator } from "../src/review.ts";
import type { Session } from "../src/review.ts";
import { testLedger } from "./helpers/ledger.ts";
import { fakeAccount } from "./helpers/fakeGitHubEngine.ts";
import { createDisposerScope } from "../src/cache.ts";

/* --------------------------------------------------------------- state CRUD */

const freshState = (): ReviewState => ({
  collapsed: [],
  notes: [],
  marks: [],
  acks: [],
});

void test("addNote appends a note with a generated id", () => {
  const state = freshState();
  const note = addNote(state, { blobSha: "abc", line: 3, side: "RIGHT", name: "TODO" });
  assert.equal(state.notes.length, 1);
  assert.equal(state.notes[0], note);
  assert.ok(note.id.length > 0);
  assert.equal(note.blobSha, "abc");
  assert.equal(note.line, 3);
  assert.equal(note.side, "RIGHT");
  assert.equal(note.name, "TODO");
  assert.equal("note" in note, false);
});

void test("addNote keeps a note body only when one is given", () => {
  const state = freshState();
  const note = addNote(state, {
    blobSha: "abc",
    line: 1,
    side: "LEFT",
    name: "x",
    note: "revisit",
  });
  assert.equal(note.note, "revisit");
});

void test("updateNote renames and/or replaces the body of an existing note", () => {
  const state = freshState();
  const note = addNote(state, { blobSha: "abc", line: 1, side: "RIGHT", name: "old" });
  const renamed = updateNote(state, note.id, { name: "new" });
  assert.equal(renamed?.name, "new");
  const noted = updateNote(state, note.id, { note: "why" });
  assert.equal(noted?.note, "why");
  // An empty note clears it rather than storing an empty string.
  const cleared = updateNote(state, note.id, { note: "" });
  assert.equal("note" in (cleared ?? {}), false);
});

void test("updateNote returns null for an unknown id", () => {
  const state = freshState();
  assert.equal(updateNote(state, "nope", { name: "x" }), null);
});

void test("removeNote drops a note by id and reports whether one existed", () => {
  const state = freshState();
  const note = addNote(state, { blobSha: "abc", line: 1, side: "RIGHT", name: "x" });
  assert.equal(removeNote(state, note.id), true);
  assert.equal(state.notes.length, 0);
  assert.equal(removeNote(state, note.id), false);
});

/* ------------------------------------------------------------- validation */

// A well-formed 40-character hex sha, matching what git actually produces —
// `asNoteCreateBody` rejects anything shorter or non-hex (see below).
const SHA = "deadbeefdeadbeefdeadbeefdeadbeefdeadbeef";

void test("asNoteCreateBody accepts a well-formed note", () => {
  const parsed = asNoteCreateBody({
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

void test("asNoteCreateBody rejects an empty or overlong name", () => {
  const base = { blobSha: SHA, line: 1, side: "RIGHT" as const };
  assert.throws(() => asNoteCreateBody({ ...base, name: "" }), /must not be empty/);
  assert.throws(() => asNoteCreateBody({ ...base, name: "   " }), /must not be empty/);
  assert.throws(
    () => asNoteCreateBody({ ...base, name: "x".repeat(51) }),
    /50 characters or fewer/,
  );
  assert.doesNotThrow(() => asNoteCreateBody({ ...base, name: "x".repeat(50) }));
});

void test("asNoteCreateBody rejects a non-positive or fractional line", () => {
  const base = { blobSha: SHA, side: "RIGHT" as const, name: "x" };
  assert.throws(() => asNoteCreateBody({ ...base, line: 0 }), /positive integer/);
  assert.throws(() => asNoteCreateBody({ ...base, line: -1 }), /positive integer/);
  assert.throws(() => asNoteCreateBody({ ...base, line: 1.5 }), /positive integer/);
});

void test("asNoteCreateBody rejects a side that is not LEFT or RIGHT", () => {
  assert.throws(
    () => asNoteCreateBody({ blobSha: SHA, line: 1, side: "UP", name: "x" }),
    /LEFT or RIGHT/,
  );
  assert.throws(() => asNoteCreateBody({ blobSha: SHA, line: 1, name: "x" }), /LEFT or RIGHT/);
});

void test("asNoteCreateBody rejects a missing blobSha", () => {
  assert.throws(
    () => asNoteCreateBody({ line: 1, side: "RIGHT", name: "x" }),
    /blobSha must be a string/,
  );
});

void test("asNoteCreateBody rejects an empty or non-40-hex blobSha", () => {
  const base = { line: 1, side: "RIGHT" as const, name: "x" };
  assert.throws(() => asNoteCreateBody({ ...base, blobSha: "" }), /40-character hex sha/);
  assert.throws(() => asNoteCreateBody({ ...base, blobSha: "deadbeef" }), /40-character hex sha/);
  assert.throws(
    // Right length, but not hex.
    () => asNoteCreateBody({ ...base, blobSha: "g".repeat(40) }),
    /40-character hex sha/,
  );
  assert.throws(
    // Uppercase hex isn't what git prints — reject rather than silently lowercasing.
    () => asNoteCreateBody({ ...base, blobSha: SHA.toUpperCase() }),
    /40-character hex sha/,
  );
  assert.doesNotThrow(() => asNoteCreateBody({ ...base, blobSha: SHA }));
});

void test("asNotePatchBody requires at least a name or a note", () => {
  assert.throws(() => asNotePatchBody({}), /name or note must be provided/);
  assert.deepEqual(asNotePatchBody({ name: "renamed" }), { name: "renamed" });
  assert.deepEqual(asNotePatchBody({ note: "why" }), { note: "why" });
});

void test("asNotePatchBody validates a provided name the same way create does", () => {
  assert.throws(() => asNotePatchBody({ name: "" }), /must not be empty/);
  assert.throws(() => asNotePatchBody({ name: "x".repeat(51) }), /50 characters or fewer/);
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
  withEnv(t, { PURR_STATE_DIR: tmpDir(t, "purr-notes-state-") });
};

/**
 * `stable.ts` is written once and never touched again; `churn.ts` is
 * rewritten by the second commit — giving one file whose blob at an earlier
 * commit still equals its head blob, and one where a later commit moved it
 * on to a different blob.
 */
const buildFixture = (
  t: TestContext,
): { root: string; base: string; first: string; head: string } => {
  const root = tmpDir(t, "purr-notes-");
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
): Session => {
  const scope = createDisposerScope();
  const account = fakeAccount();
  return {
    snapshotId: "snapshot-test",
    repo: "o/r",
    // oxlint-disable-next-line no-unsafe-type-assertion -- test double
    ...sessionChangeOf({
      id: "PR_kwDO_fake",
      number: 1,
      commits: [{ oid: first }, { oid: head }],
    } as unknown as Parameters<typeof sessionChangeOf>[0]),
    head,
    base,
    state,
    ledger: testLedger(state, { repo: "o/r", number: 1 }),
    dir: root,
    owner: { scope, account },
    account,
  };
};

const blobAt = (root: string, rev: string, path: string): string =>
  shell(root, `git rev-parse ${rev}:${path}`).trim();

void test("noteLocator resolves a note whose blob is still the head blob", async (t) => {
  isolateState(t);
  const { root, base, first, head } = buildFixture(t);
  const state = freshState();
  // churn.ts is part of the base..head diff (it changed); a note on its
  // current (head) blob must resolve there rather than falling back to an
  // earlier commit that also touched the same path.
  const note = addNote(state, {
    blobSha: blobAt(root, head, "churn.ts"),
    line: 1,
    side: "RIGHT",
    name: "keep",
  });
  const session = fakeSession(root, base, first, head, state);
  const [resolved] = (await noteLocator(session, await commitViews(session, "shown")))(state.notes);
  assert.equal(resolved?.id, note.id);
  assert.deepEqual(resolved?.resolved, { scope: "head", path: "churn.ts" });
});

void test("noteLocator falls back to the commit where a since-rewritten blob still lives", async (t) => {
  isolateState(t);
  const { root, base, first, head } = buildFixture(t);
  const state = freshState();
  addNote(state, {
    blobSha: blobAt(root, first, "churn.ts"),
    line: 1,
    side: "RIGHT",
    name: "old churn",
  });
  const session = fakeSession(root, base, first, head, state);
  const [resolved] = (await noteLocator(session, await commitViews(session, "shown")))(state.notes);
  assert.deepEqual(resolved?.resolved, { scope: first, path: "churn.ts" });
});

void test("noteLocator marks a note stale when its blob matches no known commit", async (t) => {
  isolateState(t);
  const { root, base, first, head } = buildFixture(t);
  const state = freshState();
  addNote(state, {
    blobSha: "0000000000000000000000000000000000000000",
    line: 1,
    side: "RIGHT",
    name: "gone",
  });
  const session = fakeSession(root, base, first, head, state);
  const [resolved] = (await noteLocator(session, await commitViews(session, "shown")))(state.notes);
  assert.equal(resolved?.resolved, null);
});

/* ------------------------------------------------- legacy labels migration */

const statePath = (repo: string, pr: number): string =>
  join(stateDir(), `${repo.replace("/", "__")}__${pr}.json`);

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null;

const legacyNote = {
  id: "legacy-1",
  blobSha: "deadbeefdeadbeefdeadbeefdeadbeefdeadbeef",
  line: 3,
  side: "RIGHT",
  name: "from before the rename",
};

void test("load() migrates a legacy `labels` array onto `notes` and strips `labels` on save", (t) => {
  isolateState(t);
  mkdirSync(stateDir(), { recursive: true });
  const repo = "o/r";
  const pr = 7;
  writeFileSync(statePath(repo, pr), JSON.stringify({ collapsed: [], labels: [legacyNote] }));

  const state = load(repo, pr, "github.com");
  assert.deepEqual(state.notes, [legacyNote]);
  assert.equal("labels" in state, false);

  save(repo, pr, state, "github.com");
  const onDisk: unknown = JSON.parse(readFileSync(statePath(repo, pr), "utf8"));
  if (!isRecord(onDisk)) {
    throw new Error("expected the saved state file to parse to an object");
  }
  assert.deepEqual(onDisk.notes, [legacyNote]);
  assert.equal("labels" in onDisk, false);
});

void test("load() prefers `notes` over a legacy `labels` array when a file somehow carries both", (t) => {
  isolateState(t);
  mkdirSync(stateDir(), { recursive: true });
  const repo = "o/r";
  const pr = 8;
  const currentNote = {
    id: "current-1",
    blobSha: "cafebabecafebabecafebabecafebabecafebabe",
    line: 1,
    side: "LEFT",
    name: "the real one",
  };
  writeFileSync(
    statePath(repo, pr),
    JSON.stringify({
      collapsed: [],
      notes: [currentNote],
      labels: [legacyNote],
    }),
  );

  const state = load(repo, pr, "github.com");
  assert.deepEqual(state.notes, [currentNote]);
  assert.equal("labels" in state, false);
});

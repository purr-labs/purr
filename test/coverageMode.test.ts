import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmodSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { scopeCoverage } from "../src/coverage.ts";
import { sessionFor, initRepo, blobAt } from "./helpers/prServer.ts";
import { commitTree } from "./helpers/reviewScenario.ts";

void test("hidden-only marks count only while whitespace is hidden", async (t) => {
  const root = initRepo(t, "purr-covmode-");
  // -w shows `b` removed at old 2 and added at new 4 (the moved, re-indented
  // block pairs as context); the real diff keeps `b` unchanged.
  const base = commitTree(root, { "a.ts": "x\nb\n  c\n  d\n" }, "base");
  const head = commitTree(root, { "a.ts": "x\nc\nd\nb\n" }, "c1");
  const newBlob = blobAt(root, head, "a.ts");
  const oldBlob = blobAt(root, base, "a.ts");
  const state = {
    collapsed: [],
    notes: [],
    acks: [],
    marks: [
      {
        id: "h",
        oldBlob,
        newBlob,
        oldRange: null,
        newRange: [2, 4] as [number, number],
        markedAt: head,
        path: "a.ts",
        context: "head",
        identityAt: head,
        hiddenOnly: true as const,
      },
    ],
  };
  const session = sessionFor(root, [base, head], state);
  const hidden = (await scopeCoverage(session, "head", "hidden")).get("a.ts")!;
  const shown = (await scopeCoverage(session, "head", "shown")).get("a.ts")!;
  assert.equal(hidden.covered, 1);
  assert.equal(hidden.total, 2);
  assert.equal(hidden.reviewed, false);
  assert.equal(shown.covered, 0);
  assert.equal(shown.total, 4);
  assert.equal(shown.reviewed, false);
});

void test("whitespace-only file has nothing to review in hidden mode", async (t) => {
  const root = initRepo(t, "purr-covmode-ws-");
  const base = commitTree(root, { "ws.ts": "a\n  b\n" }, "base");
  const head = commitTree(root, { "ws.ts": "a\n    b\n" }, "c1");
  const emptyState = { collapsed: [], notes: [], marks: [], acks: [] };

  // With no records at all:
  const session = sessionFor(root, [base, head], emptyState);
  const hidden = (await scopeCoverage(session, "head", "hidden")).get("ws.ts")!;
  assert.deepEqual(hidden, {
    path: "ws.ts",
    covered: 0,
    total: 0,
    outstanding: 0,
    reviewed: false,
    nothingToReview: true,
  });

  const shown = (await scopeCoverage(session, "head", "shown")).get("ws.ts");
  assert.equal(shown, undefined); // shown mode empty-records shortcut
});

void test("whitespace-only file alongside other changes in shown mode has today's values", async (t) => {
  const root = initRepo(t, "purr-covmode-ws2-");
  const base = commitTree(root, { "ws.ts": "a\n  b\n", "other.ts": "x\n" }, "base");
  const head = commitTree(root, { "ws.ts": "a\n    b\n", "other.ts": "y\n" }, "c1");
  const otherOldBlob = blobAt(root, base, "other.ts");
  const otherNewBlob = blobAt(root, head, "other.ts");
  const state = {
    collapsed: [],
    notes: [],
    acks: [],
    marks: [
      {
        id: "m1",
        oldBlob: otherOldBlob,
        newBlob: otherNewBlob,
        oldRange: null,
        newRange: [1, 1] as [number, number],
        markedAt: head,
        path: "other.ts",
        context: "head",
        identityAt: head,
      },
    ],
  };
  const session = sessionFor(root, [base, head], state);
  const hidden = (await scopeCoverage(session, "head", "hidden")).get("ws.ts")!;
  assert.deepEqual(hidden, {
    path: "ws.ts",
    covered: 0,
    total: 0,
    outstanding: 0,
    reviewed: false,
    nothingToReview: true,
  });

  const shown = (await scopeCoverage(session, "head", "shown")).get("ws.ts")!;
  assert.equal(shown.covered, 0);
  assert.equal(shown.total, 2);
  assert.equal(shown.reviewed, false);
  assert.equal(shown.nothingToReview, undefined);
});

void test("rename with whitespace-only edits is lineless, not nothingToReview", async (t) => {
  const baseLines = Array.from({ length: 8 }, (_, i) => `line${i + 1}\n`).join("");
  const headLines = Array.from({ length: 8 }, (_, i) =>
    i === 1 ? "line2  \n" : `line${i + 1}\n`,
  ).join("");
  const root = initRepo(t, "purr-covmode-rename-");
  const base = commitTree(root, { "r.ts": baseLines }, "base");
  const head = commitTree(root, { "r.ts": null, "s.ts": headLines }, "c1");
  const oldBlob = blobAt(root, base, "r.ts");
  const newBlob = blobAt(root, head, "s.ts");

  // Un-acked:
  const sessionUnacked = sessionFor(root, [base, head], {
    collapsed: [],
    notes: [],
    marks: [],
    acks: [],
  });
  const unackedHidden = (await scopeCoverage(sessionUnacked, "head", "hidden")).get("s.ts")!;
  assert.equal(unackedHidden.lineless, true);
  assert.equal(unackedHidden.nothingToReview, undefined);
  assert.equal(unackedHidden.covered, 0);
  assert.equal(unackedHidden.total, 0);
  assert.equal(unackedHidden.reviewed, false);

  // Acked:
  const sessionAcked = sessionFor(root, [base, head], {
    collapsed: [],
    notes: [],
    marks: [],
    acks: [
      {
        id: "a1",
        change: {
          oldPath: "r.ts",
          newPath: "s.ts",
          oldBlob,
          newBlob,
          oldMode: "100644",
          newMode: "100644",
        },
        context: "head",
        markedAt: head,
      },
    ],
  });
  const ackedHidden = (await scopeCoverage(sessionAcked, "head", "hidden")).get("s.ts")!;
  assert.equal(ackedHidden.lineless, true);
  assert.equal(ackedHidden.nothingToReview, undefined);
  assert.equal(ackedHidden.covered, 0);
  assert.equal(ackedHidden.total, 0);
  assert.equal(ackedHidden.reviewed, true);
});

void test("mode change with whitespace-only edits is lineless, not nothingToReview", async (t) => {
  const root = initRepo(t, "purr-covmode-mode-");
  const base = commitTree(root, { "sh.sh": "echo foo\n" }, "base");
  // Change content (whitespace) and chmod
  writeFileSync(join(root, "sh.sh"), "echo  foo\n");
  chmodSync(join(root, "sh.sh"), 0o755);
  execFileSync("git", ["-C", root, "add", "sh.sh"]);
  execFileSync("git", ["-C", root, "commit", "-qm", "chmod and whitespace"]);
  const head = execFileSync("git", ["-C", root, "rev-parse", "HEAD"], { encoding: "utf8" }).trim();

  const oldBlob = blobAt(root, base, "sh.sh");
  const newBlob = blobAt(root, head, "sh.sh");

  // Un-acked:
  const sessionUnacked = sessionFor(root, [base, head], {
    collapsed: [],
    notes: [],
    marks: [],
    acks: [],
  });
  const unackedHidden = (await scopeCoverage(sessionUnacked, "head", "hidden")).get("sh.sh")!;
  assert.equal(unackedHidden.lineless, true);
  assert.equal(unackedHidden.nothingToReview, undefined);
  assert.equal(unackedHidden.covered, 0);
  assert.equal(unackedHidden.total, 0);
  assert.equal(unackedHidden.reviewed, false);

  // Acked:
  const sessionAcked = sessionFor(root, [base, head], {
    collapsed: [],
    notes: [],
    marks: [],
    acks: [
      {
        id: "a1",
        change: {
          oldPath: "sh.sh",
          newPath: "sh.sh",
          oldBlob,
          newBlob,
          oldMode: "100644",
          newMode: "100755",
        },
        context: "head",
        markedAt: head,
      },
    ],
  });
  const ackedHidden = (await scopeCoverage(sessionAcked, "head", "hidden")).get("sh.sh")!;
  assert.equal(ackedHidden.lineless, true);
  assert.equal(ackedHidden.nothingToReview, undefined);
  assert.equal(ackedHidden.covered, 0);
  assert.equal(ackedHidden.total, 0);
  assert.equal(ackedHidden.reviewed, true);
});

void test("pure rename has lineless and not nothingToReview", async (t) => {
  const root = initRepo(t, "purr-covmode-purerename-");
  const base = commitTree(root, { "orig.ts": "hello world\n" }, "base");
  const head = commitTree(root, { "orig.ts": null, "renamed.ts": "hello world\n" }, "c1");
  const session = sessionFor(root, [base, head], {
    collapsed: [],
    notes: [],
    marks: [],
    acks: [],
  });
  const hidden = (await scopeCoverage(session, "head", "hidden")).get("renamed.ts")!;
  assert.equal(hidden.lineless, true);
  assert.equal(hidden.nothingToReview, undefined);
  assert.equal(hidden.covered, 0);
  assert.equal(hidden.total, 0);
  assert.equal(hidden.reviewed, false);
});

void test("binary file change is lineless and not nothingToReview", async (t) => {
  const root = initRepo(t, "purr-covmode-binary-");
  const base = commitTree(root, { "data.bin": "\0initial\n" }, "base");
  const head = commitTree(root, { "data.bin": "\0updated\n" }, "c1");
  const session = sessionFor(root, [base, head], {
    collapsed: [],
    notes: [],
    marks: [],
    acks: [],
  });
  const hidden = (await scopeCoverage(session, "head", "hidden")).get("data.bin")!;
  assert.equal(hidden.lineless, true);
  assert.equal(hidden.nothingToReview, undefined);
  assert.equal(hidden.covered, 0);
  assert.equal(hidden.total, 0);
  assert.equal(hidden.reviewed, false);
});

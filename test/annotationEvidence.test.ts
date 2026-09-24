import { test } from "node:test";
import assert from "node:assert/strict";

import type { CheckAnnotationPayload, CheckRunOutputPayload } from "@purr/api-types";

import { selectAnnotationEvidence, type CommitAnnotations } from "../src/annotations.ts";
import { checkKeyOf } from "../src/checks.ts";

const HEAD = "head000000000000000000000000000000000000";
const C1 = "c100000000000000000000000000000000000000";
const C2 = "c200000000000000000000000000000000000000";

const makeAnnotation = (
  overrides: Partial<CheckAnnotationPayload> = {},
): CheckAnnotationPayload => {
  const checkName = overrides.checkName ?? "CI / lint";
  const workflowName = overrides.workflowName ?? null;
  return {
    id: "a1",
    checkKey: overrides.checkKey ?? checkKeyOf(workflowName, checkName),
    checkName,
    workflowName,
    checkUrl: "https://example.com/check/1",
    path: "src/file.ts",
    startLine: 10,
    endLine: 10,
    startColumn: null,
    endColumn: null,
    level: "FAILURE",
    title: "Error",
    message: "Something failed",
    rawDetails: null,
    ...overrides,
  };
};

const makeRun = (overrides: Partial<CheckRunOutputPayload> = {}): CheckRunOutputPayload => {
  const checkName = overrides.checkName ?? "CI / lint";
  const workflowName = overrides.workflowName ?? null;
  return {
    checkKey: overrides.checkKey ?? checkKeyOf(workflowName, checkName),
    checkName,
    workflowName,
    checkUrl: "https://example.com/check/1",
    conclusion: "FAILURE",
    title: "3 errors",
    summary: null,
    text: null,
    annotationCount: 1,
    ...overrides,
  };
};

const session = {
  head: HEAD,
  commits: [{ oid: C1 }, { oid: C2 }],
};

void test("selection rule — head view: uses head payload only with provenance null", () => {
  const headLint = makeAnnotation({ id: "head-lint", checkName: "CI / lint" });
  const headTest = makeAnnotation({ id: "head-test", checkName: "CI / test" });
  const headPayload: CommitAnnotations = {
    commit: HEAD,
    annotations: [headLint, headTest],
    runs: [makeRun({ checkName: "CI / lint" }), makeRun({ checkName: "CI / test" })],
    truncated: [],
  };

  const ownPayload: CommitAnnotations = {
    commit: C1,
    annotations: [makeAnnotation({ id: "own-lint", checkName: "CI / lint" })],
    runs: [makeRun({ checkName: "CI / lint" })],
    truncated: [],
  };

  const result = selectAnnotationEvidence(headPayload, ownPayload, HEAD, session.head);

  assert.deepEqual(result, [
    { annotation: headLint, sourceRev: HEAD, provenance: null },
    { annotation: headTest, sourceRev: HEAD, provenance: null },
  ]);
});

void test("selection rule — commit view with own failing run (own annotations used, head's for that check dropped, provenance 'commit')", () => {
  const headLint = makeAnnotation({
    id: "head-lint",
    checkName: "CI / lint",
    workflowName: null,
    message: "Head lint error",
  });
  const ownLint = makeAnnotation({
    id: "own-lint",
    checkName: "CI / lint",
    workflowName: null,
    message: "Commit C1 lint error",
  });

  const headPayload: CommitAnnotations = {
    commit: HEAD,
    annotations: [headLint],
    runs: [makeRun({ checkName: "CI / lint" })],
    truncated: [],
  };

  const ownPayload: CommitAnnotations = {
    commit: C1,
    annotations: [ownLint],
    runs: [makeRun({ checkName: "CI / lint" })],
    truncated: [],
  };

  const result = selectAnnotationEvidence(headPayload, ownPayload, C1, session.head);

  assert.equal(result.length, 1);
  assert.deepEqual(result[0], {
    annotation: ownLint,
    sourceRev: C1,
    provenance: "commit",
  });
  // Head's annotation for CI / lint must be dropped
  assert.equal(
    result.some((r) => r.annotation.id === "head-lint"),
    false,
  );
});

void test("selection rule — commit view whose own run PASSED clean (head's annotations of that check suppressed)", () => {
  const headLint = makeAnnotation({
    id: "head-lint",
    checkName: "CI / lint",
    workflowName: null,
    message: "Head lint error",
  });

  const headPayload: CommitAnnotations = {
    commit: HEAD,
    annotations: [headLint],
    runs: [makeRun({ checkName: "CI / lint" })],
    truncated: [],
  };

  // C1 ran CI / lint and passed cleanly: conclusion SUCCESS and 0 annotations
  const ownPayload: CommitAnnotations = {
    commit: C1,
    annotations: [],
    runs: [makeRun({ checkName: "CI / lint", conclusion: "SUCCESS", annotationCount: 0 })],
    truncated: [],
  };

  const result = selectAnnotationEvidence(headPayload, ownPayload, C1, session.head);

  // Head's annotation must be suppressed by the clean run on C1
  assert.deepEqual(result, []);
});

void test("selection rule — commit view without own run of a check (head's used, provenance 'head')", () => {
  const headTypeCheck = makeAnnotation({
    id: "head-tc",
    checkName: "CI / typecheck",
    workflowName: null,
    message: "Type error at head",
  });

  const headPayload: CommitAnnotations = {
    commit: HEAD,
    annotations: [headTypeCheck],
    runs: [makeRun({ checkName: "CI / typecheck" })],
    truncated: [],
  };

  // C1 only ran CI / lint, never ran CI / typecheck
  const ownPayload: CommitAnnotations = {
    commit: C1,
    annotations: [],
    runs: [makeRun({ checkName: "CI / lint" })],
    truncated: [],
  };

  const result = selectAnnotationEvidence(headPayload, ownPayload, C1, session.head);

  assert.equal(result.length, 1);
  assert.deepEqual(result[0], {
    annotation: headTypeCheck,
    sourceRev: HEAD,
    provenance: "head",
  });
});

void test("selection rule — mixed checks in commit view: own failing, own clean pass, and head-only check", () => {
  const headLint = makeAnnotation({ id: "head-lint", checkName: "CI / lint" });
  const headClean = makeAnnotation({ id: "head-clean", checkName: "CI / unit-tests" });
  const headOnly = makeAnnotation({ id: "head-only", checkName: "CI / e2e" });

  const ownLint = makeAnnotation({ id: "own-lint", checkName: "CI / lint" });

  const headPayload: CommitAnnotations = {
    commit: HEAD,
    annotations: [headLint, headClean, headOnly],
    runs: [
      makeRun({ checkName: "CI / lint" }),
      makeRun({ checkName: "CI / unit-tests" }),
      makeRun({ checkName: "CI / e2e" }),
    ],
    truncated: [],
  };

  const ownPayload: CommitAnnotations = {
    commit: C1,
    annotations: [ownLint],
    runs: [
      makeRun({ checkName: "CI / lint" }),
      makeRun({ checkName: "CI / unit-tests", conclusion: "SUCCESS", annotationCount: 0 }),
    ],
    truncated: [],
  };

  const result = selectAnnotationEvidence(headPayload, ownPayload, C1, session.head);

  assert.deepEqual(result, [
    { annotation: ownLint, sourceRev: C1, provenance: "commit" },
    { annotation: headOnly, sourceRev: HEAD, provenance: "head" },
  ]);
});

void test("returns empty array when head payload is stale (commit does not match session head)", () => {
  const headLint = makeAnnotation({ id: "head-lint", checkName: "CI / lint" });
  const stalePayload: CommitAnnotations = {
    commit: "stale00000000000000000000000000000000000",
    annotations: [headLint],
    runs: [makeRun({ checkName: "CI / lint" })],
    truncated: [],
  };

  assert.deepEqual(selectAnnotationEvidence(stalePayload, null, HEAD, session.head), []);
  assert.deepEqual(selectAnnotationEvidence(stalePayload, null, C1, session.head), []);
});

void test("keeps a commit's own settled results while the head's checks have not reported yet (head missing -> own still shown)", () => {
  // Right after a push: no head payload (its CI is still running), but C1's
  // own run finished long ago and is exactly the evidence for C1's view.
  const own: CommitAnnotations = {
    commit: C1,
    annotations: [makeAnnotation({ id: "own-lint" })],
    runs: [makeRun()],
    truncated: [],
  };
  assert.deepEqual(selectAnnotationEvidence(undefined, own, C1, session.head), [
    { annotation: own.annotations[0]!, sourceRev: C1, provenance: "commit" },
  ]);
  assert.deepEqual(selectAnnotationEvidence(null, own, C1, session.head), [
    { annotation: own.annotations[0]!, sourceRev: C1, provenance: "commit" },
  ]);
});

void test("a clean pass of one workflow's `test` never hides another workflow's `test` failure (same name different workflow does NOT suppress)", () => {
  // C1 ran workflow "ci" (its `test` passed) but never ran workflow "nightly";
  // the head's `nightly / test` failure is the only evidence for that check.
  const headPayload: CommitAnnotations = {
    commit: HEAD,
    annotations: [
      makeAnnotation({ id: "nightly-test", checkName: "test", workflowName: "nightly" }),
    ],
    runs: [makeRun({ checkName: "test", workflowName: "nightly" })],
    truncated: [],
  };
  const own: CommitAnnotations = {
    commit: C1,
    annotations: [],
    runs: [
      makeRun({
        checkName: "test",
        workflowName: "ci",
        conclusion: "SUCCESS",
        annotationCount: 0,
      }),
    ],
    truncated: [],
  };
  assert.deepEqual(selectAnnotationEvidence(headPayload, own, C1, session.head), [
    { annotation: headPayload.annotations[0]!, sourceRev: HEAD, provenance: "head" },
  ]);
});

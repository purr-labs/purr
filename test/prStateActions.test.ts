// What a PR's state badge offers (`stateActionsOf`): the server's one decision, read by the
// state menu and the merge box alike.

import { test } from "node:test";
import assert from "node:assert/strict";
import { PROVIDER_COLUMNS } from "../src/providers/capabilities.ts";
import { stateActionsOf } from "../src/prStateActions.ts";

const github = PROVIDER_COLUMNS.github;

void test("an open PR offers convert to draft and close; a draft, ready and close", () => {
  assert.deepEqual(
    stateActionsOf({ state: "OPEN", isDraft: false, viewerCanUpdate: true }, github),
    ["convert-to-draft", "close"],
  );
  assert.deepEqual(
    stateActionsOf({ state: "OPEN", isDraft: true, viewerCanUpdate: true }, github),
    ["mark-ready", "close"],
  );
});

void test("a closed PR offers reopen; a merged one nothing", () => {
  assert.deepEqual(
    stateActionsOf({ state: "CLOSED", isDraft: false, viewerCanUpdate: true }, github),
    ["reopen"],
  );
  // A PR closed while a draft is still a draft: reopening is all that applies.
  assert.deepEqual(
    stateActionsOf({ state: "CLOSED", isDraft: true, viewerCanUpdate: true }, github),
    ["reopen"],
  );
  assert.deepEqual(
    stateActionsOf({ state: "MERGED", isDraft: false, viewerCanUpdate: true }, github),
    [],
  );
});

void test("a viewer who may not edit the PR is offered nothing; an unknown one is offered", () => {
  assert.deepEqual(
    stateActionsOf({ state: "OPEN", isDraft: false, viewerCanUpdate: false }, github),
    [],
  );
  assert.deepEqual(
    stateActionsOf({ state: "OPEN", isDraft: false, viewerCanUpdate: undefined }, github),
    ["convert-to-draft", "close"],
  );
});

void test("each change is offered only where the provider has its capability", () => {
  const open = { state: "OPEN", isDraft: false, viewerCanUpdate: true } as const;
  assert.deepEqual(stateActionsOf(open, { ...github, draftEdits: false }), ["close"]);
  assert.deepEqual(stateActionsOf(open, { ...github, closeReopen: false }), ["convert-to-draft"]);
  assert.deepEqual(
    stateActionsOf({ ...open, state: "CLOSED" }, { ...github, closeReopen: false }),
    [],
  );
});

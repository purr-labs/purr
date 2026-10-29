import { test } from "node:test";
import assert from "node:assert/strict";
import { formatContext, parseContext, ALL_CONTEXT } from "@purr/scope";
import { viewContextOf } from "../src/viewContext.ts";
import { initRepo, commitFile } from "./helpers/prServer.ts";
import { fakeAccount } from "./helpers/fakeGitHubEngine.ts";
import { createDisposerScope } from "../src/cache.ts";

const A = "a".repeat(40);
const B = "b".repeat(40);

void test("context keys round-trip", () => {
  assert.equal(formatContext({ kind: "all" }), ALL_CONTEXT);
  assert.equal(formatContext({ kind: "pair", before: A, after: B }), `pair:${A}..${B}`);
  assert.equal(formatContext({ kind: "since", oid: A }), `since:${A}`);
  assert.deepEqual(parseContext(`pair:${A}..${B}`), { kind: "pair", before: A, after: B });
  assert.deepEqual(parseContext(`since:${A}`), { kind: "since", oid: A });
  assert.equal(parseContext("pair:nope"), null);
});

void test("a commit and its single-commit range share one context; since stays distinct", async (t) => {
  const root = initRepo(t, "purr-ctx-");
  const base = commitFile(root, "a.ts", "1\n", "base");
  const c1 = commitFile(root, "a.ts", "2\n", "c1");
  const scope = createDisposerScope();
  t.after(() => scope.dispose());
  const account = fakeAccount();
  const session = {
    dir: root,
    base: base.oid,
    head: c1.oid,
    pr: { commits: [{ oid: c1.oid }] },
    owner: { scope, account },
    account,
    scope,
  };
  const commitKey = await viewContextOf(session, { kind: "commit", oid: c1.oid });
  assert.equal(commitKey, `pair:${base.oid}..${c1.oid}`);
  assert.equal(
    await viewContextOf(session, { kind: "range", from: c1.oid, to: c1.oid }),
    commitKey,
  );
  assert.equal(await viewContextOf(session, { kind: "head" }), ALL_CONTEXT);
  assert.equal(await viewContextOf(session, { kind: "since", oid: base.oid }), `since:${base.oid}`);
});

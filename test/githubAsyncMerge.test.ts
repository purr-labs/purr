// The merge-async wrappers (src/github.ts) against a recording fake `gh`: the
// request body each action sends, the HTTP status carried through from
// `gh api --include`, the 409 adoption fields, both error envelopes, and the
// timeout that bounds an observation GET.

import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readdirSync } from "node:fs";
import { join } from "node:path";

import { installFakeGh, type FakeGh } from "./helpers/fakeGh.ts";
import { http, httpError } from "./helpers/asyncMergeHttp.ts";
import { GhTimeoutError, mergeAsync, mergeAsyncResult } from "../src/github.ts";

const SHA = "a".repeat(40);

const bodyOf = (gh: FakeGh): Record<string, unknown> => {
  const call = gh.recorded().find((c) => c.args.join(" ").includes("merge-async"));
  assert.ok(call?.stdin, "a merge-async call with a body was recorded");
  // oxlint-disable-next-line no-unsafe-type-assertion -- the fake recorded what purr itself sent
  return JSON.parse(call.stdin) as Record<string, unknown>;
};

void test("direct merge sends method, text, sha and an explicit bypass_rules", async (t) => {
  const gh = installFakeGh(t, { defaultDeny: true });
  gh.respondWhen(
    "merge-async",
    http("202 Accepted", {
      status: "pending",
      details: { uuid: "u1", message: "Merge request enqueued." },
    }),
  );
  const res = await mergeAsync("o/r", 1, {
    action: "direct_merge",
    method: "SQUASH",
    sha: SHA,
    bypass: false,
    commitTitle: "T",
    commitMessage: "B",
  });
  assert.deepEqual(bodyOf(gh), {
    merge_action: "direct_merge",
    merge_method: "squash",
    sha: SHA,
    bypass_rules: false,
    commit_title: "T",
    commit_message: "B",
  });
  assert.ok(gh.recorded().some((c) => c.args.includes("--include")));
  assert.deepEqual([res.httpStatus, res.status, res.uuid], [202, "pending", "u1"]);
});

void test("merge_queue sends no method or commit text", async (t) => {
  const gh = installFakeGh(t, { defaultDeny: true });
  gh.respondWhen(
    "merge-async",
    http("202 Accepted", { status: "pending", details: { uuid: "u2" } }),
  );
  await mergeAsync("o/r", 1, { action: "merge_queue", sha: SHA });
  assert.deepEqual(bodyOf(gh), { merge_action: "merge_queue", sha: SHA, bypass_rules: false });
});

void test("an empty sha and a non-positive timeout are refused before gh runs", async (t) => {
  const gh = installFakeGh(t, { defaultDeny: true });
  await assert.rejects(mergeAsync("o/r", 1, { action: "merge_queue", sha: "" }), /sha/);
  await assert.rejects(mergeAsyncResult("o/r", 1, "u", { timeoutMs: 0 }), /timeoutMs/);
  assert.equal(gh.recorded().length, 0);
});

void test("200 already merged keeps its status code and sha", async (t) => {
  const gh = installFakeGh(t, { defaultDeny: true });
  gh.respondWhen(
    "merge-async",
    http("200 OK", {
      status: "merged",
      details: { message: "Pull request is already merged.", sha: "c".repeat(40) },
    }),
  );
  const res = await mergeAsync("o/r", 1, {
    action: "direct_merge",
    method: "MERGE",
    sha: SHA,
    bypass: false,
  });
  assert.deepEqual([res.httpStatus, res.status, res.sha], [200, "merged", "c".repeat(40)]);
});

void test("409 carries the existing operation's options", async (t) => {
  const gh = installFakeGh(t, { defaultDeny: true });
  gh.respondWhen(
    "merge-async",
    httpError("409 Conflict", {
      status: "pending",
      details: {
        uuid: "u9",
        merge_method: "merge",
        merge_action: "direct_merge",
        expected_head_sha: SHA,
        bypass_rules: true,
      },
    }),
  );
  const res = await mergeAsync("o/r", 1, {
    action: "direct_merge",
    method: "SQUASH",
    sha: SHA,
    bypass: false,
  });
  assert.equal(res.httpStatus, 409);
  assert.equal(res.uuid, "u9");
  assert.deepEqual(res.adopted, {
    method: "MERGE",
    action: "direct_merge",
    bypass: true,
    expectedHeadSha: SHA,
  });
});

void test("400 failed, 422 message and REST errors[] envelopes all resolve", async (t) => {
  const gh = installFakeGh(t, { defaultDeny: true });
  gh.respondWhen(
    "merge-async",
    httpError("400 Bad Request", {
      status: "failed",
      details: { message: "Pull request is in draft." },
    }),
  );
  const a = await mergeAsync("o/r", 1, {
    action: "direct_merge",
    method: "MERGE",
    sha: SHA,
    bypass: false,
  });
  assert.deepEqual(
    [a.httpStatus, a.status, a.message],
    [400, "failed", "Pull request is in draft."],
  );
  gh.respondWhen(
    "merge-async",
    httpError("422 Unprocessable Entity", {
      message: "Validation Failed",
      errors: [{ message: "Head branch was modified" }],
    }),
  );
  const b = await mergeAsync("o/r", 1, {
    action: "direct_merge",
    method: "MERGE",
    sha: SHA,
    bypass: false,
  });
  assert.deepEqual(
    [b.httpStatus, b.status, b.errorMessage, b.errors],
    [422, null, "Validation Failed", ["Head branch was modified"]],
  );
});

void test("a GET that never answers times out as GhTimeoutError", async (t) => {
  const gh = installFakeGh(t, { defaultDeny: true });
  gh.respondWhenGated("merge-async/u1", http("200 OK", { status: "merged", details: {} }));
  await assert.rejects(mergeAsyncResult("o/r", 1, "u1", { timeoutMs: 300 }), GhTimeoutError);
});

void test("a network failure with no HTTP response rethrows the original error", async (t) => {
  const gh = installFakeGh(t, { defaultDeny: true });
  gh.respondWhen("merge-async", "!error:error connecting to api.github.com");
  await assert.rejects(mergeAsync("o/r", 1, { action: "merge_queue", sha: SHA }), /connecting/);
});

void test("a PUT that times out aborts the gh child and writes the done token", async (t) => {
  const gh = installFakeGh(t, { defaultDeny: true });
  // Gated forever: only the timeout can end the call.
  gh.respondWhenGated("merge-async", http("202 Accepted", { status: "pending", details: {} }));
  await assert.rejects(
    mergeAsync("o/r", 1, { action: "merge_queue", sha: SHA }, { timeoutMs: 300 }),
    GhTimeoutError,
  );
  const deadline = Date.now() + 2000;
  let done = false;
  while (Date.now() < deadline) {
    const callDirs = readdirSync(gh.dir).filter((d) => d.startsWith("c."));
    if (callDirs.length > 0 && callDirs.every((c) => existsSync(join(gh.dir, c, "done")))) {
      done = true;
      break;
    }
    await new Promise((r) => setTimeout(r, 10));
  }
  assert.ok(done, "the aborted gh process wrote its done token on SIGTERM");
});

// The default-deny fake `gh` is the backbone of "no test may ever merge a real PR"
// (§4.5 of the merge design), which makes it the one test helper whose own behaviour
// has to be tested rather than assumed.
//
// M22: the REST half of the rule shipped untested. `gh api` switches to POST the
// moment a field is supplied, so there is no `--method` to grep for in the implicit
// case — and `github.removeReviewRequest` is exactly that shape, so a fake that only
// inspected GraphQL bodies would have answered a real reviewer removal from the FIFO
// queue like any read. The rule exists; these tests are what keep it existing.

import { test } from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { promisify } from "node:util";

import { installFakeGh } from "./helpers/fakeGh.ts";
import { removeReviewRequest } from "../src/github.ts";

const execFileAsync = promisify(execFile);

/** Runs the fake through PATH exactly as `src/github.ts` does, capturing the outcome. */
const runGh = async (
  ...args: string[]
): Promise<{ ok: boolean; stdout: string; stderr: string }> => {
  try {
    const { stdout, stderr } = await execFileAsync("gh", args);
    return { ok: true, stdout, stderr };
  } catch (error) {
    // `execFile`'s rejection carries the child's captured output as extra own
    // properties on the Error; read them defensively rather than asserting a shape.
    const read = (key: "stdout" | "stderr"): string => {
      if (typeof error !== "object" || error === null || !(key in error)) return "";
      const value: unknown = Reflect.get(error, key);
      return typeof value === "string" ? value : "";
    };
    return { ok: false, stdout: read("stdout"), stderr: read("stderr") };
  }
};

void test("default-deny refuses an IMPLICIT REST write (a field, no --method)", async (t) => {
  const gh = installFakeGh(t, { defaultDeny: true });
  // Queued FIFO payloads deliberately: the point is that a queued answer does NOT
  // license a write, however many are waiting.
  gh.respond("{}", "{}");
  const result = await runGh("api", "repos/o/r/pulls/1/requested_reviewers", "-f", "reviewers[]=x");
  assert.equal(result.ok, false, "an implicit POST was answered instead of refused");
  assert.match(result.stderr, /refused an unregistered REST write/);
});

void test("default-deny refuses an EXPLICIT REST write for each method", async (t) => {
  const gh = installFakeGh(t, { defaultDeny: true });
  gh.respond("{}", "{}", "{}", "{}");
  for (const method of ["POST", "PATCH", "PUT", "DELETE"]) {
    const result = await runGh("api", "--method", method, "repos/o/r/issues/1/labels");
    assert.equal(result.ok, false, `${method} was answered instead of refused`);
    assert.match(result.stderr, /refused an unregistered REST write/);
  }
});

void test("default-deny still answers a plain REST READ from the queue", async (t) => {
  // The rule must not turn into "refuse all REST": reads are what these tests do.
  const gh = installFakeGh(t, { defaultDeny: true });
  gh.respond(JSON.stringify({ nameWithOwner: "o/r" }));
  const result = await runGh("api", "repos/o/r");
  assert.equal(result.ok, true, result.stderr);
  assert.match(result.stdout, /nameWithOwner/);
});

void test("a REST write WITH a content-matched rule passes — removeReviewRequest", async (t) => {
  // The other direction, through the real caller. `respondWhen` matches on GraphQL
  // query text, which a REST call has none of, so the rule is matched on the argv the
  // fake records — this is the sanctioned way to exercise a write under default-deny,
  // and if it did not work the helper would be unusable for the routes that need it.
  const gh = installFakeGh(t, { defaultDeny: true });
  gh.respondWhen("requested_reviewers", "{}");
  await removeReviewRequest("o/r", 1, "alice");
  const [call] = gh.recorded();
  assert.deepEqual(call?.args, [
    "api",
    "--method",
    "DELETE",
    "repos/o/r/pulls/1/requested_reviewers",
    "-f",
    "reviewers[]=alice",
  ]);
});

void test("default-deny refuses an unregistered GraphQL mutation body", async (t) => {
  // The GraphQL half, restated here so this file covers the whole rule rather than
  // just the part that was missing.
  const gh = installFakeGh(t, { defaultDeny: true });
  gh.respond("{}");
  const result = await runGh(
    "api",
    "graphql",
    "-f",
    "query=mutation($input: MergePullRequestInput!){ mergePullRequest(input:$input){ clientMutationId } }",
  );
  assert.equal(result.ok, false, "a merge mutation was answered instead of refused");
  assert.match(result.stderr, /refused an unregistered mutation body/);
});

void test("default-deny refuses a call nothing answers at all", async (t) => {
  const gh = installFakeGh(t, { defaultDeny: true });
  void gh;
  const result = await runGh("pr", "view", "1", "--json", "state");
  assert.equal(result.ok, false);
  assert.match(result.stderr, /no rule for/);
});

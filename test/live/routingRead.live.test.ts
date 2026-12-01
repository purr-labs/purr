// One live probe of the routing read (PR 4b Task 3), gated by PURR_ROUTING_PROBE so a bare
// `bun run test:live` spends no GraphQL points. Two GraphQL reads through `gh` (the token
// stays in gh), each replayed through `routingRead` over the fake transport so purr's own
// classification sees GitHub's real answers:
//   1. a public PR with reviewers and commenters: `found`, participants cover the human
//      reviewers and conversation commenters (checked against REST, the core bucket), and
//      the in-band rateLimit cost is at most 1;
//   2. a number with no PR in the same visible repo: `no-such-pr`, and its raw shape.
// PURR_ROUTING_PROBE_SAML=owner/repo#n adds a third read, of a PR in a SAML-protected org
// the gh account has not authorized: `not-visible`.
// Run once: `PURR_ROUTING_PROBE=1 bun run test:live test/live/routingRead.live.test.ts`.

import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";

import { fakeGitHub } from "../helpers/fakeGitHub.ts";
import { withRateLimit } from "../../src/github.ts";
import { PR_ROUTING_QUERY } from "../../src/prQueries.ts";
import type { RoutingRead } from "../../src/routing.ts";

const DEFAULT_PR = "cli/cli#15068";
const MISSING_NUMBER = 999_999_999;

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/** `gh` with `args`, its stdout whatever the exit code (gh exits 1 on GraphQL errors). */
const gh = (args: string[], input?: string): Promise<{ code: number | null; stdout: string }> =>
  new Promise((done, reject) => {
    const child = spawn("gh", args, { stdio: ["pipe", "pipe", "pipe"] });
    // A gh that exits before reading its input is answered by its exit, not by EPIPE.
    child.stdin.on("error", () => {});
    let stdout = "";
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => {
      stdout += chunk;
    });
    child.stderr.resume();
    child.on("close", (code) => done({ code, stdout }));
    child.on("error", reject);
    child.stdin.end(input ?? "", "utf8");
  });

const parseRef = (raw: string): { owner: string; repo: string; number: number } => {
  const match = /^([^/]+)\/([^#]+)#(\d+)$/.exec(raw.trim());
  assert.ok(match, `expected owner/repo#number, got ${raw}`);
  return { owner: match[1]!, repo: match[2]!, number: Number.parseInt(match[3]!, 10) };
};

/** GitHub's raw answer to the routing read (with purr's in-band rateLimit), as `gh` got it. */
const rawRoutingRead = async (owner: string, repo: string, number: number): Promise<string> => {
  const { stdout } = await gh(
    ["api", "graphql", "--input", "-"],
    JSON.stringify({ query: withRateLimit(PR_ROUTING_QUERY), variables: { owner, repo, number } }),
  );
  assert.ok(stdout.trim() !== "", "gh answered nothing");
  // Stop at once on a rate limit: the GraphQL limit is shared account-wide.
  assert.ok(!/RATE_LIMITED|rate limit/i.test(stdout), `rate limited, stopping: ${stdout}`);
  return stdout;
};

/** `raw` classified by purr's own `routingRead`, replayed over the fake transport. */
const classify = async (raw: string, repo: string, number: number): Promise<RoutingRead> => {
  const fake = fakeGitHub();
  fake.respondWhen("PurrPullRequestRouting", raw);
  return fake.github.routingRead(repo, number);
};

/** The logins of `path`'s REST items whose `user.type` is User. */
const humanLogins = async (path: string): Promise<string[]> => {
  const { code, stdout } = await gh(["api", `${path}?per_page=100`]);
  assert.equal(code, 0, `gh api ${path} failed: ${stdout}`);
  const items: unknown = JSON.parse(stdout);
  assert.ok(Array.isArray(items));
  return items.flatMap((item: unknown) => {
    const user = isRecord(item) ? item.user : null;
    return isRecord(user) && user.type === "User" && typeof user.login === "string"
      ? [user.login]
      : [];
  });
};

void test("live routing read: participants, cost, no-such-pr and SAML", async (t) => {
  if (!process.env.PURR_ROUTING_PROBE) {
    t.skip("PURR_ROUTING_PROBE not set");
    return;
  }
  const ref = parseRef(process.env.PURR_ROUTING_PROBE_PR ?? DEFAULT_PR);
  const repo = `${ref.owner}/${ref.repo}`;

  // 1. A public PR with reviewers and commenters.
  const raw = await rawRoutingRead(ref.owner, ref.repo, ref.number);
  const parsed: unknown = JSON.parse(raw);
  const data = isRecord(parsed) && isRecord(parsed.data) ? parsed.data : {};
  const rateLimit = isRecord(data.rateLimit) ? data.rateLimit : {};
  const repository = isRecord(data.repository) ? data.repository : {};
  const read = await classify(raw, repo, ref.number);
  // Texts are third-party prose: logged by count and size only.
  const { texts, ...logins } = read.kind === "found" ? read.facts : { texts: [] };
  console.log(
    "routing read",
    JSON.stringify({
      ref,
      viewerPermission: repository.viewerPermission,
      rateLimit,
      kind: read.kind,
      facts: { ...logins, texts: texts.map((text) => text.length) },
    }),
  );
  assert.equal(read.kind, "found");
  assert.ok(read.kind === "found");
  assert.equal(typeof rateLimit.cost, "number");
  assert.ok(Number(rateLimit.cost) <= 1, `cost ${String(rateLimit.cost)} > 1`);

  const reviewers = await humanLogins(`repos/${repo}/pulls/${ref.number}/reviews`);
  const commenters = await humanLogins(`repos/${repo}/issues/${ref.number}/comments`);
  const reviewCommenters = await humanLogins(`repos/${repo}/pulls/${ref.number}/comments`);
  const participants = new Set(read.facts.participants.map((login) => login.toLowerCase()));
  console.log(
    "REST humans",
    JSON.stringify({ reviewers, commenters, reviewCommenters }),
    "participants",
    JSON.stringify(read.facts.participants),
  );
  for (const login of [...reviewers, ...commenters, ...reviewCommenters]) {
    assert.ok(participants.has(login.toLowerCase()), `${login} missing from participants`);
  }

  // 2. A number with no PR in the same visible repo.
  const missingRaw = await rawRoutingRead(ref.owner, ref.repo, MISSING_NUMBER);
  const missing = await classify(missingRaw, repo, MISSING_NUMBER);
  console.log("missing PR raw", missingRaw.trim(), "classified", JSON.stringify(missing));
  assert.equal(missing.kind, "no-such-pr");

  // 3. SAML, only when the probe account has such an org to try.
  const saml = process.env.PURR_ROUTING_PROBE_SAML;
  if (!saml) {
    t.diagnostic("SAML not checked: PURR_ROUTING_PROBE_SAML not set");
    console.log("SAML not checked: PURR_ROUTING_PROBE_SAML not set");
    return;
  }
  const samlRef = parseRef(saml);
  const samlRaw = await rawRoutingRead(samlRef.owner, samlRef.repo, samlRef.number);
  const samlRead = await classify(samlRaw, `${samlRef.owner}/${samlRef.repo}`, samlRef.number);
  console.log("SAML raw", samlRaw.trim(), "classified", JSON.stringify(samlRead));
  assert.equal(samlRead.kind, "not-visible");
});

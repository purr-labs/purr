// `POST /api/prs/resolve`: every input form a person can hand purr (pasted text, a PR URL, a
// legacy location hash, a command-line argument) to a ref with its locator, or a reason; and no
// request to a host the text names.

import { execFileSync } from "node:child_process";
import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";

import type { PrResolveResult } from "@purr/api-types";

import { resolvePrText, type PrResolveDeps } from "../src/prResolve.ts";
import { prApiPath } from "@purr/api-types";

import { parsePrPath, startServer } from "../src/server.ts";
import { createChangeDispatch, githubChangeId, wireRefOrNull } from "../src/providers/dispatch.ts";
import { isRecord } from "../src/moveService.ts";
import { providerCapabilities } from "../src/providers/capabilities.ts";
import { fakeGitHub } from "./helpers/fakeGitHub.ts";
import { tmpDir } from "./helpers/tmp.ts";
import { LOCAL_TEST_COLUMN, TEST_PROVIDER } from "./helpers/localProvider.ts";
import { initRepo } from "./helpers/prServer.ts";

const GHE = "ghe.example:8443";
const ORIGIN = `https://${GHE}`;

/** The server's dispatcher on the GHE host, with no local provider. */
const dispatch = createChangeDispatch({
  providers: new Map(),
  host: () => GHE,
  origin: () => ORIGIN,
});

/** Resolve with fakes: every current-repo read and argument lookup is recorded, in order. */
const resolver = (currentRepo: string | null = "octo/smoke", changes = dispatch) => {
  const calls: string[] = [];
  /** Every read of the served host or origin. */
  const hostReads: string[] = [];
  const deps: PrResolveDeps = {
    hostOf: () => ({
      get host() {
        hostReads.push("host");
        return GHE;
      },
      openTarget: () => {
        hostReads.push("origin");
        return {
          origin: ORIGIN,
          currentRepo: () => {
            calls.push("current repo");
            return Promise.resolve(currentRepo);
          },
          resolveArgument: (text) => {
            calls.push(text);
            if (text === "feature/x")
              return Promise.resolve({ owner: "octo", repo: "smoke", number: 9 });
            if (text === "zero-branch")
              return Promise.resolve({ owner: "octo", repo: "smoke", number: 0 });
            return Promise.reject(new Error(`no pull requests found for branch "${text}"`));
          },
        };
      },
    }),
    resolveLocator: (locator) => changes.resolveLocator(locator),
    // As the server's `describeChange` answers: the provider's column, the host's for GitHub.
    wire: (id) =>
      wireRefOrNull(
        id,
        id.kind === "local"
          ? { needsAccount: false, capabilities: LOCAL_TEST_COLUMN, providerName: id.provider }
          : {
              needsAccount: true,
              capabilities: providerCapabilities(id.host),
              providerName: "GitHub",
            },
      ),
  };
  return { calls, hostReads, resolve: (text: string) => resolvePrText(text, deps) };
};

const located = (owner: string, repo: string, number: number) => ({
  ref: {
    locator: `github:${GHE}:${owner}/${repo}#${number}`,
    repoPath: `${owner}/${repo}`,
    repoName: repo,
    repoOwner: owner,
    number,
    needsAccount: true,
    subjectsKey: "github",
    webLinks: true,
    capabilities: providerCapabilities(GHE),
    providerName: "GitHub",
  },
});

void test("resolve accepts every input form and mints the locator", async () => {
  const { calls, resolve } = resolver();
  const cases: [string, ReturnType<typeof located>][] = [
    // Pasted text: what the finder takes.
    ["octo/smoke#3", located("octo", "smoke", 3)],
    ["  Octo/Smoke#3  ", located("octo", "smoke", 3)],
    ["42", located("octo", "smoke", 42)],
    ["#42", located("octo", "smoke", 42)],
    // A PR URL on the served host.
    [`${ORIGIN}/Octo/Smoke/pull/5`, located("octo", "smoke", 5)],
    [`${ORIGIN}/octo/smoke/pull/5/files#diff-1`, located("octo", "smoke", 5)],
    // A legacy location hash.
    ["#pr=octo/smoke/7", located("octo", "smoke", 7)],
    ["#pr=Octo/Smoke/7&file=a.ts&view=split", located("octo", "smoke", 7)],
    // A location hash naming the PR by its locator.
    [
      `#pr=${encodeURIComponent(`github:${GHE}:octo/smoke#7`)}&file=a.ts`,
      located("octo", "smoke", 7),
    ],
    // A command-line argument: a branch of the server's repo.
    ["feature/x", located("octo", "smoke", 9)],
  ];
  for (const [text, expected] of cases) assert.deepEqual(await resolve(text), expected, text);
  assert.deepEqual(
    calls,
    ["current repo", "current repo", "feature/x"],
    "only the bare numbers read the server's repo; only the branch name was looked up",
  );
});

void test("resolve refuses bad input with a reason, and never repeats a link", async () => {
  const { calls, resolve } = resolver();
  const refusalOf = async (text: string): Promise<{ refusal: string; reason: string }> => {
    const answer: PrResolveResult = await resolve(text);
    assert.equal(answer.ref, null, text);
    assert.ok("refusal" in answer);
    return { refusal: answer.refusal, reason: answer.reason };
  };
  assert.equal((await refusalOf("")).refusal, "empty");
  assert.equal((await refusalOf("   ")).refusal, "empty");
  for (const link of [
    "https://github.com/octo/smoke/pull/1",
    "https://ghe.example/octo/smoke/pull/1",
    "https://user:secret@ghe.example:8443/octo/smoke/pull/1",
    `${ORIGIN}/octo/smoke/issues/1`,
  ]) {
    const { refusal, reason } = await refusalOf(link);
    assert.equal(refusal, "not-on-host", link);
    assert.ok(!reason.includes("secret") && !reason.includes("/octo/"), reason);
  }
  for (const hash of ["#pr=octo/7", "#pr=../smoke/1", "#pr=-x/smoke/1", "#pr="]) {
    assert.equal((await refusalOf(hash)).refusal, "unresolved", hash);
  }
  const unknown = await refusalOf("no-such-branch");
  assert.equal(unknown.refusal, "unresolved");
  assert.match(unknown.reason, /no pull requests found/);
  assert.deepEqual(calls, ["no-such-branch"], "no link or hash read the server's repo");

  const outside = resolver(null);
  const bare = await outside.resolve("42");
  assert.ok(bare.ref === null && bare.refusal === "needs-repo", JSON.stringify(bare));
  assert.deepEqual(outside.calls, ["current repo"]);
});

void test("every locator resolve answers routes to the same PR", async () => {
  const { resolve } = resolver();
  const inputs = [
    "octo/smoke#1",
    "octo/smoke#0",
    "octo/smoke#00",
    "octo/smoke#999999999",
    "octo/smoke#1000000000",
    "octo/smoke#99999999999999999999",
    "0",
    "#0",
    "999999999",
    "1000000000",
    "#pr=octo/smoke/0",
    "#pr=octo/smoke/999999999",
    "#pr=octo/smoke/1000000000",
    `${ORIGIN}/octo/smoke/pull/0`,
    `${ORIGIN}/octo/smoke/pull/1000000000`,
    `${ORIGIN}/O.k/R_-x/pull/12`,
    "feature/x",
    "zero-branch",
  ];
  // The numbers no locator names are refused, not answered.
  for (const text of ["octo/smoke#0", "#pr=octo/smoke/1000000000", "1000000000", "zero-branch"]) {
    const answer = await resolve(text);
    assert.ok(answer.ref === null && answer.refusal === "unresolved", text);
  }
  let found = 0;
  for (const text of inputs) {
    const answer = await resolve(text);
    if (answer.ref === null) continue;
    found += 1;
    const routed = parsePrPath(`${prApiPath(answer.ref)}/session`, dispatch);
    const { repoOwner: owner, repoName: repo, number } = answer.ref;
    assert.deepEqual(
      routed,
      { id: githubChangeId(GHE, { owner, repo, number }), tail: "session" },
      text,
    );
  }
  assert.equal(found, 6, "the locatable inputs were found");
});

/**
 * A server on the GHE host, run outside any clone (no repo for a bare number, no branch to look
 * up), or `inside` a clone of `octo/smoke` on that host.
 */
const startEnterprise = async (t: TestContext, { inside = false } = {}) => {
  const cwd = inside ? initRepo(t, "purr-resolve-inside-") : tmpDir(t, "purr-resolve-outside-");
  if (inside) {
    execFileSync("git", ["-C", cwd, "remote", "set-url", "origin", `${ORIGIN}/octo/smoke.git`]);
  }
  const prevCwd = process.cwd();
  process.chdir(cwd);
  t.after(() => process.chdir(prevCwd));
  const gh = fakeGitHub(t, { host: GHE });
  const server = await startServer({
    initial: null,
    port: 0,
    open: false,
    github: gh.github,
    connectivity: gh.connectivity,
    account: gh.account,
  });
  t.after(() => void server.close());
  const addr = server.address();
  assert.ok(addr && typeof addr !== "string");
  const base = `http://127.0.0.1:${addr.port}`;
  const post = async (body: unknown): Promise<{ status: number; json: unknown }> => {
    const res = await fetch(`${base}/api/prs/resolve`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-purr-account": gh.account.revision() },
      body: JSON.stringify(body),
    });
    return { status: res.status, json: await res.json() };
  };
  return { gh, base, post };
};

void test("POST /api/prs/resolve answers through the served host, asking no other", async (t) => {
  const { gh, post } = await startEnterprise(t);
  const before = gh.requests().length;
  assert.deepEqual(await post({ text: `${ORIGIN}/o/r/pull/1` }), {
    status: 200,
    json: located("o", "r", 1),
  });
  assert.deepEqual(await post({ text: "#pr=o/r/2" }), { status: 200, json: located("o", "r", 2) });
  for (const text of ["https://github.com/o/r/pull/1", "https://ghe.example/o/r/pull/1"]) {
    const { status, json } = await post({ text });
    assert.equal(status, 200);
    assert.ok(isRecord(json) && json.refusal === "not-on-host", JSON.stringify(json));
  }
  const bare = await post({ text: "7" });
  assert.ok(isRecord(bare.json) && bare.json.refusal === "needs-repo", JSON.stringify(bare.json));
  const branch = await post({ text: "some-branch" });
  assert.ok(isRecord(branch.json) && branch.json.refusal === "unresolved");
  assert.match(String(branch.json.reason), /inside a clone/);
  assert.equal(gh.requests().length, before, "no request reached any GitHub host");
  assert.equal((await post({ nope: 1 })).status, 400);
  assert.equal((await post({ text: "x".repeat(4097) })).status, 400);
});

void test("POST /api/pr/open answers its ref with the locator", async (t) => {
  const { base, gh } = await startEnterprise(t);
  const res = await fetch(`${base}/api/pr/open`, {
    method: "POST",
    headers: { "content-type": "application/json", "x-purr-account": gh.account.revision() },
    body: JSON.stringify({ ref: `${ORIGIN}/O/R/pull/1` }),
  });
  assert.deepEqual(await res.json(), located("o", "r", 1));
});

void test("POST /api/pr/open opens a confirmed comment link to /issues/N as PR N, on its host only", async (t) => {
  const { base, gh } = await startEnterprise(t);
  const open = async (ref: string) => {
    const res = await fetch(`${base}/api/pr/open`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-purr-account": gh.account.revision() },
      body: JSON.stringify({ ref }),
    });
    return { status: res.status, json: (await res.json()) as unknown };
  };
  assert.deepEqual(await open(`${ORIGIN}/o/r/issues/3`), {
    status: 200,
    json: located("o", "r", 3),
  });
  assert.equal((await open("https://github.com/o/r/issues/3")).status, 400, "another host's");
});

void test("inside a clone, a foreign URL or a qualified ref is refused or found with no GitHub call", async (t) => {
  const { gh, post } = await startEnterprise(t, { inside: true });
  const before = gh.requests().length;
  const foreign = await post({ text: "https://github.com/octo/smoke/pull/1" });
  assert.ok(isRecord(foreign.json) && foreign.json.refusal === "not-on-host");
  assert.deepEqual(await post({ text: "octo/smoke#3" }), {
    status: 200,
    json: located("octo", "smoke", 3),
  });
  assert.deepEqual(await post({ text: "#pr=octo/smoke/4" }), {
    status: 200,
    json: located("octo", "smoke", 4),
  });
  assert.deepEqual(
    gh
      .requests()
      .slice(before)
      .map((r) => r.path),
    [],
    "no GitHub request, the server's repo included",
  );
  // The clone is real: a bare number does read the server's repo from GitHub.
  await post({ text: "7" });
  assert.ok(gh.requests().length > before, "a bare number reads the server's repo");
});

void test("resolve classifies a local locator before anything reads the served host", async () => {
  const withLocal = createChangeDispatch({
    providers: new Map([
      [
        TEST_PROVIDER,
        {
          capabilities: LOCAL_TEST_COLUMN,
          lookup: async (name: string, number: number) =>
            name === "sandbox" && number === 1
              ? {
                  display: { owner: "local", repo: "sandbox" },
                  open: () => assert.fail("a resolve opened the change"),
                }
              : null,
        },
      ],
    ]),
    host: () => assert.fail("the dispatcher read the served host"),
    origin: () => assert.fail("the dispatcher read the served origin"),
  });
  const { calls, hostReads, resolve } = resolver("octo/smoke", withLocal);
  assert.deepEqual(await resolve("testlocal:local:sandbox#1"), {
    ref: {
      locator: "testlocal:local:sandbox#1",
      repoPath: "local/sandbox",
      repoName: "sandbox",
      repoOwner: "local",
      number: 1,
      needsAccount: false,
      subjectsKey: "testlocal",
      webLinks: false,
      capabilities: LOCAL_TEST_COLUMN,
      providerName: TEST_PROVIDER,
    },
  });
  // A location hash naming it by its locator is the dispatcher's too.
  assert.deepEqual(
    await resolve(`#pr=${encodeURIComponent("testlocal:local:sandbox#1")}&file=a.ts`),
    await resolve("testlocal:local:sandbox#1"),
  );
  const missing = await resolve("testlocal:local:sandbox#2");
  assert.equal(missing.ref, null);
  assert.equal("refusal" in missing ? missing.refusal : null, "unresolved");
  assert.deepEqual(calls, [], "no repository read and no argument lookup");
  assert.deepEqual(hostReads, [], "the served host was never read");
});

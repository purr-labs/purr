import { test } from "node:test";
import assert from "node:assert/strict";
import type { TestContext } from "node:test";
import {
  createFakeGitHubEngine,
  fakeAccount,
  type FakeGhOptions,
  type FakeGitHubEngine,
} from "./helpers/fakeGitHubEngine.ts";
import { fakeGitHub } from "./helpers/fakeGitHub.ts";
import {
  fetchGitHubTransport,
  AccountNotWritableError,
  type GitHubRequest,
} from "../src/githubTransport.ts";
import {
  AccountChangedError,
  type Account,
  type Lease,
  type Viewer,
} from "../src/account/account.ts";
import { GitHubAbortError, GitHubNetworkError, GitHubTimeoutError } from "../src/githubErrors.ts";
import { fingerprint } from "../src/account/fingerprints.ts";

interface RunResult {
  ok: boolean;
  code: number;
  stdout: string;
  stderr: string;
}

interface Harness {
  name: "http";
  setup: (
    t: TestContext,
    options?: FakeGhOptions,
  ) => {
    engine: FakeGitHubEngine;
    account: Account & {
      switchTo(token: string, viewer: Viewer): void;
      advance(ms: number): void;
    };
    run: (call: {
      endpoint?: "rest" | "graphql";
      method?: "GET" | "POST" | "PUT" | "PATCH" | "DELETE";
      path?: string;
      body?: string | object;
      write?: boolean;
      query?: Record<string, string>;
      args?: string[];
      stdin?: string;
      lease?: Lease;
    }) => {
      done: Promise<RunResult>;
    };
  };
}

const HARNESSES: readonly Harness[] = [
  {
    name: "http",
    setup: (t, options) => {
      const engine = createFakeGitHubEngine(options);
      const account = fakeAccount();
      const transport = engine.httpTransport({ account });
      t.after(() => engine.dispose());

      const run = (call: {
        endpoint?: "rest" | "graphql";
        method?: "GET" | "POST" | "PUT" | "PATCH" | "DELETE";
        path?: string;
        body?: string | object;
        write?: boolean;
        query?: Record<string, string>;
        args?: string[];
        stdin?: string;
        lease?: Lease;
      }): { done: Promise<RunResult> } => {
        const done = (async (): Promise<RunResult> => {
          const lease = call.lease ?? (await account.lease());

          let endpoint: "rest" | "graphql" = call.endpoint ?? "rest";
          let method: "GET" | "POST" | "PUT" | "PATCH" | "DELETE" = call.method ?? "GET";
          let path = call.path ?? "";
          let bodyStr: string | undefined;

          if (typeof call.body === "object" && call.body !== null) {
            bodyStr = JSON.stringify(call.body);
          } else if (typeof call.body === "string") {
            bodyStr = call.body;
          }

          if (call.args && !call.path && !call.endpoint) {
            if (call.args.includes("graphql")) {
              endpoint = "graphql";
              method = "POST";
              path = "";
              const qArg = call.args.find((a) => a.startsWith("query="));
              if (qArg) {
                bodyStr = JSON.stringify({ query: qArg.slice("query=".length) });
              } else if (call.stdin) {
                bodyStr = call.stdin;
              }
            } else {
              endpoint = "rest";
              const methodIdx = call.args.findIndex((a) => a === "--method" || a === "-X");
              if (methodIdx >= 0 && call.args[methodIdx + 1]) {
                const parsed = call.args[methodIdx + 1]?.toUpperCase();
                if (
                  parsed === "GET" ||
                  parsed === "POST" ||
                  parsed === "PUT" ||
                  parsed === "PATCH" ||
                  parsed === "DELETE"
                ) {
                  method = parsed;
                }
              }
              const p = call.args.find(
                (a, i) =>
                  a !== "api" &&
                  a !== "--method" &&
                  a !== "-X" &&
                  (methodIdx < 0 || i !== methodIdx + 1) &&
                  !a.startsWith("-"),
              );
              path = p ?? "";
            }
          }

          const isWrite =
            call.write ??
            (endpoint === "graphql"
              ? Boolean(bodyStr && /mutation/.test(bodyStr))
              : method !== "GET");

          const req: GitHubRequest = {
            method,
            endpoint,
            path,
            write: isWrite,
            query: call.query,
            body: bodyStr,
          };

          try {
            const res = await transport(lease, req);
            if (res.status >= 200 && res.status < 300) {
              return {
                ok: true,
                code: 0,
                stdout: res.body,
                stderr: "",
              };
            }
            return {
              ok: false,
              code: res.status,
              stdout: res.body,
              stderr: res.body,
            };
          } catch (err: unknown) {
            return {
              ok: false,
              code: 1,
              stdout: "",
              stderr: err instanceof Error ? err.message : String(err),
            };
          }
        })();

        return { done };
      };

      return { engine, account, run };
    },
  },
];

for (const { name, setup } of HARNESSES) {
  void test(`rules: one-shot rules match oldest-first and are claimed once (${name})`, async (t) => {
    const { engine, run } = setup(t);
    engine.respondWhen("shared-target", "oldest-rule");
    engine.respondWhen("shared-target", "newer-rule");

    const first = await run({ path: "shared-target", args: ["api", "shared-target", "1"] }).done;
    assert.equal(first.ok, true);
    assert.equal(first.stdout, "oldest-rule");

    const second = await run({ path: "shared-target", args: ["api", "shared-target", "2"] }).done;
    assert.equal(second.ok, true);
    assert.equal(second.stdout, "newer-rule");
  });

  void test(`rules: one-shot beats repeat rule regardless of registration order (${name})`, async (t) => {
    const { engine, run } = setup(t);
    engine.respondAlways("target-a", "repeat-payload-a");
    engine.respondWhen("target-a", "oneshot-payload-a");

    const firstA = await run({ path: "target-a", args: ["api", "target-a", "1"] }).done;
    assert.equal(firstA.ok, true);
    assert.equal(firstA.stdout, "oneshot-payload-a");

    const secondA = await run({ path: "target-a", args: ["api", "target-a", "2"] }).done;
    assert.equal(secondA.ok, true);
    assert.equal(secondA.stdout, "repeat-payload-a");

    engine.respondWhen("target-b", "oneshot-payload-b");
    engine.respondAlways("target-b", "repeat-payload-b");

    const firstB = await run({ path: "target-b", args: ["api", "target-b", "1"] }).done;
    assert.equal(firstB.ok, true);
    assert.equal(firstB.stdout, "oneshot-payload-b");

    const secondB = await run({ path: "target-b", args: ["api", "target-b", "2"] }).done;
    assert.equal(secondB.ok, true);
    assert.equal(secondB.stdout, "repeat-payload-b");
  });

  void test(`rules: repeat rules match newest-first and repeat indefinitely (${name})`, async (t) => {
    const { engine, run } = setup(t);
    engine.respondAlways("repeat-target", "older-repeat");
    engine.respondAlways("repeat-target", "newer-repeat");

    for (let i = 0; i < 3; i++) {
      const res = await run({ path: "repeat-target", args: ["api", "repeat-target", String(i)] })
        .done;
      assert.equal(res.ok, true);
      assert.equal(res.stdout, "newer-repeat");
    }
  });

  void test(`rules: GraphQL matches on query text, non-GraphQL matches on method and path (${name})`, async (t) => {
    const { engine, run } = setup(t);
    engine.respondWhen("viewerLogin", "graphql-by-query-arg");
    engine.respondWhen("mutationDelete", "graphql-by-stdin");
    engine.respondWhen("repos/purr/pulls", "rest-by-argv");

    const res1 = await run({
      endpoint: "graphql",
      body: { query: "{ viewerLogin }" },
      args: ["api", "graphql", "-f", "query={ viewerLogin }"],
    }).done;
    assert.equal(res1.ok, true);
    assert.equal(res1.stdout, "graphql-by-query-arg");

    const res2 = await run({
      endpoint: "graphql",
      body: { query: "mutation mutationDelete { deleteItem }" },
      args: ["api", "graphql", "--input", "-"],
      stdin: JSON.stringify({ query: "mutation mutationDelete { deleteItem }" }),
    }).done;
    assert.equal(res2.ok, true);
    assert.equal(res2.stdout, "graphql-by-stdin");

    const res3 = await run({
      endpoint: "rest",
      path: "repos/purr/pulls",
      args: ["api", "repos/purr/pulls", "--limit", "10"],
    }).done;
    assert.equal(res3.ok, true);
    assert.equal(res3.stdout, "rest-by-argv");

    // GraphQL operation rules match only when the operation name is followed by `(` or whitespace:
    // "PurrPullRequest" matches neither PurrPullRequestRouting, PurrPullRequestStatus, nor an
    // unspaced `query PurrPullRequest{`, and "MergeBox" does not match MergeBoxQueue.
    engine.respondWhen("PurrPullRequest", "pr-build");
    engine.respondAlways("PurrPullRequestRouting", "pr-routing");
    engine.respondAlways("PurrPullRequestStatus", "pr-status");
    const routingRes = await run({
      endpoint: "graphql",
      body: { query: "query PurrPullRequestRouting($owner: String!) { viewer { login } }" },
    }).done;
    assert.equal(routingRes.stdout, "pr-routing");
    const statusRes = await run({
      endpoint: "graphql",
      body: { query: "query PurrPullRequestStatus($owner: String!) { viewer { login } }" },
    }).done;
    assert.equal(statusRes.stdout, "pr-status");
    const unspacedRes = await run({
      endpoint: "graphql",
      body: { query: "query PurrPullRequest{ viewer { login } }" },
    }).done;
    assert.equal(unspacedRes.stdout, "{}");
    const buildRes = await run({
      endpoint: "graphql",
      body: { query: "query PurrPullRequest($owner: String!) { viewer { login } }" },
    }).done;
    assert.equal(buildRes.stdout, "pr-build");

    engine.respondWhen("PurrPullRequest", "pr-whitespace");
    const spacedRes = await run({
      endpoint: "graphql",
      body: { query: "query PurrPullRequest { viewer { login } }" },
    }).done;
    assert.equal(spacedRes.stdout, "pr-whitespace");

    engine.respondWhen("MergeBox", "merge-box");
    engine.respondAlways("MergeBoxQueue", "merge-box-queue");
    const queueRes = await run({
      endpoint: "graphql",
      body: { query: "query MergeBoxQueue($owner: String!) { viewer { login } }" },
    }).done;
    assert.equal(queueRes.stdout, "merge-box-queue");
    const boxRes = await run({
      endpoint: "graphql",
      body: { query: "query MergeBox($owner: String!) { viewer { login } }" },
    }).done;
    assert.equal(boxRes.stdout, "merge-box");
  });

  void test(`indexing: an unmatched call answers queue[index] with rule-answered calls counted (${name})`, async (t) => {
    const { engine, run } = setup(t);
    engine.respond("zero", "one", "two");
    engine.respondWhen("rule-call", "rule-answered");

    const res0 = await run({ path: "rule-call", args: ["rule-call"] }).done;
    assert.equal(res0.ok, true);
    assert.equal(res0.stdout, "rule-answered");

    const res1 = await run({ path: "unmatched-call-1", args: ["unmatched-call-1"] }).done;
    assert.equal(res1.ok, true);
    assert.equal(res1.stdout, "one");

    const res2 = await run({ path: "unmatched-call-2", args: ["unmatched-call-2"] }).done;
    assert.equal(res2.ok, true);
    assert.equal(res2.stdout, "two");
  });

  void test(`gates: claimed once; subsequent matching calls fall through (${name})`, async (t) => {
    const { engine, run } = setup(t);
    const gate = engine.respondWhenGated("gated-target", "gated-payload");
    engine.respondWhen("gated-target", "second-rule-payload");

    const call1 = run({ path: "gated-target", args: ["gated-target", "first"] });
    await gate.reached();

    const call2 = run({ path: "gated-target", args: ["gated-target", "second"] });
    const res2 = await call2.done;
    assert.equal(res2.ok, true);
    assert.equal(res2.stdout, "second-rule-payload");

    gate.release();
    const res1 = await call1.done;
    assert.equal(res1.ok, true);
    assert.equal(res1.stdout, "gated-payload");
  });

  void test(`gates: reached() resolves after arrival and release unblocks the call (${name})`, async (t) => {
    const { engine, run } = setup(t);
    const gate = engine.respondWhenGated("hold-me", "released-payload");

    let reached = false;
    const call = run({ path: "hold-me", args: ["api", "hold-me"] });
    await gate.reached();
    reached = true;

    let resolvedEarly = false;
    let released = false;
    void call.done.then(() => {
      resolvedEarly = !released;
    });
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(resolvedEarly, false);
    assert.equal(reached, true);

    released = true;
    gate.release();

    const res = await call.done;
    assert.equal(res.ok, true);
    assert.equal(res.stdout, "released-payload");
  });

  void test(`gates: release before arrival works immediately (${name})`, async (t) => {
    const { engine, run } = setup(t);
    const gate = engine.respondWhenGated("pre-release", "pre-released-payload");
    gate.release();

    const res = await run({ path: "pre-release", args: ["api", "pre-release"] }).done;
    assert.equal(res.ok, true);
    assert.equal(res.stdout, "pre-released-payload");
  });

  void test(`gates: teardown releases held call with its payload (${name})`, async (t) => {
    let donePromise: Promise<RunResult> | undefined;

    await t.test("nested context", async (subT) => {
      const { engine, run } = setup(subT);
      const gate = engine.respondWhenGated("teardown-target", "teardown-payload");
      const { done } = run({ path: "teardown-target", args: ["api", "teardown-target"] });
      donePromise = done;
      await gate.reached();
    });

    const res = await donePromise!;
    assert.equal(res.ok, true);
    assert.equal(res.stdout, "teardown-payload");
  });

  void test(`deny: unmatched mutation bodies fail even with queued payloads (${name})`, async (t) => {
    const { engine, run } = setup(t, { defaultDeny: true });
    engine.respond("{}", "{}", "{}");

    const res = await run({
      endpoint: "graphql",
      body: { query: "mutation { mergePullRequest(input: $input) { clientMutationId } }" },
      args: [
        "api",
        "graphql",
        "-f",
        "query=mutation { mergePullRequest(input: $input) { clientMutationId } }",
      ],
    }).done;
    assert.equal(res.ok, false);
    assert.equal(res.code, 599);
    assert.match(res.stdout, /fake: denied/);
  });

  void test(`deny: explicit and implicit REST writes fail even with queued payloads (${name})`, async (t) => {
    const { engine, run } = setup(t, { defaultDeny: true });
    engine.respond("{}", "{}", "{}", "{}");

    for (const method of ["POST", "PATCH", "PUT", "DELETE"] as const) {
      const res = await run({
        endpoint: "rest",
        method,
        path: "repos/o/r/labels",
        args: ["api", "--method", method, "repos/o/r/labels"],
      }).done;
      assert.equal(res.ok, false);
      assert.equal(res.code, 599);
      assert.match(res.stdout, /fake: denied/);
    }
  });

  void test(`deny: unanswered calls fail under defaultDeny (${name})`, async (t) => {
    const { run } = setup(t, { defaultDeny: true });
    const res = await run({
      endpoint: "rest",
      path: "repos/o/r/pulls",
      args: ["api", "repos/o/r/pulls"],
    }).done;
    assert.equal(res.ok, false);
    assert.equal(res.code, 599);
    assert.match(res.stdout, /fake: denied/);
  });

  void test(`deny: plain REST reads succeed from queue under defaultDeny (${name})`, async (t) => {
    const { engine, run } = setup(t, { defaultDeny: true });
    engine.respond(JSON.stringify({ nameWithOwner: "o/r" }));

    const res = await run({
      endpoint: "rest",
      method: "GET",
      path: "repos/o/r",
      args: ["api", "repos/o/r"],
    }).done;
    assert.equal(res.ok, true);
    assert.match(res.stdout, /nameWithOwner/);
  });

  void test(`deny: REST write with matching rule succeeds (${name})`, async (t) => {
    const { engine, run } = setup(t, { defaultDeny: true });
    engine.respondWhen("requested_reviewers", "{}");

    const res = await run({
      endpoint: "rest",
      method: "DELETE",
      path: "repos/o/r/pulls/1/requested_reviewers",
      args: [
        "api",
        "--method",
        "DELETE",
        "repos/o/r/pulls/1/requested_reviewers",
        "-f",
        "reviewers[]=alice",
      ],
    }).done;
    assert.equal(res.ok, true);
    assert.equal(res.stdout, "{}");
  });

  void test(`idle: waits for unfinished calls and times out as today (${name})`, async (t) => {
    const { engine, run } = setup(t);
    const gate = engine.respondWhenGated("idle-gate", "done");

    const call = run({ path: "idle-gate", args: ["api", "idle-gate"] });
    await gate.reached();

    await assert.rejects(
      async () => {
        await engine.idle(50);
      },
      { message: "Timed out waiting for fake gh to be idle" },
    );

    gate.release();
    await call.done;
    await engine.idle();
  });

  void test(`deny: idle() reports default-deny (${name})`, async (t) => {
    const { engine, run } = setup(t, { defaultDeny: true });
    await run({
      endpoint: "rest",
      method: "POST",
      path: "unregistered/write",
      args: ["api", "--method", "POST", "unregistered/write"],
    }).done;

    await assert.rejects(async () => {
      await engine.idle();
    }, /fake gh \(default-deny\): refused an unregistered REST write/);
  });
}

// HTTP-specific transport capabilities

void test("HTTP transport: { reject: 'network' | 'abort' | 'timeout' } throws typed error", async (t) => {
  const engine = createFakeGitHubEngine();
  const account = fakeAccount();
  const transport = engine.httpTransport({ account });
  const lease = await account.lease();
  t.after(() => engine.dispose());

  engine.respond({ reject: "network" });
  await assert.rejects(
    async () => {
      await transport(lease, { method: "GET", endpoint: "rest", path: "r1", write: false });
    },
    (err: unknown) => err instanceof GitHubNetworkError,
  );

  engine.respond({ reject: "abort" });
  await assert.rejects(
    async () => {
      await transport(lease, { method: "GET", endpoint: "rest", path: "r2", write: false });
    },
    (err: unknown) => err instanceof GitHubAbortError,
  );

  engine.respond({ reject: "timeout" });
  await assert.rejects(
    async () => {
      await transport(lease, { method: "GET", endpoint: "rest", path: "r3", write: false });
    },
    (err: unknown) => err instanceof GitHubTimeoutError,
  );
});

void test("HTTP transport: structured answers with status, headers, and object body", async (t) => {
  const engine = createFakeGitHubEngine();
  const account = fakeAccount();
  const transport = engine.httpTransport({ account });
  const lease = await account.lease();
  t.after(() => engine.dispose());

  engine.respond({
    status: 404,
    headers: { "x-custom": "hello" },
    body: { message: "Not found" },
  });

  const res = await transport(lease, {
    method: "GET",
    endpoint: "rest",
    path: "missing",
    write: false,
  });

  assert.equal(res.status, 404);
  assert.equal(res.headers.get("x-custom"), "hello");
  assert.equal(res.body, JSON.stringify({ message: "Not found" }));
});

void test("HTTP transport: requests() records incoming HTTP requests with generation", async (t) => {
  const engine = createFakeGitHubEngine();
  const account = fakeAccount();
  const transport = engine.httpTransport({ account });
  const lease = await account.lease();
  t.after(() => engine.dispose());

  engine.respond("ok1", "ok2");

  await transport(lease, {
    method: "GET",
    endpoint: "rest",
    path: "repos/o/r/pulls",
    query: { state: "open" },
    write: false,
  });

  await transport(lease, {
    method: "POST",
    endpoint: "graphql",
    path: "",
    body: JSON.stringify({ query: "{ viewer { login } }" }),
    write: false,
  });

  const reqs = engine.requests();
  assert.equal(reqs.length, 2);

  assert.deepEqual(reqs[0], {
    method: "GET",
    endpoint: "rest",
    path: "repos/o/r/pulls",
    query: { state: "open" },
    generation: lease.generation,
    accountKey: account.key(),
    login: "octocat",
    authFingerprint: fingerprint("token_octocat"),
  });

  assert.deepEqual(reqs[1], {
    method: "POST",
    endpoint: "graphql",
    path: "",
    body: { query: "{ viewer { login } }" },
    generation: lease.generation,
    accountKey: account.key(),
    login: "octocat",
    authFingerprint: fingerprint("token_octocat"),
  });
});

void test("fakeAccount: starts signed-in synchronously after ready without calling viewer", async () => {
  const account = fakeAccount({
    login: "alice",
    userId: "U_alice",
    host: "github.enterprise.local",
  });
  await account.ready;

  assert.equal(account.canWrite(), true);
  const state = account.state();
  assert.equal(state.kind, "signed-in");
  if (state.kind === "signed-in") {
    assert.equal(state.principal.login, "alice");
    assert.equal(state.principal.userId, "U_alice");
    assert.equal(state.principal.host, "github.enterprise.local");
  }

  const lease = await account.lease();
  assert.equal(lease.writable, true);
  assert.equal(lease.kind, "current");
});

void test("fakeAccount: switchTo changes gh only; a TTL re-read rotates the same user's token and keeps the pinned identity", async () => {
  const account = fakeAccount();
  await account.ready;

  const initialLease = await account.lease();
  const initialGen = account.generation();

  // gh auth switch to bob: the identity is pinned to octocat's gh account.
  account.switchTo("token_bob", { id: "U_bob", login: "bob" });
  account.advance(60_000);
  const sameUser = await account.lease();
  assert.equal(sameUser.principal?.login, "octocat");
  assert.equal(sameUser.generation, initialGen);

  // octocat's gh token rotates: same generation, new token.
  account.switchTo("token_octocat_2", { id: "U_octocat", login: "octocat" });
  account.advance(60_000);
  const rotated = await account.lease();
  assert.equal(rotated.generation, initialGen);
  assert.equal(account.isCurrent(initialLease), true);
  assert.equal(rotated.authorize("https://api.github.com/graphql"), "token_octocat_2");
});

void test("fakeAccount: switchUser changes the identity (gh switch, then useGh)", async () => {
  const account = fakeAccount();
  await account.ready;
  const initialLease = await account.lease();

  await account.switchUser("token_bob", { id: "U_bob", login: "bob" });

  const newLease = await account.lease();
  assert.ok(newLease.generation > initialLease.generation);
  assert.equal(account.isCurrent(initialLease), false);
  assert.equal(newLease.principal?.login, "bob");
  assert.equal(newLease.authorize("https://api.github.com/graphql"), "token_bob");
});

void test("fakeAccount: legacyAuto boots unconfirmed from gh's active account", async () => {
  const account = fakeAccount({ legacyAuto: true });
  await account.ready;
  assert.equal(account.state().kind, "signed-in");
  assert.equal(account.confirmed(), false);
  assert.deepEqual(
    account.identities().map((i) => [i.login, i.source, i.confirmed]),
    [["octocat", "gh", false]],
  );
});

void test("dispatch validation: fake httpTransport and fetchGitHubTransport agree on rejection rules", async (t) => {
  const engine = createFakeGitHubEngine();
  const account = fakeAccount();
  const httpFake = engine.httpTransport({ account });
  const realTransport = fetchGitHubTransport({
    isCurrent: (l) => account.isCurrent(l),
    fetch: async () => new Response("ok", { status: 200 }),
    version: "0.2.0",
  });
  t.after(() => engine.dispose());

  const currentLease = await account.lease();

  // 1. Non-writable lease cannot send writes
  const nonWritableLease: Lease = {
    ...currentLease,
    writable: false,
  };
  const writeReq: GitHubRequest = {
    method: "POST",
    endpoint: "rest",
    path: "repos/o/r/issues",
    write: true,
  };

  await assert.rejects(async () => httpFake(nonWritableLease, writeReq), AccountNotWritableError);
  await assert.rejects(
    async () => realTransport(nonWritableLease, writeReq),
    AccountNotWritableError,
  );

  // 2. Candidate lease cannot send non-viewerOnly requests
  const candidateLease: Lease = {
    ...currentLease,
    kind: "candidate",
  };
  const regularReq: GitHubRequest = {
    method: "GET",
    endpoint: "rest",
    path: "repos/o/r",
    write: false,
    viewerOnly: false,
  };

  await assert.rejects(
    async () => httpFake(candidateLease, regularReq),
    /Candidate lease may only send viewerOnly requests/,
  );
  await assert.rejects(
    async () => realTransport(candidateLease, regularReq),
    /Candidate lease may only send viewerOnly requests/,
  );

  // 3. Stale lease throws AccountChangedError
  const staleLease: Lease = {
    ...currentLease,
    generation: currentLease.generation + 999,
  };

  await assert.rejects(async () => httpFake(staleLease, regularReq), AccountChangedError);
  await assert.rejects(async () => realTransport(staleLease, regularReq), AccountChangedError);

  // 4. Another account's lease throws AccountChangedError, at the same generation
  const foreignLease: Lease = {
    ...currentLease,
    accountKey: "another-account",
  };

  await assert.rejects(async () => httpFake(foreignLease, regularReq), AccountChangedError);
  await assert.rejects(async () => realTransport(foreignLease, regularReq), AccountChangedError);
});

void test("fakeGitHub: returns http transport wired to engine and account", async (t) => {
  const fake = fakeGitHub(t);
  assert.ok(fake.github);
  assert.ok(fake.engine);
  assert.ok(fake.account);
  assert.ok(fake.http);

  fake.respond("http-response");
  const lease = await fake.account.lease();
  const httpRes = await fake.http(lease, {
    method: "GET",
    endpoint: "rest",
    path: "test-call-http",
    write: false,
  });
  assert.equal(httpRes.body, "http-response");
  assert.equal(fake.requests().length, 1);
});

const twoIdentityEngine = async (t: TestContext) => {
  const engine = createFakeGitHubEngine();
  t.after(() => engine.dispose());
  const octocat = engine.fakeAccount({ others: [{ login: "hubot", userId: "U_hubot" }] });
  await octocat.ready;
  const hubot = octocat.pinned("U_hubot");
  await hubot.ready;
  const send = async (account: Account, path: string) =>
    engine.httpTransport({ account })(await account.lease(), {
      method: "GET",
      endpoint: "rest",
      path,
      write: false,
    });
  return { engine, octocat, hubot, send };
};

void test("the engine records which identity sent each request", async (t) => {
  const { engine, octocat, hubot, send } = await twoIdentityEngine(t);

  await send(octocat, "repos/o/r/one");
  await send(hubot, "repos/o/r/two");

  const recorded = engine.requests().map((r) => ({
    path: r.path,
    accountKey: r.accountKey,
    login: r.login,
    authFingerprint: r.authFingerprint,
  }));
  assert.deepEqual(recorded, [
    {
      path: "repos/o/r/one",
      accountKey: octocat.key(),
      login: "octocat",
      authFingerprint: fingerprint("token_octocat"),
    },
    {
      path: "repos/o/r/two",
      accountKey: hubot.key(),
      login: "hubot",
      authFingerprint: fingerprint("token_hubot"),
    },
  ]);
});

void test("an as-rule answers only that identity", async (t) => {
  const { engine, octocat, hubot, send } = await twoIdentityEngine(t);
  engine.respondWhen("repos/o/r", "for hubot", { as: "hubot" });
  engine.respondAlways("repos/o/r/always", "always hubot", { as: "hubot" });
  const gate = engine.respondWhenGated("repos/o/r/gated", "gated hubot", { as: "hubot" });

  // octocat's call skips the rule without consuming it.
  assert.equal((await send(octocat, "repos/o/r/x")).body, "{}");
  assert.equal((await send(hubot, "repos/o/r/x")).body, "for hubot");
  assert.equal((await send(octocat, "repos/o/r/always")).body, "{}");
  assert.equal((await send(hubot, "repos/o/r/always")).body, "always hubot");
  assert.equal((await send(octocat, "repos/o/r/gated")).body, "{}");
  const held = send(hubot, "repos/o/r/gated");
  await gate.reached();
  gate.release();
  assert.equal((await held).body, "gated hubot");
});

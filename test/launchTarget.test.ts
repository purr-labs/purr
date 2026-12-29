import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { writeFileSync } from "node:fs";
import { join } from "node:path";

import { tmpDir } from "./helpers/tmp.ts";
import { builtLocator } from "./helpers/builtKeys.ts";
import { fakeGitHub, type FakeGitHub } from "./helpers/fakeGitHub.ts";
import { heldAccount, hostWithPr1, launched, ownDirectories } from "./helpers/launchedWeb.ts";
import { eventually } from "./helpers/multiAccountServer.ts";
import { rawPrResponse } from "./helpers/rawPrFixture.ts";
import type { BootPayload } from "@purr/api-types";
import { formatLaunchLine } from "../src/cliLines.ts";
import { HostsClosedError } from "../src/hostSlots.ts";
import { githubServer, slotOf } from "../src/hostSource.ts";
import { builtInProviders } from "../src/launch.ts";
import { resolveLaunchTarget } from "../src/launchTarget.ts";
import { OwnedElsewhereError } from "../src/prOwners.ts";
import { localLocator } from "../src/providers/localLocator.ts";
import { sessionsOf } from "../src/server.ts";
import type { PrRef } from "@purr/github-refs";
import { SubjectNotFoundError } from "../src/githubErrors.ts";
import { PROVIDER_COLUMNS } from "../src/providers/capabilities.ts";

const GITHUB = { origin: "https://github.com", capabilities: PROVIDER_COLUMNS.github };

void test("resolveLaunchTarget: no argument inside a clone on a branch without a PR returns null", async (t) => {
  const root = tmpDir(t, "launch-target-no-arg-");
  execFileSync("git", ["init", "-q", root]);
  execFileSync("git", ["-C", root, "config", "user.name", "test"]);
  execFileSync("git", ["-C", root, "config", "user.email", "test@test"]);
  writeFileSync(join(root, "file.txt"), "hello\n");
  execFileSync("git", ["-C", root, "add", "file.txt"]);
  execFileSync("git", ["-C", root, "commit", "-qm", "initial"]);
  execFileSync("git", ["-C", root, "checkout", "-qb", "no-pr-branch"]);

  const prevCwd = process.cwd();
  process.chdir(root);
  t.after(() => process.chdir(prevCwd));

  const origGhRepo = process.env.GH_REPO;
  process.env.GH_REPO = "octo/smoke";
  t.after(() => {
    if (origGhRepo === undefined) delete process.env.GH_REPO;
    else process.env.GH_REPO = origGhRepo;
  });

  const gh = fakeGitHub(t);
  // No PR for current branch throws SubjectNotFoundError on pullRequest()
  gh.respondAlways("pullRequest", {
    status: 404,
    body: { message: "Not Found", errors: [{ type: "NOT_FOUND" }] },
  });

  const resolved = await resolveLaunchTarget(gh.github, undefined, GITHUB);
  assert.equal(resolved, null, "inferred branch without PR must resolve to null");
});

void test("resolveLaunchTarget: explicit number target with no PR throws", async (t) => {
  const root = tmpDir(t, "launch-target-num-no-pr-");
  execFileSync("git", ["init", "-q", root]);
  execFileSync("git", ["-C", root, "config", "user.name", "test"]);
  execFileSync("git", ["-C", root, "config", "user.email", "test@test"]);
  writeFileSync(join(root, "file.txt"), "hello\n");
  execFileSync("git", ["-C", root, "add", "file.txt"]);
  execFileSync("git", ["-C", root, "commit", "-qm", "initial"]);

  const prevCwd = process.cwd();
  process.chdir(root);
  t.after(() => process.chdir(prevCwd));

  const origGhRepo = process.env.GH_REPO;
  process.env.GH_REPO = "octo/smoke";
  t.after(() => {
    if (origGhRepo === undefined) delete process.env.GH_REPO;
    else process.env.GH_REPO = origGhRepo;
  });

  const gh = fakeGitHub(t);
  gh.respondAlways(
    "nameWithOwner",
    JSON.stringify({ data: { repository: { nameWithOwner: "octo/smoke" } } }),
  );
  gh.respondAlways("PurrPullRequest", {
    status: 404,
    body: { message: "Not Found" },
  });

  await assert.rejects(
    resolveLaunchTarget(gh.github, "999", GITHUB),
    (err: unknown) =>
      err instanceof SubjectNotFoundError ||
      (err instanceof Error && /not found/i.test(err.message)),
  );
});

void test("resolveLaunchTarget: explicit branch target with no PR throws", async (t) => {
  const root = tmpDir(t, "launch-target-branch-no-pr-");
  execFileSync("git", ["init", "-q", root]);
  execFileSync("git", ["-C", root, "config", "user.name", "test"]);
  execFileSync("git", ["-C", root, "config", "user.email", "test@test"]);
  writeFileSync(join(root, "file.txt"), "hello\n");
  execFileSync("git", ["-C", root, "add", "file.txt"]);
  execFileSync("git", ["-C", root, "commit", "-qm", "initial"]);

  const prevCwd = process.cwd();
  process.chdir(root);
  t.after(() => process.chdir(prevCwd));

  const origGhRepo = process.env.GH_REPO;
  process.env.GH_REPO = "octo/smoke";
  t.after(() => {
    if (origGhRepo === undefined) delete process.env.GH_REPO;
    else process.env.GH_REPO = origGhRepo;
  });

  const gh = fakeGitHub(t);
  gh.respondAlways(
    "nameWithOwner",
    JSON.stringify({ data: { repository: { nameWithOwner: "octo/smoke" } } }),
  );
  gh.respondAlways("pullRequest", {
    status: 404,
    body: { message: "no pull requests found for branch 'feature-without-pr'" },
  });

  await assert.rejects(
    resolveLaunchTarget(gh.github, "feature-without-pr", GITHUB),
    (err: unknown) =>
      err instanceof SubjectNotFoundError ||
      (err instanceof Error && /no pull requests found/i.test(err.message)),
  );
});

void test("resolveLaunchTarget: bare number outside a clone throws cannot resolve message", async (t) => {
  const nonCloneDir = tmpDir(t, "launch-target-outside-clone-");

  const prevCwd = process.cwd();
  process.chdir(nonCloneDir);
  t.after(() => process.chdir(prevCwd));

  const gh = fakeGitHub(t);

  await assert.rejects(
    resolveLaunchTarget(gh.github, "123", GITHUB),
    /cannot resolve "123" — pass a PR URL or owner\/repo#N, or run inside a clone/,
  );
});

void test("resolveLaunchTarget: PR URL resolves anywhere without clone", async (t) => {
  const nonCloneDir = tmpDir(t, "launch-target-url-");

  const prevCwd = process.cwd();
  process.chdir(nonCloneDir);
  t.after(() => process.chdir(prevCwd));

  const gh = fakeGitHub(t);

  const res = await resolveLaunchTarget(gh.github, "https://github.com/octo/smoke/pull/42", GITHUB);
  assert.deepEqual(res, { owner: "octo", repo: "smoke", number: 42 });
});

/** A git clone of octo/smoke as the cwd, for the in-clone paths. */
const insideClone = (t: TestContext, name: string): void => {
  const root = tmpDir(t, name);
  execFileSync("git", ["init", "-q", root]);
  execFileSync("git", ["-C", root, "config", "user.name", "test"]);
  execFileSync("git", ["-C", root, "config", "user.email", "test@test"]);
  writeFileSync(join(root, "file.txt"), "hello\n");
  execFileSync("git", ["-C", root, "add", "file.txt"]);
  execFileSync("git", ["-C", root, "commit", "-qm", "initial"]);
  const prevCwd = process.cwd();
  process.chdir(root);
  t.after(() => process.chdir(prevCwd));
  const origGhRepo = process.env.GH_REPO;
  process.env.GH_REPO = "octo/smoke";
  t.after(() => {
    if (origGhRepo === undefined) delete process.env.GH_REPO;
    else process.env.GH_REPO = origGhRepo;
  });
};

void test("resolveLaunchTarget: an Enterprise PR URL on :8443 opens outside a clone", async (t) => {
  const prevCwd = process.cwd();
  process.chdir(tmpDir(t, "launch-target-ghe-url-"));
  t.after(() => process.chdir(prevCwd));
  const gh = fakeGitHub(t, { host: "ghe.example:8443" });
  const res = await resolveLaunchTarget(gh.github, "https://ghe.example:8443/o/r/pull/1", {
    origin: "https://ghe.example:8443",
    capabilities: GITHUB.capabilities,
  });
  assert.deepEqual(res, { owner: "o", repo: "r", number: 1 });
});

void test("resolveLaunchTarget: a URL that is not a PR on the origin is refused as such, even outside a clone", async (t) => {
  const prevCwd = process.cwd();
  process.chdir(tmpDir(t, "launch-target-foreign-outside-"));
  t.after(() => process.chdir(prevCwd));
  const gh = fakeGitHub(t);
  await assert.rejects(
    resolveLaunchTarget(gh.github, "https://ghe.example/o/r/pull/1", GITHUB),
    /the PR URL given is not a pull request on https:\/\/github\.com/,
  );
});

void test("resolveLaunchTarget: inside a clone, a credential-bearing or foreign PR URL is refused with no branch query", async (t) => {
  insideClone(t, "launch-target-foreign-in-clone-");
  const gh = fakeGitHub(t);
  gh.respondAlways(
    "nameWithOwner",
    JSON.stringify({ data: { repository: { nameWithOwner: "octo/smoke" } } }),
  );
  for (const url of [
    "https://user:PURR-SECRET-PW@github.com/octo/smoke/pull/1",
    "https://alice@example.test:secret@host.test/o/r",
    "https://u:secret@host.test/private report",
    "repo://host/path",
    "https:///github.com/octo/smoke/pull/4",
    "magnet:?xt=urn:btih:c12fe1c06bba254a9dc9f519b335aa7c1367a88a",
    "https://ghe.example:8443/octo/smoke/pull/1",
    "http://github.com/octo/smoke/pull/1",
    "HTTPS://ghe.example/octo/smoke/pull/1",
    "https:/private.example/o/r/pull/7",
    "mailto:team@example.test?subject=private",
    "javascript:alert(1)",
  ]) {
    await assert.rejects(resolveLaunchTarget(gh.github, url, GITHUB), (err: unknown) => {
      assert.ok(err instanceof Error);
      assert.match(err.message, /is not a pull request on/, url);
      assert.doesNotMatch(err.message, /PURR-SECRET-PW|secret|host\.test/, url);
      return true;
    });
    // github.pullRequest refuses it too, should anything reach it: never a branch lookup.
    await assert.rejects(
      gh.github.pullRequest(url, { capabilities: PROVIDER_COLUMNS.github }),
      /is not a pull request on/,
    );
  }
  assert.deepEqual(
    gh.requests().filter((r) => JSON.stringify(r.body ?? "").includes("PullRequestForBranch")),
    [],
  );
});

void test("resolveLaunchTarget: inside a clone, owner:branch still resolves through the branch lookup", async (t) => {
  insideClone(t, "launch-target-owner-branch-");
  const gh = fakeGitHub(t);
  gh.respondAlways(
    "nameWithOwner",
    JSON.stringify({ data: { repository: { nameWithOwner: "octo/smoke" } } }),
  );
  gh.respondAlways(
    "PullRequestForBranch",
    JSON.stringify({
      data: {
        repository: {
          defaultBranchRef: { name: "main" },
          pullRequests: {
            nodes: [
              {
                number: 77,
                state: "OPEN",
                headRefName: "feature",
                isCrossRepository: true,
                headRepositoryOwner: { login: "fork-owner" },
              },
            ],
          },
        },
      },
    }),
  );
  gh.respondAlways("PurrPullRequest", rawPrResponse({ number: 77 }));
  const res = await resolveLaunchTarget(gh.github, "fork-owner:feature", GITHUB);
  assert.deepEqual(res, { owner: "octo", repo: "smoke", number: 77 });
});

const PR_1 = { owner: "octo", repo: "smoke", number: 1 };

void test("a launch on a locator is the server's dispatcher's: no lookup, and its refusal is the page's to tell", async (t) => {
  ownDirectories(t);
  const gh = hostWithPr1(t, "github.com");
  const lookups = t.mock.method(gh.github, "pullRequest").mock;
  const cases = [
    {
      target: builtLocator("github.com", PR_1),
      locator: builtLocator("github.com", PR_1),
      opens: [PR_1],
    },
    { target: "nobody:local:sandbox#1", locator: undefined, opens: [] },
  ];
  for (const { target, locator, opens } of cases) {
    const openedRefs: PrRef[] = [];
    const openFn = (ref: PrRef): never => {
      openedRefs.push(ref);
      throw new Error("no session here");
    };
    const { address, opened, close } = await launched(t, {
      servers: [slotOf({ ...ofFake(gh), openFn })],
      asked: { target },
    });
    assert.deepEqual(await opened, { kind: "none" });
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- test-side trust boundary for the server's own JSON
    const boot = (await (await fetch(`${address}/api/boot`)).json()) as BootPayload;
    assert.equal(boot.initialPr?.locator, locator);
    assert.equal(boot.launchError?.target, locator === undefined ? target : undefined);
    await eventually(() => openedRefs.length >= opens.length, "the launch's PR is opened");
    await close();
    assert.deepEqual(openedRefs, opens, target);
  }
  assert.equal(lookups.callCount(), 0);
});

/** What an engine is given of `gh`. */
const ofFake = ({ github, connectivity, account, identities }: FakeGitHub) => ({
  github,
  connectivity,
  account,
  identities,
});

void test("the launch's PR is open as its window is, named as GitHub spells it", async (t) => {
  ownDirectories(t);
  const gh = hostWithPr1(t, "github.com");
  const { server, opened } = await launched(t, {
    servers: [githubServer("github.com", () => gh)],
    asked: { target: "https://github.com/Octo/Smoke/pull/1" },
  });
  const outcome = await opened;
  assert.ok(outcome.kind === "opened");
  const { title, ...rest } = outcome;
  assert.deepEqual(rest, { kind: "opened", ref: PR_1, host: "github.com" });
  assert.equal(formatLaunchLine(outcome), `purr — octo/smoke#1: ${title}`);
  assert.ok(title.length > 0);
  assert.deepEqual(sessionsOf(server)?.openRefs(), [PR_1]);
});

void test("a launch on a local change waits as one with no target does, and names it as shown", async (t) => {
  ownDirectories(t);
  const account = heldAccount();
  const gh = fakeGitHub(t, account.options);
  const providers = builtInProviders();
  const demo = providers.get("demo");
  const [offer] = (await demo?.offers?.()) ?? [];
  const target = offer && localLocator({ ...offer, provider: "demo" });
  assert.ok(target);
  const { address, opened } = await launched(t, {
    servers: [githubServer("github.com", () => gh)],
    asked: { target },
    providers,
  });
  let settled = false;
  void opened.then(() => (settled = true));
  await account.asked;
  assert.equal((await fetch(`${address}/api/ui-state`)).status, 200);
  assert.equal(settled, false);
  account.settle();
  const outcome = await opened;
  assert.ok(outcome.kind === "local");
  assert.match(outcome.name, /^demo\/[\w-]+#1$/);
  assert.equal(formatLaunchLine(outcome), `purr — ${outcome.name}: ${outcome.title}`);
});

void test("a PR another purr has open is refused to the terminal, and its tab still opens", async (t) => {
  ownDirectories(t);
  const gh = hostWithPr1(t, "github.com");
  const elsewhere = new OwnedElsewhereError(null);
  const { address, opened } = await launched(t, {
    servers: [
      slotOf({
        ...ofFake(gh),
        openFn: () => {
          throw elsewhere;
        },
      }),
    ],
    asked: { target: "octo/smoke#1" },
  });
  const outcome = await opened;
  assert.deepEqual(outcome, { kind: "refused", error: elsewhere.message });
  assert.equal(formatLaunchLine(outcome), `purr — ${elsewhere.message}`);
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- test-side trust boundary for the server's own JSON
  const boot = (await (await fetch(`${address}/api/boot`)).json()) as BootPayload;
  assert.equal(boot.initialPr?.locator, builtLocator("github.com", PR_1));
});

/** A GitHub whose lookup of the branch `feature` waits for `answer`, and the launch on it. */
const launchedOnBranch = async (t: TestContext) => {
  ownDirectories(t);
  insideClone(t, "launch-target-late-");
  const gh = hostWithPr1(t, "github.com");
  gh.respondAlways(
    "nameWithOwner",
    JSON.stringify({ data: { repository: { nameWithOwner: "octo/smoke" } } }),
  );
  const lookups: PromiseWithResolvers<number>[] = [];
  const pullRequest = gh.github.pullRequest;
  t.mock.method(gh.github, "pullRequest", async (...args: Parameters<typeof pullRequest>) => {
    if (args[0] !== "feature") return await pullRequest(...args);
    const lookup = Promise.withResolvers<number>();
    lookups.push(lookup);
    return { pr: { number: await lookup.promise } };
  });
  const web = await launched(t, {
    servers: [githubServer("github.com", () => gh)],
    asked: { target: "feature" },
  });
  await eventually(() => lookups.length === 1, "the branch being looked up");
  return { gh, web, lookups };
};

void test("a page that asks before the launch's target is known waits, and is told of it", async (t) => {
  const { web, lookups } = await launchedOnBranch(t);
  let told = false;
  const booting = fetch(`${web.address}/api/boot`).then((res) => {
    told = true;
    return res.json();
  });
  // Another answer that waits for the same server is out: only the launch is waited for now.
  assert.equal((await fetch(`${web.address}/api/auth`)).status, 200);
  assert.equal(told, false);
  lookups[0]?.resolve(1);
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- test-side trust boundary for the server's own JSON
  const boot = (await booting) as BootPayload;
  assert.equal(boot.initialPr?.locator, builtLocator("github.com", PR_1));
  assert.equal((await web.opened).kind, "opened");
});

void test("signing out while the launch's target is looked up keeps it, and purr running", async (t) => {
  const { gh, web, lookups } = await launchedOnBranch(t);
  await gh.account.signOut();
  lookups[0]?.reject(new Error("Bad credentials"));
  assert.deepEqual(await web.opened, { kind: "sign-in", host: "github.com" });
  await gh.account.useGh(null);
  await eventually(() => lookups.length === 2, "the branch being looked up again");
  lookups[1]?.resolve(1);
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- test-side trust boundary for the server's own JSON
  const boot = (await (await fetch(`${web.address}/api/boot`)).json()) as BootPayload;
  assert.equal(boot.initialPr?.locator, builtLocator("github.com", PR_1));
});

void test("switching accounts while the launch's target is looked up asks again as the new one", async (t) => {
  const { gh, web, lookups } = await launchedOnBranch(t);
  await gh.account.switchUser("gho_hubot", { id: "U_hubot", login: "hubot" });
  lookups[0]?.reject(new Error("Not Found"));
  await eventually(() => lookups.length === 2, "the branch being looked up again");
  lookups[1]?.reject(new Error("no pull requests found for branch 'feature'"));
  await assert.rejects(web.opened, /no pull requests found for branch 'feature'/);
});

void test("an account that changes while the launch's PR is opened leaves purr running, and its tab the PR", async (t) => {
  ownDirectories(t);
  const gh = hostWithPr1(t, "github.com");
  const opening = Promise.withResolvers<void>();
  const answer = Promise.withResolvers<never>();
  const { address, opened } = await launched(t, {
    servers: [
      slotOf({
        ...ofFake(gh),
        openFn: () => {
          opening.resolve();
          return answer.promise;
        },
      }),
    ],
    asked: { target: "octo/smoke#1" },
  });
  await opening.promise;
  await gh.account.switchUser("gho_hubot", { id: "U_hubot", login: "hubot" });
  answer.reject(new Error("Bad credentials"));
  assert.deepEqual(await opened, { kind: "none" });
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- test-side trust boundary for the server's own JSON
  const boot = (await (await fetch(`${address}/api/boot`)).json()) as BootPayload;
  assert.equal(boot.initialPr?.locator, builtLocator("github.com", PR_1));
});

void test("a page that opened the launch's PR before the launch did keeps its session", async (t) => {
  const { web, lookups } = await launchedOnBranch(t);
  const chosen = `${web.address}/api/pr/${encodeURIComponent(builtLocator("github.com", PR_1))}`;
  assert.equal((await fetch(`${chosen}/session`)).status, 200);
  const sessions = sessionsOf(web.server);
  const before = sessions?.peek?.(PR_1);
  assert.ok(before);
  lookups[0]?.resolve(1);
  assert.equal((await web.opened).kind, "opened");
  assert.equal(sessions?.peek?.(PR_1), before, "the same session, not opened again");
});

void test("purr closing ends the wait for its launch, whatever it waits for", async (t) => {
  const { web } = await launchedOnBranch(t);
  await web.close();
  await assert.rejects(web.opened, HostsClosedError);

  ownDirectories(t);
  const unread = fakeGitHub(t, {
    fingerprintKnown: false,
    fetchViewer: () => new Promise(() => {}),
  });
  const loading = await launched(t, { servers: [githubServer("github.com", () => unread)] });
  await loading.close();
  await assert.rejects(loading.opened, HostsClosedError);
});

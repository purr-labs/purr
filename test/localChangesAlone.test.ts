// A local provider's changes, served with no server, engine or account: `createLocalChanges` over
// the services a process has one of. The dispatch it is given fails the test if anything asks it
// for a GitHub host.

import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { existsSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { join } from "node:path";
import {
  newOperationId,
  type MarkBatchResponse,
  type OperationStatus,
  type ReviewPayload,
  type SessionPayload,
  type SubmitResult,
} from "@purr/api-types";
import { createAiConversations } from "../src/ai/conversations.ts";
import { createChangeConversations } from "../src/changeConversations.ts";
import { createArtifactService } from "../src/artifacts/service.ts";
import { createDisposerScope } from "../src/cache.ts";
import { createChangeOperations } from "../src/changeOperations.ts";
import { CHANGE_ROUTES, matchChangeRoute } from "../src/changeRoutes.ts";
import { createChangeServices } from "../src/changeServices.ts";
import { EventBroker } from "../src/events.ts";
import { HighlightService } from "../src/highlightService.ts";
import { createHighlightSides } from "../src/highlightSides.ts";
import { createLocalChanges, type LocalChanges } from "../src/localChanges.ts";
import { MoveService } from "../src/moveService.ts";
import { createPrOwners } from "../src/prOwners.ts";
import {
  changeKey,
  createChangeDispatch,
  type LocalChangeId,
  type LocalProviders,
} from "../src/providers/dispatch.ts";
import { localChangeCachesDir, localOriginDir } from "../src/providers/local/namespace.ts";
import { publishLocalChange } from "../src/providers/local/state.ts";
import { builderGit } from "./helpers/fixtureGit.ts";
import {
  createLocalProvider,
  LOCAL_TEST_COLUMN,
  localRegistration,
  TEST_PROVIDER,
} from "./helpers/localProvider.ts";
import { withEnv } from "./helpers/env.ts";
import { tmpDir } from "./helpers/tmp.ts";

const NAME = "alone";
const LOCATOR = `${TEST_PROVIDER}:local:${NAME}#1`;
/** When the given clock stands, for what an answer dates by it. */
const NOW = Date.parse("2026-12-27T10:00:00Z");

/** The test provider with change 1 of `NAME` (`a.ts`, one line changed), which it offers. */
const providersOf = (): LocalProviders => {
  const dir = localOriginDir(TEST_PROVIDER, NAME);
  builderGit("init", "-q", "-b", "main", dir);
  writeFileSync(join(dir, "a.ts"), "export const a = 1;\n");
  builderGit("-C", dir, "add", "a.ts");
  builderGit("-C", dir, "commit", "-q", "-m", "base");
  builderGit("-C", dir, "checkout", "-q", "-b", "feature");
  writeFileSync(join(dir, "a.ts"), "export const a = 2;\n");
  builderGit("-C", dir, "commit", "-q", "-am", "change a");
  const provider = createLocalProvider({
    repo: dir,
    name: NAME,
    viewer: "me",
    now: () => "2026-12-01T00:00:00Z",
    // Merging is offered by its column, and served by no local route.
    capabilities: { ...LOCAL_TEST_COLUMN, batchedReview: true, merge: true },
  });
  const seed = {
    number: 1,
    title: "Local change",
    body: "",
    author: "someone",
    baseBranch: "main",
    headBranch: "feature",
  };
  const registration = localRegistration(provider, { [NAME]: [seed] });
  return new Map([
    [
      TEST_PROVIDER,
      {
        ...registration,
        label: "Test",
        offers: async () => [{ name: NAME, number: 1, title: seed.title, tour: false }],
      },
    ],
  ]);
};

/** The local changes alone, their one change, and `ask`, which sends a request to its route. */
const alone = async (t: TestContext) => {
  withEnv(t, {
    PURR_STATE_DIR: tmpDir(t, "purr-local-alone-state-"),
    PURR_CACHE_DIR: tmpDir(t, "purr-local-alone-cache-"),
  });
  const scope = createDisposerScope();
  t.after(() => scope.dispose());
  const owners = createPrOwners();
  t.after(() => owners.closeAll());
  const events = new EventBroker();
  t.after(() => events.close());
  const providers = providersOf();
  const dispatch = createChangeDispatch({
    providers,
    hosts: new Set(),
  });
  const highlight = new HighlightService({ scope, poolSize: 1 });
  t.after(() => highlight.stop());
  const moves = new MoveService({ scope });
  t.after(() => moves.terminate());
  const services = createChangeServices({
    moves,
    highlight,
    highlightSides: createHighlightSides(highlight, undefined, { scope }),
    artifacts: createArtifactService({ scope }),
    insightFor: () => assert.fail("a package was looked up"),
    scope,
  });
  const operations = createChangeOperations({
    owners,
    scope,
    unresolved: (ledger) => local.needsRecovery(ledger),
  });
  const make = (): LocalChanges =>
    createLocalChanges({
      providers,
      dispatch,
      services,
      conversations: createChangeConversations(
        createAiConversations({ features: [], provider: () => null }),
      ),
      owners,
      operations,
      events,
      scope,
      now: () => NOW,
    });
  const local = make();
  const named = await dispatch.resolveLocator(LOCATOR);
  assert.ok("id" in named && named.id.kind === "local");
  const id: LocalChangeId = named.id;

  /** Set, the change is asked as one its provider does not serve now. */
  const served = { now: true };
  const server = createServer((req, res) => {
    const url = new URL(req.url ?? "", "http://purr");
    const tail = url.pathname.slice(1);
    const routed = matchChangeRoute(req.method, tail, providers);
    assert.ok(routed, `${req.method} ${tail} is no route`);
    const request = { req, res, url, tail };
    void (
      served.now ? local.serve(request, routed, id) : local.serveUnserved(request, routed, id)
    ).catch((error: unknown) => {
      res.writeHead(500).end(String(error));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const address = server.address();
  assert.ok(typeof address === "object" && address !== null);
  const ask = async <T>(method: string, tail: string, body?: unknown): Promise<T> => {
    const res = await fetch(`http://127.0.0.1:${address.port}/${tail}`, {
      method,
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    const text = await res.text();
    assert.equal(res.status, 200, `${method} ${tail}: ${text}`);
    // oxlint-disable-next-line no-unsafe-type-assertion -- the route's payload, as the client reads it
    return JSON.parse(text) as T;
  };
  return { local, make, owners, events, id, served, ask };
};

void test("a local change is read, marked, commented on and submitted with no account", async (t) => {
  const { events, id, ask } = await alone(t);
  const told: string[] = [];
  t.mock.method(events, "publishReviewChanged", (change: typeof id) => {
    told.push(changeKey(change));
  });

  const session = await ask<SessionPayload>("GET", "session");
  assert.equal(session.ref.locator, LOCATOR);
  assert.equal(session.ref.needsAccount, false);
  assert.equal(session.connection, null);

  const marked = await ask<MarkBatchResponse>("POST", "marks", {
    expectedBase: session.base,
    expectedHead: session.head,
    path: "a.ts",
    side: "RIGHT",
    start: 1,
    end: 1,
    on: true,
    mode: "shown",
  });
  assert.equal(marked.epoch, session.stamp.epoch);
  assert.ok(marked.committed > session.stamp.revision, "the mark was committed");

  const commented = await ask<ReviewPayload>("POST", "review/comments", {
    path: "a.ts",
    subjectType: "FILE",
    body: "a note",
  });
  assert.ok(commented.pending !== null, "it joined a pending review");
  assert.deepEqual(
    commented.threads.map((thread) => thread.comments.map((comment) => comment.body)),
    [["a note"]],
  );
  assert.deepEqual(told.splice(0), [LOCATOR], "other tabs are told once");

  const submitted = await ask<SubmitResult>("POST", "review/submit", { event: "APPROVE" });
  assert.equal(submitted.state, "APPROVED");
  assert.deepEqual(told, [LOCATOR]);
  assert.equal((await ask<ReviewPayload>("GET", "review")).pending, null);
});

void test("a write's outcome is answered under its id, once its change was let go and while it is not served", async (t) => {
  const { owners, id, served, ask } = await alone(t);
  const { stamp } = await ask<SessionPayload>("GET", "session");
  const op = newOperationId();
  const under = `op=${op}&epoch=${stamp.epoch}`;
  const reply = { path: "a.ts", subjectType: "FILE", body: "once" };
  await ask("POST", `review/comments?${under}`, reply);

  // Sent again under its id, it is answered from the record and not run again.
  const again = await ask<{ duplicate?: boolean }>("POST", `review/comments?${under}`, reply);
  assert.equal(again.duplicate, true);
  assert.equal((await ask<ReviewPayload>("GET", "review")).threads.length, 1);

  const lookup = `review/ops/${op}?epoch=${stamp.epoch}`;
  assert.equal((await ask<OperationStatus>("GET", lookup)).status, "committed");
  await owners.release(changeKey(id));
  assert.equal((await ask<OperationStatus>("GET", lookup)).status, "committed", "let go");
  served.now = false;
  assert.equal((await ask<OperationStatus>("GET", lookup)).status, "committed", "not served");
  assert.equal(owners.getChange(id), undefined, "a lookup acquires nothing");
});

void test("a local change is described by what its routes serve, its tab and its offer by its session and provider", async (t) => {
  const { local, id } = await alone(t);
  const described = local.describe(id);
  assert.equal(described.needsAccount, false);
  assert.equal(described.providerName, "Test");
  assert.equal(described.capabilities.batchedReview, true);
  // In its column, but no local route serves a merge.
  assert.equal(CHANGE_ROUTES["GET merge"].needs[0], "merge");
  assert.equal(described.capabilities.merge, false);
  assert.equal(local.describe(id), described, "worked out once per provider");

  const identity = await local.identity(id);
  assert.deepEqual(
    [identity.title, identity.state, identity.asOf],
    ["Local change", "OPEN", new Date(NOW).toISOString()],
  );
  const activity = await local.activity(id);
  assert.deepEqual([activity.headOid, activity.checksOverall], [identity.headRefOid, "none"]);
  assert.deepEqual(
    (await local.offers()).map(({ ref, title }) => [ref.locator, ref.providerName, title]),
    [[LOCATOR, "Test", "Local change"]],
  );
});

void test("retired changes are pruned once the local changes start, never as they are made", async (t) => {
  const { make, owners, id, ask } = await alone(t);
  await ask("GET", "session");
  await owners.release(changeKey(id));
  const caches = localChangeCachesDir(TEST_PROVIDER, NAME, 1);
  assert.ok(existsSync(caches));
  await publishLocalChange(TEST_PROVIDER, NAME, null, { number: 1 });
  const local = make();
  await local.offers();
  await new Promise((resolve) => setTimeout(resolve, 100));
  assert.ok(existsSync(caches), "nothing is pruned before the start");
  local.start();
  for (let i = 0; existsSync(caches) && i < 200; i++) {
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  assert.equal(existsSync(caches), false);
});

// Writes to a local provider's change: admitted in order (the client's generation before anything
// is opened or acquired, then the change's ownership), run one at a time in the change's write
// lane, kept by its provider's durable state, and owned per change across processes.

import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { CLIENT_OUTDATED, CLIENT_PROTOCOL, CLIENT_PROTOCOL_HEADER } from "@purr/api-types";
import { createPrOwners, type PrOwners } from "../src/prOwners.ts";
import type { LocalProviderRegistration, LocalProviders } from "../src/providers/dispatch.ts";
import { localChangeFiles, localOriginDir } from "../src/providers/local/namespace.ts";
import type { LocalStateHooks } from "../src/providers/local/state.ts";
import { startServer } from "../src/server.ts";
import { builderGit } from "./helpers/fixtureGit.ts";
import { fakeGitHub } from "./helpers/fakeGitHub.ts";
import {
  createLocalProvider,
  DURABLE_OPERATIONS,
  LOCAL_TEST_COLUMN,
  localRegistration,
  TEST_PROVIDER,
  type LocalChangeSeed,
} from "./helpers/localProvider.ts";
import { fetchWithoutClient } from "./helpers/currentClient.ts";
import { withEnv } from "./helpers/env.ts";
import { commitFile, initRepo, startPrServer } from "./helpers/prServer.ts";
import { tmpDir } from "./helpers/tmp.ts";

const COLUMN = { ...LOCAL_TEST_COLUMN, batchedReview: true };

const SEED: LocalChangeSeed = {
  number: 1,
  title: "Change a",
  body: "",
  author: "hubot",
  baseBranch: "main",
  headBranch: "feature",
};

const pathOf = (name: string): string =>
  `/api/pr/${encodeURIComponent(`${TEST_PROVIDER}:local:${name}#1`)}`;
const PATH = pathOf("sandbox");
const KEY = `${TEST_PROVIDER}:local:sandbox#1`;
/** Where the double keeps change #1's head in its provider's origin. */
const HEAD_REF = "refs/purr/changes/1/head";
const FILE_COMMENT = { path: "a.ts", subjectType: "FILE", body: "a note" };

/** The provider's origin for `name`, `main` and `feature` one commit ahead: `feature`'s tip. */
const origin = (name = "sandbox", value = 2): string => {
  const dir = localOriginDir(TEST_PROVIDER, name);
  builderGit("init", "-q", "-b", "main", dir);
  writeFileSync(join(dir, "a.ts"), "export const a = 1;\n");
  builderGit("-C", dir, "add", "a.ts");
  builderGit("-C", dir, "commit", "-q", "-m", "base");
  builderGit("-C", dir, "checkout", "-q", "-b", "feature");
  writeFileSync(join(dir, "a.ts"), `export const a = ${value};\n`);
  builderGit("-C", dir, "commit", "-q", "-am", "change a");
  return builderGit("-C", dir, "rev-parse", "HEAD");
};

const ownStorage = (t: TestContext): void =>
  withEnv(t, {
    PURR_STATE_DIR: tmpDir(t, "purr-local-writes-state-"),
    PURR_CACHE_DIR: tmpDir(t, "purr-local-writes-cache-"),
    PURR_GC: "0",
  });

/** The durable double registered for `changes`, its hooks read at each operation. */
const durableRegistration = (
  hooks: LocalStateHooks,
  changes: Readonly<Record<string, readonly LocalChangeSeed[]>> = { sandbox: [SEED] },
  display?: { owner: string; repo: string },
): LocalProviderRegistration =>
  localRegistration(
    createLocalProvider({
      repo: localOriginDir(TEST_PROVIDER, "sandbox"),
      viewer: "octocat",
      now: () => "2026-12-01T00:00:00Z",
      capabilities: COLUMN,
      durable: {
        afterIntent: () => hooks.afterIntent?.() ?? Promise.resolve(),
        afterRefs: () => hooks.afterRefs?.() ?? Promise.resolve(),
        beforeRollback: () => hooks.beforeRollback?.() ?? Promise.resolve(),
      },
    }),
    changes,
    display ? { display } : {},
  );

/**
 * `registration` with each source operation (or the source's `fetch`) named in `failing` failing
 * while it is named there: for a provider that fails part way through a write.
 */
const failingAt = (
  registration: LocalProviderRegistration,
  failing: ReadonlySet<string>,
): LocalProviderRegistration => ({
  ...registration,
  lookup: async (name, number) => {
    const handle = await registration.lookup(name, number);
    if (handle === null) return null;
    return {
      display: handle.display,
      open: async () => {
        const source = await handle.open();
        const refused = (what: string): Promise<never> =>
          Promise.reject(new Error(`the provider's ${what} failed`));
        return {
          ...source,
          fetch: (dir, change) =>
            failing.has("fetch") ? refused("fetch") : source.fetch(dir, change),
          operations: new Proxy(source.operations, {
            get: (target, property, receiver) => {
              const value: unknown = Reflect.get(target, property, receiver);
              return typeof value === "function" && failing.has(String(property))
                ? () => refused(String(property))
                : value;
            },
          }),
        };
      },
    };
  },
});

/** A server serving `registration` (and GitHub, signed in), owning through `owners`. */
const serve = async (
  t: TestContext,
  registration: LocalProviderRegistration,
  owners: PrOwners = createPrOwners(),
): Promise<{ base: string; owners: PrOwners }> => {
  const gh = fakeGitHub(t, { login: "octocat" });
  const server = await startServer({
    initial: null,
    port: 0,
    open: false,
    github: gh.github,
    connectivity: gh.connectivity,
    owners,
    providers: new Map([[TEST_PROVIDER, registration]]),
  });
  t.after(() => server.close());
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  return { base: `http://127.0.0.1:${address.port}`, owners };
};

const send = (
  base: string,
  tail: string,
  method: string,
  body: unknown,
  headers: Record<string, string> = { [CLIENT_PROTOCOL_HEADER]: CLIENT_PROTOCOL },
): Promise<Response> =>
  // Sent as given: a test of an outdated page sends no protocol header at all.
  fetchWithoutClient(`${base}${tail}`, {
    method,
    headers: { "Content-Type": "application/json", ...headers },
    body: JSON.stringify(body),
  });

interface Answer {
  code?: string;
  error?: string;
  head?: string;
  snapshotId?: string;
  pending?: { id: string; body: string } | null;
  threads?: { originalCommit?: string; comments: { body: string; pending?: boolean }[] }[];
  timeline?: { type: string; state?: string }[];
  provider?: Record<string, { resets?: number }>;
  state?: string;
  summary?: { reviewed: number };
  stamp?: { epoch: number; revision: number };
  receipt?: { committed: number; ack?: { epoch: number; revision: number }; queued?: true };
  duplicate?: boolean;
  status?: string;
  lastReview?: { anchor: string; reviewedOid: string; baseChanged: boolean } | null;
  committed?: number;
  reviewed?: boolean;
  headChanged?: boolean;
  transactionId?: string;
  undone?: boolean;
  syncPaths?: string[];
}

const answer = async (res: Response, status = 200): Promise<Answer> => {
  const text = await res.text();
  assert.equal(res.status, status, text);
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- the server's own JSON answer
  return JSON.parse(text) as Answer;
};

const review = async (base: string, path = PATH): Promise<Answer> =>
  answer(await fetch(`${base}${path}/review`));

const sessionOf = async (base: string): Promise<Answer> =>
  answer(await fetch(`${base}${PATH}/session`));

/** The epoch of the ownership serving the change: what a write's operation id names. */
const epochOf = async (base: string): Promise<number> => {
  const stamp = (await sessionOf(base)).stamp;
  assert.ok(stamp);
  return stamp.epoch;
};

/** Settles once `promise` does, or answers "pending" after a while: for "not yet" checks. */
const settledSoon = async (promise: Promise<unknown>): Promise<"settled" | "pending"> => {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const result = await Promise.race([
    promise.then(
      () => "settled" as const,
      () => "settled" as const,
    ),
    new Promise<"pending">((done) => {
      timer = setTimeout(() => done("pending"), 300);
    }),
  ]);
  clearTimeout(timer);
  return result;
};

/** A gate an operation parks at: `entered` counts arrivals, `open` lets every one through. */
const gate = (): { hooks: LocalStateHooks; entered: () => number; open: () => void } => {
  let arrivals = 0;
  let release!: () => void;
  const opened = new Promise<void>((done) => {
    release = done;
  });
  return {
    hooks: {
      afterIntent: async () => {
        arrivals += 1;
        await opened;
      },
    },
    entered: () => arrivals,
    open: () => release(),
  };
};

for (const [what, tail, body] of [
  ["an ordinary review write", "/review/comments", { ...FILE_COMMENT, mode: "review" }],
  ["a declared operation", `/${TEST_PROVIDER}/reset`, {}],
] as const) {
  void test(`${what} from a client without the generation header is refused before anything is acquired`, async (t) => {
    ownStorage(t);
    origin();
    const { base } = await serve(t, durableRegistration({}));
    const files = localChangeFiles(TEST_PROVIDER, "sandbox", 1);
    const refused = await answer(await send(base, `${PATH}${tail}`, "POST", body, {}), 409);
    assert.equal(refused.code, CLIENT_OUTDATED);
    // No lock, owner file, raised epoch or provider state: nothing was opened or acquired.
    for (const file of [files.lock, files.owner, files.state, files.provider]) {
      assert.equal(existsSync(file), false, file);
    }
    // An old client's header is refused the same way.
    const stale = await send(base, `${PATH}${tail}`, "POST", body, {
      [CLIENT_PROTOCOL_HEADER]: "1",
    });
    assert.equal((await answer(stale, 409)).code, CLIENT_OUTDATED);
    assert.equal(existsSync(files.lock), false);
  });
}

void test("a declared operation is served only on its own provider's path, and only when declared", async (t) => {
  ownStorage(t);
  origin();
  const { base } = await serve(t, durableRegistration({}));
  for (const tail of [`/${TEST_PROVIDER}/simulate-push`, "/other/reset", `/${TEST_PROVIDER}`]) {
    const res = await send(base, `${PATH}${tail}`, "POST", {});
    assert.equal(res.status, 404, tail);
  }
  await answer(await send(base, `${PATH}/${TEST_PROVIDER}/reset`, "POST", {}));
  const session = await answer(await fetch(`${base}${PATH}/session`));
  assert.deepEqual(session.provider, { [TEST_PROVIDER]: { resets: 1 } });
});

void test("two writes, one parked inside its intent, run one after the other", async (t) => {
  ownStorage(t);
  origin();
  const parked = gate();
  const { base } = await serve(t, durableRegistration(parked.hooks));
  const epoch = await epochOf(base);
  const reset = send(base, `${PATH}/${TEST_PROVIDER}/reset?op=op-reset&epoch=${epoch}`, "POST", {});
  while (parked.entered() === 0) await new Promise((done) => setTimeout(done, 5));
  const comment = send(base, `${PATH}/review/comments?op=op-comment&epoch=${epoch}`, "POST", {
    ...FILE_COMMENT,
    mode: "review",
  });
  // The comment waits in the change's lane: it never reaches its own intent meanwhile.
  assert.equal(await settledSoon(comment), "pending");
  assert.equal(parked.entered(), 1);
  parked.open();
  await answer(await reset);
  const written = await answer(await comment);
  // In lane order: the reset first, then the comment it did not clear.
  assert.equal(written.pending !== null && written.pending !== undefined, true);
  assert.equal(written.threads?.length, 1);
});

void test("releasing a change waits for its running write", async (t) => {
  ownStorage(t);
  origin();
  const parked = gate();
  const { base, owners } = await serve(t, durableRegistration(parked.hooks));
  await answer(await fetch(`${base}${PATH}/session`));
  const reset = send(base, `${PATH}/${TEST_PROVIDER}/reset`, "POST", {});
  while (parked.entered() === 0) await new Promise((done) => setTimeout(done, 5));
  const released = owners.release(KEY);
  assert.equal(await settledSoon(released), "pending");
  parked.open();
  await answer(await reset);
  await released;
  assert.equal(owners.holds(KEY), false);
});

void test("a local pending review is created, edited, discarded and submitted", async (t) => {
  ownStorage(t);
  origin();
  const { base } = await serve(t, durableRegistration({}));
  const tail = `${PATH}/review`;
  // Created with its body.
  const created = await answer(await send(base, `${tail}/body`, "POST", { body: "first" }));
  assert.equal(created.pending?.body, "first");
  // Edited.
  const edited = await answer(await send(base, `${tail}/body`, "POST", { body: "second" }));
  assert.equal(edited.pending?.id, created.pending?.id);
  assert.equal(edited.pending?.body, "second");
  // A comment joins it.
  const joined = await answer(
    await send(base, `${tail}/comments`, "POST", { ...FILE_COMMENT, mode: "review" }),
  );
  assert.equal(joined.pending?.id, created.pending?.id);
  assert.equal(joined.threads?.[0]?.comments[0]?.pending, true);
  // Discarded.
  const discarded = await answer(await send(base, tail, "DELETE", {}));
  assert.equal(discarded.pending, null);
  // Submitted: a plain approval goes through a pending review of its own.
  await answer(await send(base, `${tail}/body`, "POST", { body: "looks good" }));
  const submitted = await answer(
    await send(base, `${tail}/submit`, "POST", { event: "APPROVE", body: "looks good" }),
  );
  assert.equal(submitted.state, "APPROVED");
  const after = await review(base);
  assert.equal(after.pending, null);
  assert.equal(after.timeline?.at(-1)?.state, "APPROVED");
});

void test("two changes of one provider keep their written reviews apart", async (t) => {
  ownStorage(t);
  origin();
  origin("other", 3);
  const { base } = await serve(t, durableRegistration({}, { sandbox: [SEED], other: [SEED] }));
  await answer(
    await send(base, `${PATH}/review/comments`, "POST", { ...FILE_COMMENT, mode: "review" }),
  );
  const own = await review(base);
  assert.ok(own.pending);
  assert.equal(own.threads?.length, 1);
  const other = await review(base, pathOf("other"));
  assert.equal(other.pending, null);
  assert.deepEqual(other.threads, []);
});

void test("a change restarted during an operation's intent is recovered before it is served", async (t) => {
  ownStorage(t);
  const tip = origin();
  // The process stops once the reset's refs moved, before its data is written.
  let stopped = false;
  const stopping: LocalStateHooks = {
    afterRefs: () =>
      stopped ? Promise.reject(new Error("the process stopped")) : Promise.resolve(),
  };
  const first = await serve(t, durableRegistration(stopping));
  // A first write stores the change, and the head it stood at then.
  await answer(
    await send(first.base, `${PATH}/review/comments`, "POST", { ...FILE_COMMENT, mode: "review" }),
  );
  // A push the reset will undo: the change's head moves on in the provider's origin.
  const dir = localOriginDir(TEST_PROVIDER, "sandbox");
  await answer(await send(first.base, `${PATH}/${TEST_PROVIDER}/push`, "POST", {}));
  assert.notEqual(builderGit("-C", dir, "rev-parse", HEAD_REF), tip);
  stopped = true;
  await answer(await send(first.base, `${PATH}/${TEST_PROVIDER}/reset`, "POST", {}), 500);
  // The process stops: its ownership goes with it.
  await first.owners.closeAll();

  const second = await serve(t, durableRegistration({}));
  const session = await answer(await fetch(`${second.base}${PATH}/session`));
  // The reset was finished before the change was served: its count, and the head it restored.
  assert.deepEqual(session.provider, { [TEST_PROVIDER]: { resets: 1 } });
  assert.equal(builderGit("-C", dir, "rev-parse", HEAD_REF), tip);
  assert.equal(session.head, tip);
  const recovered = await review(second.base);
  assert.equal(recovered.pending, null);
  assert.deepEqual(recovered.threads, []);
});

void test("a local change is owned by one process, and released and reacquired beside GitHub's PR of the same name", async (t) => {
  const root = initRepo(t, "purr-local-writes-gh-");
  const base = commitFile(root, "a.ts", "1\n", "base");
  const c1 = commitFile(root, "a.ts", "1\n2\n", "c1");
  // Made once the survivor has its state directory, whose namespace keeps the origin.
  let made: LocalProviders | undefined;
  const deferred: LocalProviderRegistration = {
    needsAccount: false,
    capabilities: COLUMN,
    declares: DURABLE_OPERATIONS,
    lookup: (name, number) => {
      const registration = made?.get(TEST_PROVIDER);
      assert.ok(registration, "the provider is made before its change is named");
      return registration.lookup(name, number);
    },
  };
  const survivorOwners = createPrOwners();
  const survivor = await startPrServer(t, {
    repoDir: root,
    baseOid: base.oid,
    headOid: c1.oid,
    commits: [{ oid: c1.oid, headline: "c1" }],
    owners: survivorOwners,
    local: { providers: new Map([[TEST_PROVIDER, deferred]]) },
  });
  // The local change shows as GitHub's `octo/smoke#1`.
  const tip = origin();
  const mergeBase = builderGit("-C", localOriginDir(TEST_PROVIDER, "sandbox"), "rev-parse", "main");
  made = new Map([
    [TEST_PROVIDER, durableRegistration({}, { sandbox: [SEED] }, { owner: "octo", repo: "smoke" })],
  ]);
  // The other process shares the survivor's state directory.
  const other = await serve(
    t,
    durableRegistration({}, { sandbox: [SEED] }, { owner: "octo", repo: "smoke" }),
  );

  // The survivor serves GitHub's PR.
  const github = await answer(await fetch(`${survivor.pr}/session`));
  assert.equal(github.head, c1.oid);

  // The other process takes the local change and writes to it.
  await answer(
    await send(other.base, `${PATH}/review/comments`, "POST", { ...FILE_COMMENT, mode: "review" }),
  );
  const marked = await answer(
    await send(other.base, `${PATH}/marks/batch`, "POST", {
      mode: "shown",
      scope: "head",
      expectedBase: mergeBase,
      expectedHead: tip,
      changes: [],
      files: [{ path: "a.ts", reviewed: true }],
    }),
  );
  assert.equal(marked.summary?.reviewed, 1);
  // The survivor is refused it while the other owns it, for reads and writes alike.
  const refused = await send(survivor.base, `${PATH}/review/body`, "POST", { body: "mine" });
  assert.equal((await answer(refused, 409)).code, "owned_elsewhere");
  assert.equal(
    (await answer(await fetch(`${survivor.base}${PATH}/session`), 409)).code,
    "owned_elsewhere",
  );

  // The other process lets it go; the survivor acquires it and sees what was written.
  await other.owners.release(KEY);
  const seen = await review(survivor.base);
  assert.equal(seen.threads?.[0]?.comments[0]?.body, "a note");
  assert.ok(seen.pending);
  // And the review progress the other process recorded in the change's own state.
  const progress = await answer(await fetch(`${survivor.base}${PATH}/session`));
  assert.equal(progress.summary?.reviewed, 1);

  // Released and reacquired in the survivor, GitHub's PR of the same name keeps its session.
  await survivorOwners.release(KEY);
  assert.equal(survivorOwners.holds(KEY), false);
  const kept = await answer(await fetch(`${survivor.pr}/session`));
  assert.equal(kept.snapshotId, github.snapshotId);
  const again = await review(survivor.base);
  assert.equal(again.threads?.length, 1);
  assert.equal((await answer(await fetch(`${survivor.pr}/session`))).snapshotId, github.snapshotId);
});

void test("a write retried under its operation id after a lost answer runs once", async (t) => {
  ownStorage(t);
  origin();
  const { base } = await serve(t, durableRegistration({}));
  const epoch = await epochOf(base);
  const comment = `${PATH}/review/comments?op=op-comment&epoch=${epoch}`;
  const body = { ...FILE_COMMENT, mode: "review" };
  await answer(await send(base, comment, "POST", body));
  // The client never saw that answer and sends the same operation again.
  const retried = await answer(await send(base, comment, "POST", body));
  assert.equal(retried.duplicate, true);
  assert.equal(retried.status, "committed");
  // At the change's ledger revision, never the review read counter its answer was stamped with.
  assert.equal(retried.receipt?.committed, (await sessionOf(base)).stamp?.revision);
  assert.equal((await review(base)).threads?.length, 1);
  // A declared operation is admitted the same way.
  const reset = `${PATH}/${TEST_PROVIDER}/reset?op=op-reset&epoch=${epoch}`;
  await answer(await send(base, reset, "POST", {}));
  assert.equal((await answer(await send(base, reset, "POST", {}))).duplicate, true);
  assert.deepEqual((await sessionOf(base)).provider, { [TEST_PROVIDER]: { resets: 1 } });
  // Its recorded outcome is read back from the change's ledger.
  const status = await answer(await fetch(`${base}${PATH}/review/ops/op-reset?epoch=${epoch}`));
  assert.equal(status.status, "committed");
});

void test("a mark carrying a previous owner's epoch is refused under its successor", async (t) => {
  ownStorage(t);
  const tip = origin();
  const { base, owners } = await serve(t, durableRegistration({}));
  const previous = await epochOf(base);
  await owners.release(KEY);
  const current = await epochOf(base);
  assert.notEqual(current, previous);
  const mergeBase = builderGit("-C", localOriginDir(TEST_PROVIDER, "sandbox"), "rev-parse", "main");
  const mark = {
    mode: "shown",
    scope: "head",
    expectedBase: mergeBase,
    expectedHead: tip,
    changes: [],
    files: [{ path: "a.ts", reviewed: true }],
  };
  const refused = await send(
    base,
    `${PATH}/marks/batch?op=op-mark&epoch=${previous}`,
    "POST",
    mark,
  );
  assert.equal((await answer(refused, 409)).code, "stale_epoch");
  assert.equal((await sessionOf(base)).summary?.reviewed, 0);
});

void test("a declared operation that moves the change's head is served before it answers", async (t) => {
  ownStorage(t);
  const tip = origin();
  const { base } = await serve(t, durableRegistration({}));
  assert.equal((await sessionOf(base)).head, tip);
  await answer(await send(base, `${PATH}/${TEST_PROVIDER}/push`, "POST", {}));
  const pushed = builderGit("-C", localOriginDir(TEST_PROVIDER, "sandbox"), "rev-parse", HEAD_REF);
  assert.notEqual(pushed, tip);
  // The same process, never restarted: its session shows the new head, and a mark checks it.
  assert.equal((await sessionOf(base)).head, pushed);
  const mergeBase = builderGit("-C", localOriginDir(TEST_PROVIDER, "sandbox"), "rev-parse", "main");
  const marked = await answer(
    await send(base, `${PATH}/marks/batch`, "POST", {
      mode: "shown",
      scope: "head",
      expectedBase: mergeBase,
      expectedHead: pushed,
      changes: [],
      files: [{ path: "a.ts", reviewed: true }],
    }),
  );
  assert.equal(marked.summary?.reviewed, 1);
});

void test("a local write's acknowledgement is confirmed by the next review read's stamp", async (t) => {
  ownStorage(t);
  origin();
  const { base } = await serve(t, durableRegistration({}));
  const written = await answer(
    await send(base, `${PATH}/review/comments`, "POST", { ...FILE_COMMENT, mode: "review" }),
  );
  const ack = written.receipt?.ack;
  assert.ok(ack);
  const read = await review(base);
  assert.ok(read.stamp);
  assert.equal(read.stamp.epoch, ack.epoch);
  assert.ok(read.stamp.revision >= ack.revision);
});

void test("submitting a local review moves the change's since-my-review anchor", async (t) => {
  ownStorage(t);
  origin();
  const { base } = await serve(t, durableRegistration({}));
  assert.equal((await sessionOf(base)).lastReview, null);
  await answer(
    await send(base, `${PATH}/review/submit`, "POST", { event: "APPROVE", body: "looks good" }),
  );
  const anchor = (await sessionOf(base)).lastReview?.anchor;
  assert.equal(typeof anchor, "string");
});

for (const name of ["review", "marks"]) {
  void test(`a local provider named ${name}, as PR routes begin, is refused at startup`, async (t) => {
    ownStorage(t);
    const gh = fakeGitHub(t, { login: "octocat" });
    await assert.rejects(
      startServer({
        initial: null,
        port: 0,
        open: false,
        github: gh.github,
        connectivity: gh.connectivity,
        owners: createPrOwners(),
        providers: new Map([[name, durableRegistration({})]]),
      }),
      new RegExp(`cannot be named ${name}`),
    );
  });
}

void test("a write whose acknowledgement fails after it committed stays committed under its id", async (t) => {
  ownStorage(t);
  origin();
  const failing = new Set<string>();
  const { base } = await serve(t, failingAt(durableRegistration({}), failing));
  const epoch = await epochOf(base);
  const ops = (id: string): Promise<Answer> =>
    fetch(`${base}${PATH}/review/ops/${id}?epoch=${epoch}`).then((res) => answer(res));

  // The comment is stored; the review read that acknowledges it fails.
  const comment = `${PATH}/review/comments?op=op-comment&epoch=${epoch}`;
  const body = { ...FILE_COMMENT, mode: "review" };
  failing.add("timeline");
  const failed = await answer(await send(base, comment, "POST", body), 500);
  failing.delete("timeline");
  assert.equal(typeof failed.committed, "number");
  assert.equal((await ops("op-comment")).status, "committed");
  assert.equal((await answer(await send(base, comment, "POST", body))).duplicate, true);
  assert.equal((await review(base)).threads?.length, 1);

  // The push moves the change's head; the session rebuild after it fails.
  const dir = localOriginDir(TEST_PROVIDER, "sandbox");
  const before = builderGit("-C", dir, "rev-parse", HEAD_REF);
  const push = `${PATH}/${TEST_PROVIDER}/push?op=op-push&epoch=${epoch}`;
  failing.add("fetch");
  await answer(await send(base, push, "POST", {}), 500);
  failing.delete("fetch");
  assert.equal((await ops("op-push")).status, "committed");
  assert.equal((await answer(await send(base, push, "POST", {}))).duplicate, true);
  assert.equal(builderGit("-C", dir, "rev-parse", `${HEAD_REF}^`), before);
});

/** Change #1's head in the provider's origin. */
const headTip = (): string =>
  builderGit("-C", localOriginDir(TEST_PROVIDER, "sandbox"), "rev-parse", HEAD_REF);

void test("a submit queued behind a push moves the anchor of the session the push rebuilt", async (t) => {
  ownStorage(t);
  origin();
  const parked = gate();
  const { base } = await serve(t, durableRegistration(parked.hooks));
  await sessionOf(base);
  const push = send(base, `${PATH}/${TEST_PROVIDER}/push`, "POST", {});
  while (parked.entered() === 0) await new Promise((done) => setTimeout(done, 5));
  const submit = send(base, `${PATH}/review/submit`, "POST", { event: "APPROVE", body: "ok" });
  assert.equal(await settledSoon(submit), "pending");
  parked.open();
  await answer(await push);
  await answer(await submit);
  const served = await sessionOf(base);
  assert.equal(served.head, headTip());
  assert.equal(served.lastReview?.reviewedOid, headTip());
});

void test("a single comment queued behind a push lands on the head the push moved to", async (t) => {
  ownStorage(t);
  origin();
  const parked = gate();
  const { base } = await serve(t, durableRegistration(parked.hooks));
  await sessionOf(base);
  const push = send(base, `${PATH}/${TEST_PROVIDER}/push`, "POST", {});
  while (parked.entered() === 0) await new Promise((done) => setTimeout(done, 5));
  const comment = send(base, `${PATH}/review/comments`, "POST", {
    ...FILE_COMMENT,
    mode: "single",
  });
  assert.equal(await settledSoon(comment), "pending");
  parked.open();
  await answer(await push);
  await answer(await comment);
  assert.equal((await review(base)).threads?.[0]?.originalCommit, headTip());
});

for (const [when, changed] of [
  ["2999-01-01T00:00:00Z", true],
  ["2000-01-01T00:00:00Z", false],
] as const) {
  void test(`a local review's base counts as changed only with a base change after it (${when})`, async (t) => {
    ownStorage(t);
    const tip = origin();
    const seed: LocalChangeSeed = {
      ...SEED,
      baseChanges: [{ kind: "force-push", at: when, before: tip }],
    };
    const { base } = await serve(t, durableRegistration({}, { sandbox: [seed] }));
    await answer(
      await send(base, `${PATH}/review/submit`, "POST", { event: "APPROVE", body: "ok" }),
    );
    assert.equal((await sessionOf(base)).lastReview?.baseChanged, changed);
  });
}

void test("a provider named as a PR route begins fails startup before its launch change is opened", async (t) => {
  ownStorage(t);
  origin();
  const gh = fakeGitHub(t, { login: "octocat" });
  let lookups = 0;
  const registration = durableRegistration({});
  const counted: LocalProviderRegistration = {
    ...registration,
    lookup: (name, number) => {
      lookups += 1;
      return registration.lookup(name, number);
    },
  };
  const owners = createPrOwners();
  t.after(() => owners.closeAll());
  await assert.rejects(
    startServer({
      initial: null,
      launchTarget: "review:local:sandbox#1",
      port: 0,
      open: false,
      github: gh.github,
      connectivity: gh.connectivity,
      owners,
      providers: new Map([["review", counted]]),
    }),
    /cannot be named review/,
  );
  assert.equal(lookups, 0);
  assert.equal(owners.holds("review:local:sandbox#1"), false);
  assert.equal(existsSync(localChangeFiles("review", "sandbox", 1).lock), false);
});

void test("writes the provider's state committed before failing are committed under their ids, and recovered once", async (t) => {
  ownStorage(t);
  const tip = origin();
  // The process fails once an operation's refs moved, before its data is written.
  let failing = false;
  const hooks: LocalStateHooks = {
    afterRefs: () =>
      failing ? Promise.reject(new Error("the metadata write failed")) : Promise.resolve(),
  };
  const first = await serve(t, durableRegistration(hooks));
  const epoch = await epochOf(first.base);
  const ops = async (id: string): Promise<Answer> =>
    answer(await fetch(`${first.base}${PATH}/review/ops/${id}?epoch=${epoch}`));
  await answer(await send(first.base, `${PATH}/${TEST_PROVIDER}/push`, "POST", {}));
  failing = true;

  // A comment: stored, its metadata write failing after.
  const comment = `${PATH}/review/comments?op=op-comment&epoch=${epoch}`;
  const body = { ...FILE_COMMENT, mode: "review" };
  assert.equal(
    typeof (await answer(await send(first.base, comment, "POST", body), 500)).committed,
    "number",
  );
  assert.equal((await ops("op-comment")).status, "committed");
  assert.equal((await answer(await send(first.base, comment, "POST", body))).duplicate, true);
  // Committed with its thread: the review it started and the comment were one write.
  assert.equal((await review(first.base)).threads?.length, 1);

  // A reset: its head back at the first tip, its metadata write failing after.
  const reset = `${PATH}/${TEST_PROVIDER}/reset?op=op-reset&epoch=${epoch}`;
  await answer(await send(first.base, reset, "POST", {}), 500);
  assert.equal((await ops("op-reset")).status, "committed");
  assert.equal((await answer(await send(first.base, reset, "POST", {}))).duplicate, true);
  assert.equal((await sessionOf(first.base)).head, tip);
  await first.owners.closeAll();

  // The next process recovers the reset, once.
  const second = await serve(t, durableRegistration({}));
  const session = await sessionOf(second.base);
  assert.deepEqual(session.provider, { [TEST_PROVIDER]: { resets: 1 } });
  assert.equal(session.head, tip);
});

for (const next of ["a read", "a head-checked write"] as const) {
  void test(`after a push whose session rebuild failed, ${next} rebuilds it first`, async (t) => {
    ownStorage(t);
    origin();
    const failing = new Set<string>();
    const { base } = await serve(t, failingAt(durableRegistration({}), failing));
    await sessionOf(base);
    failing.add("fetch");
    await answer(await send(base, `${PATH}/${TEST_PROVIDER}/push`, "POST", {}), 500);
    failing.delete("fetch");
    const pushed = headTip();
    if (next === "a read") {
      assert.equal((await sessionOf(base)).head, pushed);
      return;
    }
    const mergeBase = builderGit(
      "-C",
      localOriginDir(TEST_PROVIDER, "sandbox"),
      "rev-parse",
      "main",
    );
    const marked = await answer(
      await send(base, `${PATH}/marks/batch`, "POST", {
        mode: "shown",
        scope: "head",
        expectedBase: mergeBase,
        expectedHead: pushed,
        changes: [],
        files: [{ path: "a.ts", reviewed: true }],
      }),
    );
    assert.equal(marked.summary?.reviewed, 1);
  });
}

void test("a file comment that starts the review, committed before failing, is recovered with exactly one thread", async (t) => {
  ownStorage(t);
  origin();
  let failing = false;
  const hooks: LocalStateHooks = {
    afterRefs: () =>
      failing ? Promise.reject(new Error("the metadata write failed")) : Promise.resolve(),
  };
  const first = await serve(t, durableRegistration(hooks));
  const epoch = await epochOf(first.base);
  failing = true;
  const comment = `${PATH}/review/comments?op=op-comment&epoch=${epoch}`;
  await answer(await send(first.base, comment, "POST", { ...FILE_COMMENT, mode: "review" }), 500);
  const ops = await answer(
    await fetch(`${first.base}${PATH}/review/ops/op-comment?epoch=${epoch}`),
  );
  assert.equal(ops.status, "committed");
  await first.owners.closeAll();

  const second = await serve(t, durableRegistration({}));
  const recovered = await review(second.base);
  assert.equal(recovered.threads?.length, 1);
  assert.equal(recovered.threads?.[0]?.comments[0]?.body, "a note");
  assert.ok(recovered.pending);
});

void test("a single comment queued behind a push whose rebuild fails is refused, never put on the old head", async (t) => {
  ownStorage(t);
  origin();
  const parked = gate();
  const failing = new Set<string>();
  const { base } = await serve(t, failingAt(durableRegistration(parked.hooks), failing));
  await sessionOf(base);
  failing.add("fetch");
  const push = send(base, `${PATH}/${TEST_PROVIDER}/push`, "POST", {});
  while (parked.entered() === 0) await new Promise((done) => setTimeout(done, 5));
  const single = { ...FILE_COMMENT, mode: "single" };
  const comment = send(base, `${PATH}/review/comments`, "POST", single);
  assert.equal(await settledSoon(comment), "pending");
  parked.open();
  await answer(await push, 500);
  const refused = await answer(await comment, 503);
  assert.equal(refused.code, "change_stale");
  // Sent again once the provider reads again: it lands on the pushed head.
  failing.delete("fetch");
  const written = await answer(await send(base, `${PATH}/review/comments`, "POST", single));
  assert.equal(written.threads?.length, 1);
  assert.equal(written.threads?.[0]?.originalCommit, headTip());
});

void test("a read of a stale change waits for the change's lane, and is refused until a rebuild succeeds", async (t) => {
  ownStorage(t);
  origin();
  // Each push parks at its own gate, in order.
  const gates = [gate(), gate()];
  let pushes = 0;
  const hooks: LocalStateHooks = {
    afterIntent: () => gates[pushes++]?.hooks.afterIntent?.() ?? Promise.resolve(),
  };
  const failing = new Set<string>();
  const { base } = await serve(t, failingAt(durableRegistration(hooks), failing));
  await sessionOf(base);
  const push = (): Promise<Response> => send(base, `${PATH}/${TEST_PROVIDER}/push`, "POST", {});
  const parkedAt = async (at: number): Promise<void> => {
    while (gates[at]?.entered() === 0) await new Promise((done) => setTimeout(done, 5));
  };
  failing.add("fetch");
  const first = push();
  await parkedAt(0);
  // The second push is admitted while the change is current, and waits in its lane.
  const second = push();
  assert.equal(await settledSoon(second), "pending");
  gates[0]?.open();
  // The first push's rebuild fails: the change is stale while the second push runs.
  await answer(await first, 500);
  await parkedAt(1);
  const read = fetch(`${base}${PATH}/session`);
  // The read's rebuild waits behind the push in the lane: never beside its rebuild.
  assert.equal(await settledSoon(read), "pending");
  gates[1]?.open();
  await answer(await second, 500);
  assert.equal((await answer(await read, 503)).code, "change_stale");
  // The provider reads again: the next open rebuilds, and serves the second push's head.
  failing.delete("fetch");
  assert.equal((await sessionOf(base)).head, headTip());
});

void test("a mark queued behind a push whose rebuild fails is refused, never checked against the old head", async (t) => {
  ownStorage(t);
  const tip = origin();
  const parked = gate();
  const failing = new Set<string>();
  const { base } = await serve(t, failingAt(durableRegistration(parked.hooks), failing));
  await sessionOf(base);
  failing.add("fetch");
  const push = send(base, `${PATH}/${TEST_PROVIDER}/push`, "POST", {});
  while (parked.entered() === 0) await new Promise((done) => setTimeout(done, 5));
  const mergeBase = builderGit("-C", localOriginDir(TEST_PROVIDER, "sandbox"), "rev-parse", "main");
  const mark = send(base, `${PATH}/marks/batch`, "POST", {
    mode: "shown",
    scope: "head",
    expectedBase: mergeBase,
    expectedHead: tip,
    changes: [],
    files: [{ path: "a.ts", reviewed: true }],
  });
  assert.equal(await settledSoon(mark), "pending");
  parked.open();
  await answer(await push, 500);
  assert.equal((await answer(await mark, 503)).code, "change_stale");
});

void test("a submit the provider refuses leaves no pending review behind", async (t) => {
  ownStorage(t);
  origin();
  const { base } = await serve(t, durableRegistration({}));
  assert.equal((await review(base)).pending, null);
  await answer(await send(base, `${PATH}/review/submit`, "POST", { event: "COMMENT" }), 400);
  const after = await review(base);
  assert.equal(after.pending, null);
  assert.deepEqual(after.threads, []);
});

void test("a comment queued behind a push while the change is released is refused, never put on the old head", async (t) => {
  ownStorage(t);
  origin();
  const parked = gate();
  const { base, owners } = await serve(t, durableRegistration(parked.hooks));
  await sessionOf(base);
  const push = send(base, `${PATH}/${TEST_PROVIDER}/push`, "POST", {});
  while (parked.entered() === 0) await new Promise((done) => setTimeout(done, 5));
  const comment = send(base, `${PATH}/review/comments`, "POST", {
    ...FILE_COMMENT,
    mode: "single",
  });
  assert.equal(await settledSoon(comment), "pending");
  const released = owners.release(KEY);
  parked.open();
  await answer(await push);
  assert.equal((await answer(await comment, 409)).code, "owner_changed");
  await released;
  // Nothing landed: the change, read again, has no thread on any head.
  assert.deepEqual((await review(base)).threads, []);
});

void test("a submit queued behind a push whose rebuild fails is refused before anything is posted", async (t) => {
  ownStorage(t);
  origin();
  const parked = gate();
  const failing = new Set<string>();
  const { base } = await serve(t, failingAt(durableRegistration(parked.hooks), failing));
  await sessionOf(base);
  failing.add("fetch");
  const push = send(base, `${PATH}/${TEST_PROVIDER}/push`, "POST", {});
  while (parked.entered() === 0) await new Promise((done) => setTimeout(done, 5));
  const submit = send(base, `${PATH}/review/submit`, "POST", { event: "APPROVE", body: "ok" });
  assert.equal(await settledSoon(submit), "pending");
  parked.open();
  await answer(await push, 500);
  const refused = await answer(await submit, 503);
  assert.equal(refused.code, "change_stale");
  assert.equal(refused.committed, undefined);
  // Nothing was posted: no verdict on the timeline, so the retry posts the only review.
  failing.delete("fetch");
  const read = await review(base);
  assert.equal(
    read.timeline?.some((event) => event.state === "APPROVED"),
    false,
  );
  assert.equal(read.pending, null);
});

void test("a comment whose store fails before it committed is refused, and never stored by a later write", async (t) => {
  ownStorage(t);
  const tip = origin();
  const { base, owners } = await serve(t, durableRegistration({}));
  const epoch = await epochOf(base);
  // Something else made the change's head ref before its first store claims it (at the same
  // commit, so the head reads the same): that store's ref move conflicts.
  const dir = localOriginDir(TEST_PROVIDER, "sandbox");
  builderGit("-C", dir, "update-ref", HEAD_REF, tip);
  const comment = `${PATH}/review/comments?op=op-comment&epoch=${epoch}`;
  await answer(await send(base, comment, "POST", { ...FILE_COMMENT, mode: "review" }), 500);
  const ops = await answer(await fetch(`${base}${PATH}/review/ops/op-comment?epoch=${epoch}`));
  assert.equal(ops.status, "refused");
  assert.deepEqual((await review(base)).threads, []);
  // The conflict cleared, an unrelated write is stored: the refused comment is not with it.
  builderGit("-C", dir, "update-ref", "-d", HEAD_REF);
  await answer(await send(base, `${PATH}/review/body`, "POST", { body: "later" }));
  await owners.release(KEY);
  const reread = await review(base);
  assert.deepEqual(reread.threads, []);
  assert.equal(reread.pending?.body, "later");
});

void test("a comment refused before its refs moved is not recovered by the next owner", async (t) => {
  ownStorage(t);
  origin();
  let failing = false;
  const hooks: LocalStateHooks = {
    afterIntent: () =>
      failing ? Promise.reject(new Error("refused after its intent")) : Promise.resolve(),
  };
  const { base, owners } = await serve(t, durableRegistration(hooks));
  const epoch = await epochOf(base);
  failing = true;
  const comment = `${PATH}/review/comments?op=op-comment&epoch=${epoch}`;
  await answer(await send(base, comment, "POST", { ...FILE_COMMENT, mode: "review" }), 500);
  const ops = await answer(await fetch(`${base}${PATH}/review/ops/op-comment?epoch=${epoch}`));
  assert.equal(ops.status, "refused");
  failing = false;
  await owners.release(KEY);
  assert.deepEqual((await review(base)).threads, []);
});

void test("a reset refused by a ref conflict keeps the review, and a later write keeps it too", async (t) => {
  ownStorage(t);
  origin();
  const { base, owners } = await serve(t, durableRegistration({}));
  const epoch = await epochOf(base);
  await answer(
    await send(base, `${PATH}/review/comments`, "POST", { ...FILE_COMMENT, mode: "review" }),
  );
  await answer(await send(base, `${PATH}/${TEST_PROVIDER}/push`, "POST", {}));
  // Something else moves the change's head ref: the reset's ref move conflicts.
  const dir = localOriginDir(TEST_PROVIDER, "sandbox");
  const pushed = builderGit("-C", dir, "rev-parse", HEAD_REF);
  builderGit("-C", dir, "update-ref", HEAD_REF, builderGit("-C", dir, "rev-parse", "main"));
  const reset = `${PATH}/${TEST_PROVIDER}/reset?op=op-reset&epoch=${epoch}`;
  await answer(await send(base, reset, "POST", {}), 500);
  const ops = await answer(await fetch(`${base}${PATH}/review/ops/op-reset?epoch=${epoch}`));
  assert.equal(ops.status, "refused");
  assert.equal((await review(base)).threads?.length, 1);
  assert.deepEqual((await sessionOf(base)).provider, { [TEST_PROVIDER]: { resets: 0 } });
  // The conflict cleared, an unrelated write is stored: the review it keeps is the one shown.
  builderGit("-C", dir, "update-ref", HEAD_REF, pushed);
  await answer(await send(base, `${PATH}/review/body`, "POST", { body: "later" }));
  await owners.release(KEY);
  assert.equal((await review(base)).threads?.length, 1);
  assert.deepEqual((await sessionOf(base)).provider, { [TEST_PROVIDER]: { resets: 0 } });
});

void test("a reset refused by a ref conflict whose rollback cannot be written stays pending, never saved", async (t) => {
  ownStorage(t);
  origin();
  let failing = false;
  const { base } = await serve(
    t,
    durableRegistration({
      beforeRollback: () =>
        failing ? Promise.reject(new Error("the rollback write failed")) : Promise.resolve(),
    }),
  );
  const epoch = await epochOf(base);
  await answer(
    await send(base, `${PATH}/review/comments`, "POST", { ...FILE_COMMENT, mode: "review" }),
  );
  await answer(await send(base, `${PATH}/${TEST_PROVIDER}/push`, "POST", {}));
  // Something else moves the change's head ref, and the reset's rollback cannot be written:
  // its intent stands, its ref is where neither it nor the metadata says.
  const dir = localOriginDir(TEST_PROVIDER, "sandbox");
  builderGit("-C", dir, "update-ref", HEAD_REF, builderGit("-C", dir, "rev-parse", "main"));
  failing = true;
  const reset = `${PATH}/${TEST_PROVIDER}/reset?op=op-reset&epoch=${epoch}`;
  const failed = await answer(await send(base, reset, "POST", {}), 503);
  assert.equal(failed.code, "change_needs_recovery");
  assert.equal(failed.committed, undefined);
  // Not "still running": the client stops waiting on it until the change is recovered.
  const ops = await answer(await fetch(`${base}${PATH}/review/ops/op-reset?epoch=${epoch}`));
  assert.equal(ops.status, "recovery-required");
  // A retry under its id is neither run again nor answered as saved.
  const retried = await send(base, reset, "POST", {});
  assert.notEqual(retried.status, 200);
  assert.equal((await answer(retried, 409)).code, "pending");
  assert.deepEqual((await sessionOf(base)).provider, { [TEST_PROVIDER]: { resets: 0 } });
  assert.equal((await review(base)).threads?.length, 1);
});

void test("after an unresolved reset, later writes are refused until the change is recovered", async (t) => {
  ownStorage(t);
  origin();
  let failing = false;
  const { base, owners } = await serve(
    t,
    durableRegistration({
      beforeRollback: () =>
        failing ? Promise.reject(new Error("the rollback write failed")) : Promise.resolve(),
    }),
  );
  const epoch = await epochOf(base);
  await answer(
    await send(base, `${PATH}/review/comments`, "POST", { ...FILE_COMMENT, mode: "review" }),
  );
  await answer(await send(base, `${PATH}/${TEST_PROVIDER}/push`, "POST", {}));
  const dir = localOriginDir(TEST_PROVIDER, "sandbox");
  const pushed = builderGit("-C", dir, "rev-parse", HEAD_REF);
  builderGit("-C", dir, "update-ref", HEAD_REF, builderGit("-C", dir, "rev-parse", "main"));
  failing = true;
  const reset = `${PATH}/${TEST_PROVIDER}/reset?op=op-reset&epoch=${epoch}`;
  await answer(await send(base, reset, "POST", {}), 503);
  failing = false;
  // The ref back where the reset expects it: the reset's intent can be finished now, but this
  // process's review in memory is the one from before it.
  builderGit("-C", dir, "update-ref", HEAD_REF, pushed);
  const later = await answer(
    await send(base, `${PATH}/review/body`, "POST", { body: "later" }),
    503,
  );
  assert.equal(later.code, "change_needs_recovery");
  // Acquired again: recovered, the reset finished, from the provider's state on disk.
  await owners.release(KEY);
  assert.deepEqual((await sessionOf(base)).provider, { [TEST_PROVIDER]: { resets: 1 } });
  assert.deepEqual((await review(base)).threads ?? [], []);
  await answer(await send(base, `${PATH}/review/body`, "POST", { body: "after" }));
});

void test("after an unresolved reset, a mark is refused in its lane turn too", async (t) => {
  ownStorage(t);
  origin();
  let failing = false;
  const { base } = await serve(
    t,
    durableRegistration({
      beforeRollback: () =>
        failing ? Promise.reject(new Error("the rollback write failed")) : Promise.resolve(),
    }),
  );
  const epoch = await epochOf(base);
  await answer(await send(base, `${PATH}/${TEST_PROVIDER}/push`, "POST", {}));
  const dir = localOriginDir(TEST_PROVIDER, "sandbox");
  const main = builderGit("-C", dir, "rev-parse", "main");
  builderGit("-C", dir, "update-ref", HEAD_REF, main);
  failing = true;
  const reset = `${PATH}/${TEST_PROVIDER}/reset?op=op-reset&epoch=${epoch}`;
  await answer(await send(base, reset, "POST", {}), 503);
  failing = false;
  const before = await sessionOf(base);
  const marked = await answer(
    await send(base, `${PATH}/marks/batch?op=op-mark&epoch=${epoch}`, "POST", {
      mode: "shown",
      scope: "head",
      expectedBase: main,
      expectedHead: before.head,
      changes: [],
      files: [{ path: "a.ts", reviewed: true }],
    }),
    503,
  );
  assert.equal(marked.code, "change_needs_recovery");
  const ops = await answer(await fetch(`${base}${PATH}/review/ops/op-mark?epoch=${epoch}`));
  assert.equal(ops.status, "refused");
  assert.equal((await sessionOf(base)).summary?.reviewed, before.summary?.reviewed);
});

void test("a comment whose rollback cannot be written is committed, and recovered exactly once", async (t) => {
  ownStorage(t);
  origin();
  let failing = false;
  const refuse = (what: string) => () =>
    failing ? Promise.reject(new Error(what)) : Promise.resolve();
  const hooks: LocalStateHooks = {
    afterIntent: refuse("failed after its intent"),
    beforeRollback: refuse("the rollback write failed"),
  };
  const { base, owners } = await serve(t, durableRegistration(hooks));
  const epoch = await epochOf(base);
  failing = true;
  const comment = `${PATH}/review/comments?op=op-comment&epoch=${epoch}`;
  const failed = await answer(
    await send(base, comment, "POST", { ...FILE_COMMENT, mode: "review" }),
    500,
  );
  failing = false;
  // Its intent stands, so it is committed, not refused, and shown as such.
  assert.equal(typeof failed.committed, "number");
  const ops = await answer(await fetch(`${base}${PATH}/review/ops/op-comment?epoch=${epoch}`));
  assert.equal(ops.status, "committed");
  assert.equal((await review(base)).threads?.length, 1);
  // The next owner's recovery finishes it once.
  await owners.release(KEY);
  assert.equal((await review(base)).threads?.length, 1);
});

void test("local changes serve POST reviewed, reviewed/bulk, and review/undo with op ids", async (t) => {
  ownStorage(t);
  origin();
  const { base } = await serve(t, durableRegistration({}));
  const initial = await sessionOf(base);
  const epoch = initial.stamp?.epoch ?? 0;
  assert.ok(epoch > 0);
  assert.equal(initial.summary?.reviewed, 0);

  // POST reviewed marks the file reviewed and returns a transaction id.
  const reviewed = await answer(
    await send(base, `${PATH}/reviewed?op=op-rev-1&epoch=${epoch}`, "POST", {
      path: "a.ts",
      reviewed: true,
      expectedHead: initial.head,
      mode: "shown",
    }),
  );
  assert.equal(reviewed.reviewed, true);
  assert.equal(reviewed.headChanged, false);
  assert.ok((reviewed.transactionId ?? "").length > 0);
  assert.equal(reviewed.summary?.reviewed, 1);

  // Duplicate under the same op id returns committed without running again.
  const dup = await answer(
    await send(base, `${PATH}/reviewed?op=op-rev-1&epoch=${epoch}`, "POST", {
      path: "a.ts",
      reviewed: false,
      expectedHead: initial.head,
      mode: "shown",
    }),
  );
  assert.equal(dup.status, "committed");
  assert.equal((await sessionOf(base)).summary?.reviewed, 1);

  // POST review/undo reverts the reviewed mark.
  const undone = await answer(
    await send(base, `${PATH}/review/undo?op=op-undo-1&epoch=${epoch}`, "POST", {
      transactionId: reviewed.transactionId,
      mode: "shown",
    }),
  );
  assert.equal(undone.undone, true);
  assert.equal(undone.summary?.reviewed, 0);

  // POST reviewed/bulk marks files reviewed and returns empty syncPaths.
  const bulk = await answer(
    await send(base, `${PATH}/reviewed/bulk?op=op-bulk-1&epoch=${epoch}`, "POST", {
      paths: ["a.ts"],
      reviewed: true,
      expectedHead: initial.head,
      mode: "shown",
    }),
  );
  assert.deepEqual(bulk.syncPaths, []);
  assert.equal(bulk.summary?.reviewed, 1);
  assert.ok((bulk.transactionId ?? "").length > 0);
});

void test("after an unresolved reset, POST review/undo is refused with change_needs_recovery", async (t) => {
  ownStorage(t);
  origin();
  let failing = false;
  const { base } = await serve(
    t,
    durableRegistration({
      beforeRollback: () =>
        failing ? Promise.reject(new Error("the rollback write failed")) : Promise.resolve(),
    }),
  );
  const initial = await sessionOf(base);
  const epoch = initial.stamp?.epoch ?? 0;
  // Seed an undoable mark first.
  const marked = await send(base, `${PATH}/reviewed?op=op-seed&epoch=${epoch}`, "POST", {
    path: "a.ts",
    reviewed: true,
    expectedHead: initial.head,
    mode: "shown",
  });
  assert.equal(marked.status, 200);
  await answer(await send(base, `${PATH}/${TEST_PROVIDER}/push`, "POST", {}));
  const dir = localOriginDir(TEST_PROVIDER, "sandbox");
  const main = builderGit("-C", dir, "rev-parse", "main");
  builderGit("-C", dir, "update-ref", HEAD_REF, main);
  failing = true;
  await answer(
    await send(base, `${PATH}/${TEST_PROVIDER}/reset?op=op-r&epoch=${epoch}`, "POST", {}),
    503,
  );
  failing = false;
  const undoBlocked = await answer(
    await send(base, `${PATH}/review/undo?op=op-u&epoch=${epoch}`, "POST", { mode: "shown" }),
    503,
  );
  assert.equal(undoBlocked.code, "change_needs_recovery");
});

/** A change whose reset was left unresolved at `epoch` (op `op-reset`), its ref back in place. */
const unresolvedReset = async (
  t: TestContext,
): Promise<{
  base: string;
  owners: PrOwners;
  epoch: number;
  lookup: (op: string, at: number) => Promise<Answer>;
}> => {
  ownStorage(t);
  origin();
  let failing = false;
  const { base, owners } = await serve(
    t,
    durableRegistration({
      beforeRollback: () =>
        failing ? Promise.reject(new Error("the rollback write failed")) : Promise.resolve(),
    }),
  );
  const epoch = await epochOf(base);
  await answer(await send(base, `${PATH}/${TEST_PROVIDER}/push`, "POST", {}));
  const dir = localOriginDir(TEST_PROVIDER, "sandbox");
  const pushed = builderGit("-C", dir, "rev-parse", HEAD_REF);
  builderGit("-C", dir, "update-ref", HEAD_REF, builderGit("-C", dir, "rev-parse", "main"));
  failing = true;
  const reset = `${PATH}/${TEST_PROVIDER}/reset?op=op-reset&epoch=${epoch}`;
  assert.equal(
    (await answer(await send(base, reset, "POST", {}), 503)).code,
    "change_needs_recovery",
  );
  failing = false;
  // The ref back where the reset expects it: recovery can finish the reset's intent.
  builderGit("-C", dir, "update-ref", HEAD_REF, pushed);
  const lookup = async (op: string, at: number): Promise<Answer> =>
    answer(await fetch(`${base}${PATH}/review/ops/${op}?epoch=${at}`));
  return { base, owners, epoch, lookup };
};

void test("Recover now releases and reacquires an unresolved change; its old ids answer from what was recorded", async (t) => {
  const { base, epoch, lookup } = await unresolvedReset(t);
  assert.equal((await lookup("op-reset", epoch)).status, "recovery-required");
  // A later write is refused on the registry: it ran nothing.
  const later = await send(base, `${PATH}/review/body?op=op-later&epoch=${epoch}`, "POST", {
    body: "later",
  });
  assert.equal((await answer(later, 503)).code, "change_needs_recovery");

  const recovered = await answer(await send(base, `${PATH}/recover`, "POST", {}));
  assert.ok(recovered.stamp);
  assert.notEqual(recovered.stamp.epoch, epoch, "acquired again, at a new epoch");
  assert.deepEqual((await sessionOf(base)).provider, { [TEST_PROVIDER]: { resets: 1 } });
  // At the old epoch: the reset recovery finished is committed (its receipt), the later write
  // is refused (what the released ownership recorded).
  assert.equal((await lookup("op-reset", epoch)).status, "committed");
  assert.equal((await lookup("op-later", epoch)).status, "refused");
  // An id nothing recorded is not known, never "did not run".
  assert.equal((await lookup("op-never", epoch)).status, "unknown-owner");
  // Writes are served again.
  await answer(await send(base, `${PATH}/review/body`, "POST", { body: "after" }));
});

void test("a restarted process answers an unresolved write's old id from the state store's receipt", async (t) => {
  const { owners, epoch } = await unresolvedReset(t);
  // As a process restart: the ownership is released, and this process kept nothing of it.
  await owners.release(KEY);
  const fresh = await serve(t, durableRegistration({}));
  assert.notEqual(await epochOf(fresh.base), epoch);
  const status = await answer(
    await fetch(`${fresh.base}${PATH}/review/ops/op-reset?epoch=${epoch}`),
  );
  assert.equal(status.status, "committed");
});

void test("Recover now on a change that needs no recovery keeps its ownership", async (t) => {
  ownStorage(t);
  origin();
  const { base } = await serve(t, durableRegistration({}));
  const epoch = await epochOf(base);
  const answered = await answer(await send(base, `${PATH}/recover`, "POST", {}));
  assert.equal(answered.stamp?.epoch, epoch);
});

void test("a mark's receipt answers its id at a new epoch, and is unknown once 256 newer ones evict it", async (t) => {
  ownStorage(t);
  origin();
  const { base, owners } = await serve(t, durableRegistration({}));
  const initial = await sessionOf(base);
  const epoch = initial.stamp?.epoch ?? 0;
  const mark = (op: string, reviewed: boolean, at = epoch) =>
    send(base, `${PATH}/reviewed?op=${op}&epoch=${at}`, "POST", {
      path: "a.ts",
      reviewed,
      expectedHead: initial.head,
      mode: "shown",
    });
  const marked = await answer(await mark("op-mark", true));
  await answer(
    await send(base, `${PATH}/review/undo?op=op-undo&epoch=${epoch}`, "POST", {
      transactionId: marked.transactionId,
      mode: "shown",
    }),
  );
  // Released twice: the ownership that registered the ids is no longer the last one released,
  // so only the review state's receipts can answer them.
  await owners.release(KEY);
  await epochOf(base);
  await owners.release(KEY);
  const next = await epochOf(base);
  assert.notEqual(next, epoch);
  const status = async (op: string) =>
    (await answer(await fetch(`${base}${PATH}/review/ops/${op}?epoch=${epoch}`))).status;
  assert.equal(await status("op-mark"), "committed");
  assert.equal(await status("op-undo"), "committed");
  // 256 newer receipts push the mark's out: it is then unknown, never committed or refused.
  for (let i = 0; i < 256; i += 1) {
    // oxlint-disable-next-line no-await-in-loop -- one write after another, as a reviewer makes them
    await answer(await mark(`op-${String(i)}`, i % 2 === 0, next));
  }
  await owners.release(KEY);
  await epochOf(base);
  assert.equal(await status("op-mark"), "unknown-owner");
});

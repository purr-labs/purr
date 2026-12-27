// The demo provider, served as the launcher registers it: its change offered on the landing
// page, opened with no account, its author's push and reset declared, and its merge made through
// the same durable merge path every local change takes.

import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import * as fsp from "node:fs/promises";
import { dirname, join } from "node:path";
import {
  CLIENT_PROTOCOL,
  CLIENT_PROTOCOL_HEADER,
  DEMO_PROVIDER,
  newOperationId,
  type ArtifactSearchPayload,
} from "@purr/api-types";
import { plainQuery } from "@purr/search-query";
import {
  ARTIFACT_FRAME_CSP,
  FRAME_HELPER_SCRIPT,
  insertFrameHelper,
} from "../src/artifacts/frame.ts";
import { createPrOwners, type PrOwners } from "../src/prOwners.ts";
import { RELEASED_OPERATIONS_MAX_AGE_MS } from "../src/operations.ts";
import type { LocalProviderRegistration } from "../src/providers/dispatch.ts";
import {
  DEMO_COLUMN,
  DEMO_NUMBER,
  VIEWER,
  demoChangeName,
  demoRegistration,
} from "../src/providers/demo/provider.ts";
import { demoRepository, type DemoRepository } from "../src/providers/demo/repository.ts";
import { demoScenariosDir, loadDemoScenario } from "../src/providers/demo/scenarios.ts";
import {
  localChangeDir,
  localChangeFiles,
  localOriginDir,
} from "../src/providers/local/namespace.ts";
import { pruneRetiredLocalChanges, RETIRED_KEPT } from "../src/providers/local/retired.ts";
import * as localState from "../src/providers/local/state.ts";
import { startServer } from "../src/server.ts";
import { fakeGitHub } from "./helpers/fakeGitHub.ts";
import { fetchWithoutClient } from "./helpers/currentClient.ts";
import { builderGit } from "./helpers/fixtureGit.ts";
import { withEnv } from "./helpers/env.ts";
import { tmpDir } from "./helpers/tmp.ts";
import { localKey } from "./helpers/changeKeys.ts";

/** TypeScript's scenario, and the name its change goes by: what the provider offers it as. */
const TYPESCRIPT = await loadDemoScenario(join(demoScenariosDir(), "typescript"));
const DEMO_NAME = demoChangeName(TYPESCRIPT);
const TITLE = TYPESCRIPT.change.title;
const LOCATOR = `${DEMO_PROVIDER}:local:${DEMO_NAME}#1`;
const PATH = `/api/pr/${encodeURIComponent(LOCATOR)}`;
/** The change a reset makes in the first one's place. */
const NEXT_LOCATOR = `${DEMO_PROVIDER}:local:${DEMO_NAME}#2`;
const NEXT_PATH = `/api/pr/${encodeURIComponent(NEXT_LOCATOR)}`;

interface Answer {
  code?: string;
  status?: string;
  replacedBy?: { locator: string };
  receipt?: { replacedBy?: { locator: string } };
  summary?: { reviewed: number };
  notes?: unknown[];
  head?: string;
  base?: string;
  commits?: { oid: string }[];
  capabilities?: Record<string, boolean>;
  provider?: {
    demo?: {
      pushed: boolean;
      merged: boolean;
      pushRefusal: string | null;
      targets: { movedTarget: { path: string } };
    };
  };
  stamp?: { epoch: number };
  lastReview?: { reviewedOid: string; state: string; status: string } | null;
  pending?: { id: string; body: string } | null;
  localChanges?: {
    ref: { locator: string };
    title: string;
    tour: boolean;
    scenario?: { id: string; language: string };
  }[];
  threads?: { path: string; isResolved: boolean; isOutdated: boolean }[];
  pr?: { state: string; lifecycle?: { merged: { commitOid: string | null } | null } };
  timeline?: { type: string; mergeRefName?: string }[];
  hunks?: unknown[];
  files?: { path: string }[];
  artifacts?: ListedArtifact[];
  format?: string;
  source?: string;
  previewToken?: string;
  body?: string;
}

/** TypeScript's scenario's origin, as the provider builds it. */
const tsRepository = (): Promise<DemoRepository> => demoRepository(TYPESCRIPT, DEMO_NAME);

/** The offers of TypeScript's scenario: other scenarios' offers are their own. */
const tsOffers = (boot: Answer): NonNullable<Answer["localChanges"]> =>
  (boot.localChanges ?? []).filter((offer) => offer.scenario?.id === "typescript");

const ownStorage = (t: TestContext): void =>
  withEnv(t, {
    PURR_STATE_DIR: tmpDir(t, "purr-demo-state-"),
    PURR_CACHE_DIR: tmpDir(t, "purr-demo-cache-"),
    PURR_GC: "0",
  });

/** A server with the demo registered as the launcher registers it, and GitHub signed in. */
const serve = async (
  t: TestContext,
  owners: PrOwners = createPrOwners(),
  registration: LocalProviderRegistration = demoRegistration(),
): Promise<{ base: string; owners: PrOwners; close: () => Promise<void> }> => {
  const gh = fakeGitHub(t, { login: "octocat" });
  const server = await startServer({
    initial: null,
    port: 0,
    open: false,
    github: gh.github,
    connectivity: gh.connectivity,
    owners,
    providers: new Map([[DEMO_PROVIDER, registration]]),
  });
  t.after(() => server.close());
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  return {
    base: `http://127.0.0.1:${address.port}`,
    owners,
    close: () =>
      new Promise<void>((done) => {
        server.close(() => done());
      }),
  };
};

const answer = async (res: Response, status = 200): Promise<Answer> => {
  const text = await res.text();
  assert.equal(res.status, status, text);
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- the server's own JSON answer
  return JSON.parse(text) as Answer;
};

const get = async (base: string, tail: string): Promise<Answer> =>
  answer(await fetch(`${base}${PATH}${tail}`));

const post = (base: string, tail: string, body: unknown): Promise<Response> =>
  fetchWithoutClient(`${base}${PATH}${tail}`, {
    method: "POST",
    headers: { "Content-Type": "application/json", [CLIENT_PROTOCOL_HEADER]: CLIENT_PROTOCOL },
    body: JSON.stringify(body),
  });

void test("the landing data offers TypeScript's change first, by its legacy ref, with its tour and scenario", async (t) => {
  ownStorage(t);
  const { base } = await serve(t);
  const boot = await answer(await fetch(`${base}/api/boot`));
  const first = boot.localChanges?.[0];
  assert.deepEqual(
    first && {
      locator: first.ref.locator,
      title: first.title,
      tour: first.tour,
      scenario: first.scenario,
    },
    {
      locator: LOCATOR,
      title: TITLE,
      tour: true,
      scenario: { id: "typescript", language: "TypeScript" },
    },
  );
  // Every scenario's offer names its own: the tour follows a reset by it.
  assert.ok(boot.localChanges?.every((offer) => offer.tour && offer.scenario !== undefined));
});

void test("the demo's change opens with no account: three commits, its reviewers' threads, its tour's places", async (t) => {
  ownStorage(t);
  const { base } = await serve(t);
  const repo = await tsRepository();
  const session = await get(base, "/session");
  assert.equal(session.head, repo.initialHead);
  assert.deepEqual(
    session.commits?.map(({ oid }) => oid),
    repo.initialCommits,
  );
  assert.deepEqual(
    { pushed: session.provider?.demo?.pushed, merged: session.provider?.demo?.merged },
    { pushed: false, merged: false },
  );
  assert.equal(session.provider?.demo?.targets.movedTarget.path, "src/auth/validator.ts");
  assert.deepEqual(session.capabilities, DEMO_COLUMN);
  const { threads } = await get(base, "/review");
  assert.deepEqual(
    threads?.map(({ path, isResolved }) => ({ path, isResolved })),
    [
      { path: "src/cache/ttlStore.ts", isResolved: false },
      { path: "src/auth/middleware.ts", isResolved: false },
      { path: "src/auth/validator.ts", isResolved: true },
    ],
  );
});

void test("demo PR advertises artifacts", async (t) => {
  ownStorage(t);
  const { base } = await serve(t);
  assert.equal(DEMO_COLUMN.artifacts, true);
  assert.equal((await get(base, "/session")).capabilities?.artifacts, true);
});

interface ListedArtifact {
  key: string;
  number: number | null;
  format: string;
  selected: { fingerprint: string; relation: string; createdBy: { isBot: boolean } | null } | null;
  newest: { fingerprint: string; relation: string; title: string };
  webUrl: string | null;
}
const listed = async (base: string, tail: string): Promise<ListedArtifact[]> =>
  (await get(base, tail)).artifacts ?? [];

void test("the demo's artifacts are searched, and loaded, on its own change", async (t) => {
  ownStorage(t);
  const { base } = await serve(t);
  const rows = await listed(base, "/artifacts/newest");
  const versions = rows.map(({ key, newest }) => ({ key, fingerprint: newest.fingerprint }));
  assert.ok(versions.length > 0);
  const ask = async (route: string): Promise<ArtifactSearchPayload> => {
    const res = await post(base, `/artifacts/${route}`, { versions, query: plainQuery("e") });
    const text = await res.text();
    assert.equal(res.status, 200, text);
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- the server's own JSON answer
    return JSON.parse(text) as ArtifactSearchPayload;
  };
  const found = await ask("search");
  assert.ok(found.total > 0);
  assert.deepEqual(found.notSearched, []);
  assert.deepEqual(await ask("load"), found);
});

void test("demo artifacts list at head and at commit 0", async (t) => {
  ownStorage(t);
  const { base } = await serve(t);
  const commits = ((await get(base, "/session")).commits ?? []).map(({ oid }) => oid);
  const at = (rows: ListedArtifact[], number: number): ListedArtifact => {
    const row = rows.find((candidate) => candidate.number === number);
    assert.ok(row, `artifact ${number}`);
    return row;
  };

  const head = await listed(base, "/artifacts?scope=head");
  assert.deepEqual(
    head.map((row) => [row.number, row.format, row.newest.title]),
    [
      [1, "markdown", "Review guide"],
      [2, "html", "Visual diff"],
    ],
  );
  assert.equal(at(head, 1).selected?.relation, "pr-wide");
  assert.equal(at(head, 2).selected?.relation, "this-commit");
  assert.equal(at(head, 1).webUrl, null);
  assert.equal(at(head, 1).selected?.createdBy?.isBot, false);

  // Commit 0: the guide is PR-wide (its last unassociated version), the visual diff its v1.
  const first = await listed(base, `/artifacts?scope=${commits[0]}`);
  assert.equal(at(first, 1).selected?.relation, "pr-wide");
  assert.equal(at(first, 2).selected?.relation, "this-commit");
  assert.notEqual(at(first, 2).selected?.fingerprint, at(head, 2).selected?.fingerprint);
  // A commit no version names, and no unassociated version of the artifact: no selected version.
  const middle = await listed(base, `/artifacts?scope=${commits[1]}`);
  assert.equal(at(middle, 2).selected, null);
  assert.equal(at(middle, 1).selected?.relation, "pr-wide");

  // The newest list names each artifact's last version.
  const newest = await listed(base, "/artifacts/newest");
  assert.equal(at(newest, 2).newest.fingerprint, at(head, 2).selected?.fingerprint);
});

void test("demo html content has source and a previewToken", async (t) => {
  ownStorage(t);
  const { base } = await serve(t);
  const rows = await listed(base, "/artifacts?scope=head");
  const html = rows.find((row) => row.format === "html");
  assert.ok(html?.selected);
  const content = await get(
    base,
    `/artifacts/${encodeURIComponent(html.key)}/content?fingerprint=${html.selected.fingerprint}`,
  );
  assert.equal(content.format, "html");
  const source = content.source ?? "";
  assert.match(source, /^<!doctype html>/i);
  assert.ok(!/<script/i.test(source));
  assert.equal(typeof content.previewToken, "string");
  assert.notEqual(content.previewToken, "");

  const guide = rows.find((row) => row.format === "markdown");
  assert.ok(guide?.selected);
  const md = await get(
    base,
    `/artifacts/${encodeURIComponent(guide.key)}/content?fingerprint=${guide.selected.fingerprint}`,
  );
  assert.match(md.body ?? "", /> \[!NOTE\]/);
  assert.match(md.body ?? "", /\[\^1\]/);
});

void test("demo html preview token opens its frame document; a forged one, or one for another change, does not", async (t) => {
  ownStorage(t);
  const { base } = await serve(t);
  const rows = await listed(base, "/artifacts?scope=head");
  const html = rows.find((row) => row.format === "html");
  assert.ok(html?.selected);
  const content = await get(
    base,
    `/artifacts/${encodeURIComponent(html.key)}/content?fingerprint=${html.selected.fingerprint}`,
  );
  const frame = await fetch(`${base}${PATH}/artifact-frame/${content.previewToken}`);
  const doc = await frame.text();
  assert.equal(frame.status, 200, doc);
  assert.equal(frame.headers.get("content-security-policy"), ARTIFACT_FRAME_CSP);
  assert.equal(doc, insertFrameHelper(content.source ?? ""));
  assert.ok(doc.indexOf(FRAME_HELPER_SCRIPT) > 0, "after the doctype");
  const forged = await fetch(`${base}${PATH}/artifact-frame/${content.previewToken}x`);
  assert.equal(forged.status, 404, await forged.text());
  // The change a reset makes in its place is another change: the token names the first.
  await answer(await post(base, "/demo/reset", {}));
  const elsewhere = await fetch(`${base}${NEXT_PATH}/artifact-frame/${content.previewToken}`);
  assert.equal(elsewhere.status, 404, await elsewhere.text());
});

void test("the same content makes the same commits on every machine", async (t) => {
  ownStorage(t);
  const first = await tsRepository();
  withEnv(t, { PURR_STATE_DIR: tmpDir(t, "purr-demo-again-") });
  const second = await tsRepository();
  assert.notEqual(first.dir, second.dir);
  assert.deepEqual(
    [first.main, first.initialHead, first.pushedHead],
    [second.main, second.initialHead, second.pushedHead],
  );
});

void test("the author's push rebases the change onto main and lands a fix, read since the viewer's review", async (t) => {
  ownStorage(t);
  const { base } = await serve(t);
  const repo = await tsRepository();
  await get(base, "/session");
  await answer(await post(base, "/demo/push", {}));
  const session = await get(base, "/session");
  assert.equal(session.head, repo.pushedHead);
  assert.deepEqual(
    session.commits?.map(({ oid }) => oid),
    repo.pushedCommits,
  );
  assert.equal(session.provider?.demo?.pushed, true);
  // The viewer's review of the first version is what "since my review" reads from.
  assert.equal(session.lastReview?.reviewedOid, repo.initialHead);
  assert.equal(session.lastReview?.status, "changes");
  // The clamp the reviewer asked for landed: her thread is outdated now.
  const { threads } = await get(base, "/review");
  assert.equal(threads?.[0]?.isOutdated, true);
});

/** Every ref in the demo's origin, each with the commit it names. */
const originRefs = (): string =>
  builderGit(
    "-C",
    localOriginDir(DEMO_PROVIDER, DEMO_NAME),
    "for-each-ref",
    "--format=%(refname) %(objectname)",
  );

void test("the demo's merge records the change merged in its own state: no commit is made and no ref moves", async (t) => {
  ownStorage(t);
  const owners = createPrOwners();
  const { base } = await serve(t, owners);
  const repo = await tsRepository();
  await get(base, "/session");
  await answer(await post(base, "/demo/push", {}));
  const refs = originRefs();
  await answer(await post(base, "/demo/merge", {}));
  assert.equal(originRefs(), refs);
  const session = await get(base, "/session");
  // Merged after the push: both stand.
  assert.deepEqual(
    { pushed: session.provider?.demo?.pushed, merged: session.provider?.demo?.merged },
    { pushed: true, merged: true },
  );
  assert.equal(session.pr?.state, "MERGED");
  assert.equal(session.pr?.lifecycle?.merged?.commitOid, null);
  // Its head, base and commits read as before.
  assert.equal(session.head, repo.pushedHead);
  assert.equal(session.base, repo.main);
  assert.deepEqual(
    session.commits?.map(({ oid }) => oid),
    repo.pushedCommits,
  );
  const { timeline } = await get(base, "/review");
  assert.deepEqual(
    timeline?.filter((event) => event.type === "merged").map((event) => event.mergeRefName),
    ["main"],
  );
  // There is no merge box to offer it: the demo merges through its own operation only.
  assert.equal((await answer(await fetch(`${base}${PATH}/merge`), 404)).code, "unsupported");
  // A second merge changes nothing, and a restart keeps it.
  await answer(await post(base, "/demo/merge", {}));
  assert.equal((await get(base, "/review")).timeline?.filter((e) => e.type === "merged").length, 1);
  await owners.release(localKey(LOCATOR));
  const again = await serve(t);
  assert.equal((await get(again.base, "/session")).provider?.demo?.merged, true);
});

void test("the push adds no review: the viewer's own verdict stays their last review", async (t) => {
  ownStorage(t);
  const { base } = await serve(t);
  const repo = await tsRepository();
  await get(base, "/session");
  await answer(
    await post(base, "/review/submit", { event: "REQUEST_CHANGES", body: "Please clamp it." }),
  );
  await answer(await post(base, "/demo/push", {}));
  const session = await get(base, "/session");
  assert.equal(session.lastReview?.state, "CHANGES_REQUESTED");
  assert.equal(session.lastReview?.reviewedOid, repo.initialHead);
});

void test("a push after the merge is refused with why, and nothing is pushed", async (t) => {
  ownStorage(t);
  const { base } = await serve(t);
  await get(base, "/session");
  await answer(await post(base, "/demo/merge", {}));
  const refused = await post(base, "/demo/push", {});
  const text = await refused.text();
  assert.equal(refused.status, 400, text);
  assert.ok(text.includes("merged"), text);
  assert.equal((await get(base, "/session")).provider?.demo?.pushed, false);
});

void test("the session answers why a push is refused, by the rule the push itself enforces", async (t) => {
  ownStorage(t);
  const { base } = await serve(t);
  const refusal = async (): Promise<string | null | undefined> =>
    (await get(base, "/session")).provider?.demo?.pushRefusal;
  assert.equal(await refusal(), null);
  await answer(await post(base, "/demo/push", {}));
  assert.equal(await refusal(), "pushed");
  assert.equal((await post(base, "/demo/push", {})).status, 400);
  await answer(await post(base, "/demo/merge", {}));
  assert.equal(await refusal(), "merged");
});

/** `tail` of `path`'s change, as a window still showing it reads it: the raw answer. */
const read = (base: string, path: string, tail: string): Promise<Response> =>
  fetch(`${base}${path}${tail}`);

/** Whether `res` is the refusal of a change the provider does not serve. */
const assertGone = async (res: Response): Promise<void> => {
  const text = await res.text();
  assert.equal(res.status, 404, text);
  assert.ok(text.includes(`"code":"unserved-change"`), text);
};

/** `tail` sent to `path`'s change as one write under a fresh operation id at `epoch`. */
const writeTo = (
  base: string,
  path: string,
  method: string,
  tail: string,
  epoch: number,
  body?: unknown,
  op: string = newOperationId(),
): Promise<Response> =>
  fetchWithoutClient(`${base}${path}${tail}?op=${encodeURIComponent(op)}&epoch=${epoch}`, {
    method,
    headers: { "Content-Type": "application/json", [CLIENT_PROTOCOL_HEADER]: CLIENT_PROTOCOL },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });

void test("a reset makes a new change in the demo's place, as first opened: the landing data offers it, and the old one is gone", async (t) => {
  ownStorage(t);
  const { base } = await serve(t);
  const repo = await tsRepository();
  await get(base, "/session");
  await answer(await post(base, "/demo/push", {}));
  await answer(await post(base, "/demo/merge", {}));
  await answer(await post(base, "/demo/reset", {}));
  const boot = await answer(await fetch(`${base}/api/boot`));
  assert.deepEqual(
    tsOffers(boot).map(({ ref, tour }) => ({ locator: ref.locator, tour })),
    [{ locator: NEXT_LOCATOR, tour: true }],
  );
  await assertGone(await read(base, PATH, "/session"));
  const session = await answer(await read(base, NEXT_PATH, "/session"));
  assert.equal(session.head, repo.initialHead);
  assert.deepEqual(
    { pushed: session.provider?.demo?.pushed, merged: session.provider?.demo?.merged },
    { pushed: false, merged: false },
  );
  assert.equal(session.pr?.state, "OPEN");
  // Back to the viewer's review of the first version, with nothing since it.
  assert.equal(session.lastReview?.reviewedOid, repo.initialHead);
  assert.notEqual(session.lastReview?.status, "changes");
  const { timeline } = await answer(await read(base, NEXT_PATH, "/review"));
  assert.equal(
    timeline?.some((event) => event.type === "merged"),
    false,
  );
});

/** The conversation's comments of `path`'s change that someone wrote here, by body. */
const writtenHere = async (base: string, path: string): Promise<string[]> => {
  const review = await answer(await read(base, path, "/review"));
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- the server's own review answer
  return (review as unknown as { conversation: { author: string; body: string }[] }).conversation
    .filter((comment) => comment.author === VIEWER)
    .map((comment) => comment.body);
};

void test("an edit window A made before a reset, sent after it, is refused, and the new change is untouched", async (t) => {
  ownStorage(t);
  const { base } = await serve(t);
  await get(base, "/session");
  const conversation = async (): Promise<{ id: string; body: string }[]> =>
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- the server's own review answer
    ((await get(base, "/review")) as unknown as { conversation: { id: string; body: string }[] })
      .conversation;
  await answer(await post(base, "/review/conversation", { body: "before the reset" }));
  const before = (await conversation()).find((c) => c.body === "before the reset");
  assert.ok(before);
  await answer(await post(base, "/demo/reset", {}));
  await answer(
    await fetchWithoutClient(`${base}${NEXT_PATH}/review/conversation`, {
      method: "POST",
      headers: { "Content-Type": "application/json", [CLIENT_PROTOCOL_HEADER]: CLIENT_PROTOCOL },
      body: JSON.stringify({ body: "after the reset" }),
    }),
  );
  // Window A's edit of its comment, queued before the reset and sent after it.
  const late = await fetchWithoutClient(`${base}${PATH}/review/conversation`, {
    method: "PATCH",
    headers: { "Content-Type": "application/json", [CLIENT_PROTOCOL_HEADER]: CLIENT_PROTOCOL },
    body: JSON.stringify({ id: before.id, body: "a late edit" }),
  });
  await assertGone(late);
  assert.deepEqual(await writtenHere(base, NEXT_PATH), ["after the reset"]);
});

void test("a body save queued in the browser across a reset is refused, and the new change has no pending review", async (t) => {
  ownStorage(t);
  const { base } = await serve(t);
  const epoch = (await get(base, "/session")).stamp?.epoch;
  assert.ok(epoch !== undefined);
  await answer(await writeTo(base, PATH, "POST", "/review/body", epoch, { body: "review one" }));
  await answer(await writeTo(base, PATH, "POST", "/demo/reset", epoch, {}));
  const next = (await answer(await read(base, NEXT_PATH, "/session"))).stamp?.epoch;
  assert.ok(next !== undefined);
  // Window A's save of its review's body, sent under the change it was typed in.
  await assertGone(
    await writeTo(base, PATH, "POST", "/review/body", epoch, { body: "review one, edited" }),
  );
  assert.equal((await answer(await read(base, NEXT_PATH, "/review"))).pending, null);
});

/** Bun's `spyOn`, loaded by name so the file stays a `node:test` module. */
const bunSpyOn = async (): Promise<
  <T extends object, K extends keyof T>(
    on: T,
    name: K,
  ) => { mockImplementation: (run: T[K]) => void; mockRestore: () => void }
> => {
  const runner = "bun:test";
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- Bun's test module, untyped here
  return ((await import(runner)) as { spyOn: Awaited<ReturnType<typeof bunSpyOn>> }).spyOn;
};

/**
 * Parks the next new change's publication (`publishLocalChange`) once it is written whole in its
 * staging directory, just before the rename that publishes it: `parked` settles then, and the
 * rename runs once `letThrough` is called.
 */
const parkPublish = async (
  t: TestContext,
): Promise<{ parked: Promise<void>; letThrough: () => void }> => {
  const spyOn = await bunSpyOn();
  const rename = fsp.rename;
  let entered!: () => void;
  const parked = new Promise<void>((done) => {
    entered = done;
  });
  let letThrough!: () => void;
  const through = new Promise<void>((done) => {
    letThrough = done;
  });
  const renames = spyOn(fsp, "rename");
  t.after(() => renames.mockRestore());
  renames.mockImplementation(async (from, to) => {
    if (String(from).includes(".publishing-")) {
      entered();
      await through;
    }
    return await rename(from, to);
  });
  return { parked, letThrough };
};

/** Polls `check` until it holds, failing after a few seconds. */
const eventually = async (check: () => boolean, what: string): Promise<void> => {
  for (let tries = 0; !check(); tries++) {
    assert.ok(tries < 200, what);
    await new Promise((done) => setTimeout(done, 25));
  }
};

void test("a reset publishes the new change only once it is whole: another process never finds it half made, and what it writes there stays", async (t) => {
  ownStorage(t);
  const a = await serve(t);
  const epoch = (await get(a.base, "/session")).stamp?.epoch;
  assert.ok(epoch !== undefined);
  const { parked, letThrough } = await parkPublish(t);
  const reset = writeTo(a.base, PATH, "POST", "/demo/reset", epoch, {});
  await parked;
  // A second process sharing the storage, while the reset has written the new change but not
  // published it: it still offers the first change, and the new one is not there to take.
  const b = await serve(t, createPrOwners());
  const offered = await answer(await fetch(`${b.base}/api/boot`));
  assert.deepEqual(
    tsOffers(offered).map(({ ref }) => ref.locator),
    [LOCATOR],
  );
  await assertGone(await read(b.base, NEXT_PATH, "/session"));
  letThrough();
  await answer(await reset);
  // Published: B takes it and writes to it, and nothing the reset does after overwrites that.
  const next = (await answer(await read(b.base, NEXT_PATH, "/session"))).stamp?.epoch;
  assert.ok(next !== undefined);
  await answer(await writeTo(b.base, NEXT_PATH, "POST", "/review/body", next, { body: "B's" }));
  await new Promise((done) => setTimeout(done, 100));
  assert.equal((await answer(await read(b.base, NEXT_PATH, "/review"))).pending?.body, "B's");
});

void test("a reset answers the change it made, and a lookup of its lost answer settles on the old change with that change's ref", async (t) => {
  ownStorage(t);
  const { base } = await serve(t);
  const epoch = (await get(base, "/session")).stamp?.epoch;
  assert.ok(epoch !== undefined);
  const op = newOperationId();
  const reset = await answer(await writeTo(base, PATH, "POST", "/demo/reset", epoch, {}, op));
  assert.equal(reset.replacedBy?.locator, NEXT_LOCATOR);
  const looked = await answer(
    await read(base, PATH, `/review/ops/${encodeURIComponent(op)}?epoch=${epoch}`),
  );
  assert.equal(looked.status, "committed");
  assert.equal(looked.receipt?.replacedBy?.locator, NEXT_LOCATOR);
});

void test("a process stopped once the new change is published, before it answered, leaves one active demo, and a lookup on the old change finds the reset without anyone opening the new one", async (t) => {
  ownStorage(t);
  const first = await serve(t);
  const epoch = (await get(first.base, "/session")).stamp?.epoch;
  assert.ok(epoch !== undefined);
  await first.close();
  // All the stopped reset left: the new change, published, naming the change and operation.
  const op = newOperationId();
  // No data yet: the demo reads it as first opened.
  const made = await localState.publishLocalChange(DEMO_PROVIDER, DEMO_NAME, null, {
    number: DEMO_NUMBER,
    op,
  });
  assert.equal(made, 2);

  const { base } = await serve(t);
  const looked = await answer(
    await read(base, PATH, `/review/ops/${encodeURIComponent(op)}?epoch=${epoch}`),
  );
  assert.equal(looked.status, "committed");
  assert.equal(looked.receipt?.replacedBy?.locator, NEXT_LOCATOR);
  // Nobody opened the new change for that: it holds no ownership or review yet.
  assert.equal(existsSync(localChangeFiles(DEMO_PROVIDER, DEMO_NAME, 2).owner), false);
  const boot = await answer(await fetch(`${base}/api/boot`));
  assert.deepEqual(
    tsOffers(boot).map(({ ref }) => ref.locator),
    [NEXT_LOCATOR],
  );
  await assertGone(await read(base, PATH, "/session"));
});

void test("the new change records no receipt under the reset's id: a lookup there with it is not committed", async (t) => {
  ownStorage(t);
  const { base } = await serve(t);
  const epoch = (await get(base, "/session")).stamp?.epoch;
  assert.ok(epoch !== undefined);
  const op = newOperationId();
  await answer(await writeTo(base, PATH, "POST", "/demo/reset", epoch, {}, op));
  const next = (await answer(await read(base, NEXT_PATH, "/session"))).stamp?.epoch;
  assert.ok(next !== undefined);
  for (const at of [epoch, next]) {
    const looked = await answer(
      await read(base, NEXT_PATH, `/review/ops/${encodeURIComponent(op)}?epoch=${at}`),
    );
    assert.notEqual(looked.status, "committed");
  }
});

/** A file of the demo's change. */
const MARKED_PATH = "src/cache/ttlStore.ts";

/** A mark of `MARKED_PATH`, reviewed, at `session`'s head. */
const markOf = (session: Answer): Record<string, unknown> => ({
  mode: "shown",
  scope: "head",
  expectedBase: session.base,
  expectedHead: session.head,
  changes: [],
  files: [{ path: MARKED_PATH, reviewed: true }],
});

void test("a mark's outcome before a reset is still found under its id: while the old change is held, after it is let go, and (committed) after a restart; never on the new change", async (t) => {
  ownStorage(t);
  const owners = createPrOwners();
  // The old change stays held until the test lets it go.
  const release = owners.release.bind(owners);
  let letGo!: () => void;
  const held = new Promise<void>((done) => {
    letGo = done;
  });
  owners.release = async (key) => {
    await held;
    await release(key);
  };
  const first = await serve(t, owners);
  const session = await get(first.base, "/session");
  const epoch = session.stamp?.epoch;
  assert.ok(epoch !== undefined);
  const op = newOperationId();
  await answer(await writeTo(first.base, PATH, "POST", "/marks/batch", epoch, markOf(session), op));
  // And one refused: made at a head the change is not at. Only the ownership records that.
  const refusedOp = newOperationId();
  const stale = { ...markOf(session), expectedHead: "0".repeat(40) };
  const refused = await writeTo(first.base, PATH, "POST", "/marks/batch", epoch, stale, refusedOp);
  assert.ok(!refused.ok, await refused.text());
  await answer(await writeTo(first.base, PATH, "POST", "/demo/reset", epoch, {}));
  const lookup = async (base: string, path: string, id = op): Promise<string | undefined> =>
    (await answer(await read(base, path, `/review/ops/${encodeURIComponent(id)}?epoch=${epoch}`)))
      .status;
  assert.ok(owners.holds(localKey(LOCATOR)));
  assert.equal(await lookup(first.base, PATH), "committed");
  assert.equal(await lookup(first.base, PATH, refusedOp), "refused");
  assert.notEqual(await lookup(first.base, NEXT_PATH), "committed");
  letGo();
  await eventually(() => !owners.holds(localKey(LOCATOR)), "the old change is let go");
  assert.equal(await lookup(first.base, PATH), "committed");
  assert.equal(await lookup(first.base, PATH, refusedOp), "refused");
  await first.close();
  const { base } = await serve(t);
  assert.equal(await lookup(base, PATH), "committed");
  assert.notEqual(await lookup(base, NEXT_PATH), "committed");
});

void test("a note, a mark and a body save queued behind a reset are each refused, and land on neither change", async (t) => {
  ownStorage(t);
  const { base } = await serve(t);
  const session = await get(base, "/session");
  const epoch = session.stamp?.epoch;
  assert.ok(epoch !== undefined);
  const repo = await tsRepository();
  const blobSha = builderGit("-C", repo.dir, "rev-parse", `${repo.initialHead}:${MARKED_PATH}`);
  const { parked, letThrough } = await parkPublish(t);
  const reset = writeTo(base, PATH, "POST", "/demo/reset", epoch, {});
  await parked;
  // Sent while the reset runs: the change is still the active one, so each waits behind it.
  const queued = [
    writeTo(base, PATH, "POST", "/notes", epoch, { blobSha, line: 1, side: "RIGHT", name: "n" }),
    writeTo(base, PATH, "POST", "/marks/batch", epoch, markOf(session)),
    writeTo(base, PATH, "POST", "/review/body", epoch, { body: "queued" }),
  ];
  await new Promise((done) => setTimeout(done, 200));
  letThrough();
  await answer(await reset);
  for (const write of queued) await assertGone(await write);
  const next = await answer(await read(base, NEXT_PATH, "/session"));
  assert.equal(next.summary?.reviewed, 0);
  assert.deepEqual((await answer(await read(base, NEXT_PATH, "/notes"))).notes, []);
  assert.equal((await answer(await read(base, NEXT_PATH, "/review"))).pending, null);
});

/** The demo's numbered change directories: of its state, or of its caches and clones. */
const changeDirs = (kind: "state" | "cache"): string[] => {
  // `<root>/<number>` for state, `<root>/<number>/cache` for caches.
  const change = localChangeDir(kind, DEMO_PROVIDER, DEMO_NAME, 1);
  const root = dirname(kind === "state" ? change : dirname(change));
  return existsSync(root) ? readdirSync(root).filter((entry) => /^\d+$/.test(entry)) : [];
};

void test("repeated resets keep one clone: a retired change keeps only its receipts once it is let go", async (t) => {
  ownStorage(t);
  const { base, owners } = await serve(t);
  let epoch = (await get(base, "/session")).stamp?.epoch;
  let path = PATH;
  let locator = LOCATOR;
  const resets = 6;
  for (let n = 1; n <= resets; n++) {
    assert.ok(epoch !== undefined);
    // Something of the reviewer's in each change, for the prune to drop.
    await answer(await writeTo(base, path, "POST", "/review/body", epoch, { body: `round ${n}` }));
    const { replacedBy } = await answer(
      await writeTo(base, path, "POST", "/demo/reset", epoch, {}),
    );
    assert.ok(replacedBy);
    const old = locator;
    await eventually(() => !owners.holds(localKey(old)), "the replaced change is let go");
    locator = replacedBy.locator;
    path = `/api/pr/${encodeURIComponent(locator)}`;
    epoch = (await answer(await read(base, path, "/session"))).stamp?.epoch;
  }
  await eventually(() => changeDirs("cache").length === 1, "one clone is left");
  assert.deepEqual(changeDirs("cache"), [String(resets + 1)]);
  for (let n = 1; n <= resets; n++) {
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- the demo's own stored state
    const meta = JSON.parse(
      readFileSync(localChangeFiles(DEMO_PROVIDER, DEMO_NAME, n).provider, "utf8"),
    ) as { data: unknown };
    assert.equal(meta.data, null);
  }
});

void test("past the newest retired changes kept, a retired change's directory goes once a lookup of it is no longer answered", async (t) => {
  ownStorage(t);
  for (let n = 1; n <= RETIRED_KEPT + 3; n++) {
    await localState.publishLocalChange(DEMO_PROVIDER, DEMO_NAME, null, { number: n });
  }
  const every = Array.from({ length: RETIRED_KEPT + 3 }, (_, at) => at + 2);
  const sorted = (): number[] =>
    changeDirs("state")
      .map(Number)
      .toSorted((a, b) => a - b);
  // Retired just now: each is still inside the window a lookup is answered in, and stays.
  const forget = (): void => {};
  await pruneRetiredLocalChanges(DEMO_PROVIDER, demoRegistration(), () => false, forget);
  assert.deepEqual(sorted(), every);
  const later = (): number => Date.now() + RELEASED_OPERATIONS_MAX_AGE_MS + 1;
  await pruneRetiredLocalChanges(DEMO_PROVIDER, demoRegistration(), () => false, forget, later);
  const kept = changeDirs("state")
    .map(Number)
    .toSorted((a, b) => a - b);
  // The active change and the newest retired ones.
  assert.deepEqual(
    kept,
    Array.from({ length: RETIRED_KEPT + 1 }, (_, at) => at + 4),
  );
});

void test("a successful reset attempts no staging cleanup: the rename that publishes it is its last step", async (t) => {
  ownStorage(t);
  const { base } = await serve(t);
  const epoch = (await get(base, "/session")).stamp?.epoch;
  assert.ok(epoch !== undefined);
  const spyOn = await bunSpyOn();
  const rm = fsp.rm;
  const removes = spyOn(fsp, "rm");
  t.after(() => removes.mockRestore());
  const stagingRemoves: string[] = [];
  removes.mockImplementation(async (path, options) => {
    if (String(path).includes(".publishing-")) stagingRemoves.push(String(path));
    return await rm(path, options);
  });
  const op = newOperationId();
  const reset = await answer(await writeTo(base, PATH, "POST", "/demo/reset", epoch, {}, op));
  assert.equal(reset.replacedBy?.locator, NEXT_LOCATOR);
  assert.deepEqual(stagingRemoves, []);
});

void test("a reset whose new change cannot be looked up afterwards still answers it, built from what it published, and its lookup is committed", async (t) => {
  ownStorage(t);
  const registration = demoRegistration();
  const lookup = registration.lookup.bind(registration);
  const failing: LocalProviderRegistration = {
    ...registration,
    lookup: async (name, number) => {
      if (number === 2) throw new Error("the provider is unavailable");
      return await lookup(name, number);
    },
  };
  const first = await serve(t, createPrOwners(), failing);
  const epoch = (await get(first.base, "/session")).stamp?.epoch;
  assert.ok(epoch !== undefined);
  const op = newOperationId();
  const reset = await answer(await writeTo(first.base, PATH, "POST", "/demo/reset", epoch, {}, op));
  assert.equal(reset.replacedBy?.locator, NEXT_LOCATOR);
  const lookupReset = async (base: string): Promise<Answer> =>
    await answer(await read(base, PATH, `/review/ops/${encodeURIComponent(op)}?epoch=${epoch}`));
  const held = await lookupReset(first.base);
  assert.equal(held.status, "committed");
  assert.equal(held.receipt?.replacedBy?.locator, NEXT_LOCATOR);
  // Restarted, the lookup reads the published record, and still cannot look the new change up.
  await first.close();
  await eventually(() => !first.owners.holds(localKey(LOCATOR)), "the old change is let go");
  const { base } = await serve(t, createPrOwners(), failing);
  const stored = await lookupReset(base);
  assert.equal(stored.status, "committed");
  assert.equal(stored.receipt?.replacedBy?.locator, NEXT_LOCATOR);
});

void test("a mark's outcome is still found by a poll running across more resets than the retired changes kept", async (t) => {
  ownStorage(t);
  const { base, owners } = await serve(t);
  const session = await get(base, "/session");
  const first = session.stamp?.epoch;
  assert.ok(first !== undefined);
  const op = newOperationId();
  await answer(await writeTo(base, PATH, "POST", "/marks/batch", first, markOf(session), op));
  const lookup = async (): Promise<string | undefined> =>
    (await answer(await read(base, PATH, `/review/ops/${encodeURIComponent(op)}?epoch=${first}`)))
      .status;
  let epoch: number | undefined = first;
  let locator = LOCATOR;
  let path = PATH;
  for (let n = 1; n <= RETIRED_KEPT + 2; n++) {
    assert.ok(epoch !== undefined);
    const { replacedBy } = await answer(
      await writeTo(base, path, "POST", "/demo/reset", epoch, {}),
    );
    assert.ok(replacedBy);
    const old = locator;
    await eventually(() => !owners.holds(localKey(old)), "the replaced change is let go");
    locator = replacedBy.locator;
    path = `/api/pr/${encodeURIComponent(locator)}`;
    epoch = (await answer(await read(base, path, "/session"))).stamp?.epoch;
    assert.equal(await lookup(), "committed", `after reset ${n}`);
  }
});

void test("a change its provider does not serve at startup, with no change published in its place, keeps everything of it", async (t) => {
  ownStorage(t);
  const first = await serve(t);
  const epoch = (await get(first.base, "/session")).stamp?.epoch;
  assert.ok(epoch !== undefined);
  const repo = await tsRepository();
  const blobSha = builderGit("-C", repo.dir, "rev-parse", `${repo.initialHead}:${MARKED_PATH}`);
  const note = { blobSha, line: 1, side: "RIGHT", name: "kept" };
  await answer(await writeTo(first.base, PATH, "POST", "/notes", epoch, note));
  await first.close();
  await first.owners.release(localKey(LOCATOR));
  // The provider finds nothing at startup (unavailable, say), yet still offers its name.
  const unavailable: LocalProviderRegistration = {
    ...demoRegistration(),
    lookup: async () => null,
  };
  await serve(t, createPrOwners(), unavailable);
  await pruneRetiredLocalChanges(
    DEMO_PROVIDER,
    unavailable,
    () => false,
    () => {},
    () => Date.now() * 2,
  );
  const { base } = await serve(t);
  const { notes } = await answer(await read(base, PATH, "/notes"));
  assert.equal(notes?.length, 1);
});

void test("two state directories sharing one cache directory: a reset's prune in one leaves the other's clone", async (t) => {
  ownStorage(t);
  const cache = tmpDir(t, "purr-demo-shared-cache-");
  const stateA = tmpDir(t, "purr-demo-state-a-");
  const stateB = tmpDir(t, "purr-demo-state-b-");
  const cloneOf = (number: number): string =>
    dirname(localChangeDir("cache", DEMO_PROVIDER, DEMO_NAME, number));
  // B opens its demo, and its clone is made.
  withEnv(t, { PURR_STATE_DIR: stateB, PURR_CACHE_DIR: cache });
  const b = await serve(t);
  await get(b.base, "/session");
  await b.close();
  const clonedB = cloneOf(1);
  assert.ok(existsSync(clonedB));
  // A, on its own state, opens its demo, resets it, and prunes the change it retired.
  withEnv(t, { PURR_STATE_DIR: stateA });
  const a = await serve(t);
  const epoch = (await get(a.base, "/session")).stamp?.epoch;
  assert.ok(epoch !== undefined);
  const clonedA = cloneOf(1);
  assert.ok(existsSync(clonedA));
  await answer(await writeTo(a.base, PATH, "POST", "/demo/reset", epoch, {}));
  await eventually(() => !existsSync(clonedA), "A's retired clone is pruned");
  await a.close();
  // B's is untouched, and B reads its change from it.
  withEnv(t, { PURR_STATE_DIR: stateB });
  assert.ok(existsSync(clonedB));
  const again = await serve(t);
  assert.equal((await get(again.base, "/session")).head, (await tsRepository()).initialHead);
});

/** The change's conversation, as its review answers it. */
const conversationOf = async (base: string): Promise<{ id: string; body: string }[]> =>
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- the server's own JSON answer
  ((await get(base, "/review")) as unknown as { conversation: { id: string; body: string }[] })
    .conversation;

void test("state stored for this content is kept across a restart: its comments, push and merge", async (t) => {
  ownStorage(t);
  const first = await serve(t);
  await get(first.base, "/session");
  await answer(await post(first.base, "/review/conversation", { body: "kept across a restart" }));
  await answer(await post(first.base, "/demo/push", {}));
  await answer(await post(first.base, "/demo/merge", {}));
  await first.close();

  const { base } = await serve(t);
  const session = await get(base, "/session");
  assert.equal(session.provider?.demo?.pushed, true);
  assert.equal(session.provider?.demo?.merged, true);
  assert.ok((await conversationOf(base)).some((c) => c.body === "kept across a restart"));
});

void test("the first demo's change (`sandbox`), stored before scenarios, is no longer served, and what was written to it stays", async (t) => {
  ownStorage(t);
  // The first demo's origin and state, as it stored them: version 2, under the bare name.
  const legacyOrigin = localOriginDir(DEMO_PROVIDER, "sandbox");
  await fsp.mkdir(legacyOrigin, { recursive: true });
  builderGit("init", "-q", "--bare", legacyOrigin);
  const legacy = localState.openLocalChangeState<unknown>(DEMO_PROVIDER, "sandbox", 1, () => ({
    data: null,
    refs: {},
  }));
  await legacy.transact(() => ({ data: { version: 2, pushed: true, ids: 7 }, refs: {} }));
  const file = localChangeFiles(DEMO_PROVIDER, "sandbox", 1).provider;
  const stored = readFileSync(file, "utf8");

  const { base } = await serve(t);
  const boot = await answer(await fetch(`${base}/api/boot`));
  assert.deepEqual(
    tsOffers(boot).map(({ ref }) => ref.locator),
    [LOCATOR],
  );
  assert.notEqual(LOCATOR, `${DEMO_PROVIDER}:local:sandbox#1`);
  await assertGone(
    await read(
      base,
      `/api/pr/${encodeURIComponent(`${DEMO_PROVIDER}:local:sandbox#1`)}`,
      "/session",
    ),
  );
  const session = await get(base, "/session");
  assert.equal(session.provider?.demo?.pushed, false);
  assert.equal(readFileSync(file, "utf8"), stored);
});

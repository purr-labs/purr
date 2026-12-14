import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import type { NotesPayload, SessionPayload } from "@purr/api-types";
import * as reviewModule from "../src/review.ts";
import { startPrServer, initRepo, commitFile, postJson } from "./helpers/prServer.ts";

// oxlint-disable-next-line no-unnecessary-type-parameters, no-unsafe-type-assertion -- test-side trust boundary for the server's own JSON responses, mirroring the client's `api<T>`
const json = async <T>(response: Response): Promise<T> => (await response.json()) as T;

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

const setupTestRepo = (t: TestContext) => {
  const repoDir = initRepo(t, "purr-github-notes-");
  const base = commitFile(repoDir, "file.txt", "base content\n", "base commit");
  const c1 = commitFile(repoDir, "file.txt", "changed content\n", "pr commit 1");
  return {
    repoDir,
    baseOid: base.oid,
    headOid: c1.oid,
    commits: [{ oid: c1.oid, headline: "pr commit 1" }],
  };
};

const rename = (url: string, name: string): Promise<Response> =>
  fetch(url, {
    method: "PATCH",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ name }),
  });

void test("a PR's note renamed twice keeps the later name, across a refresh to a new head, however long the earlier rename takes to find where notes live", async (t) => {
  const cfg = setupTestRepo(t);
  const server = await startPrServer(t, cfg);
  const session = await json<SessionPayload>(await fetch(`${server.pr}/session`));
  const blobSha = session.headFiles[0]?.blob;
  assert.ok(blobSha);
  const created = await json<NotesPayload>(
    await postJson(`${server.pr}/notes`, { blobSha, line: 1, side: "RIGHT", name: "first" }),
  );
  const id = created.notes[0]?.id;
  assert.ok(id);
  const noteUrl = `${server.pr}/notes/${encodeURIComponent(id)}`;

  // The next lookup of where the PR's notes live waits until it is let through.
  const runner = "bun:test";
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- Bun's test module, untyped here
  const { spyOn } = (await import(runner)) as {
    spyOn: (
      on: object,
      name: string,
    ) => {
      mockImplementation: (run: typeof reviewModule.noteLocator) => void;
      mockRestore: () => void;
    };
  };
  const noteLocator = reviewModule.noteLocator;
  const parked = { entered: 0 };
  let letThrough!: () => void;
  const through = new Promise<void>((done) => {
    letThrough = done;
  });
  const lookups = spyOn(reviewModule, "noteLocator");
  t.after(() => lookups.mockRestore());
  lookups.mockImplementation(async (at, commits) => {
    parked.entered += 1;
    if (parked.entered === 1) await through;
    return await noteLocator(at, commits);
  });

  const earlier = rename(noteUrl, "earlier");
  while (parked.entered === 0) await new Promise((done) => setTimeout(done, 5));
  // The PR moves to a new head while the earlier rename is still looking.
  const c2 = commitFile(cfg.repoDir, "file.txt", "refreshed content\n", "pr commit 2");
  await server.refresh(c2.oid, [
    { oid: cfg.headOid, headline: "pr commit 1" },
    { oid: c2.oid, headline: "pr commit 2" },
  ]);
  const later = rename(noteUrl, "later");
  // The later rename waits behind the earlier one, still finding where notes live.
  const meanwhile = await settledSoon(later);
  letThrough();
  assert.equal((await earlier).status, 200);
  const renamed = await json<NotesPayload>(await later);
  // The renames apply in the order they arrived: the later name is the one saved and served.
  assert.deepEqual(
    renamed.notes.map((note) => note.name),
    ["later"],
  );
  const served = await json<NotesPayload>(await fetch(`${server.pr}/notes`));
  assert.deepEqual(
    served.notes.map((note) => note.name),
    ["later"],
  );
  assert.equal(meanwhile, "pending");
});

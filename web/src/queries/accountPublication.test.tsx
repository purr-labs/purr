import { previousGithubData } from "./account.ts";
import { runDescriptionMutation, runSessionRefresh } from "./sessionMutations.ts";
import { it, expect, vi, beforeEach, afterEach } from "vitest";
import { createProductionHarness, type ProductionHarness } from "../test/productionHarness.tsx";
import { ApiError } from "../api.ts";
import { resetAccountRevisionForTests, setAccountRevision, TEST_HOST } from "../test/hosts.ts";
import { handleAccountRevisionChange } from "../queries.ts";
import { checksQuery } from "./checks.ts";
import { runChecksMutation } from "./checksMutations.ts";
import { sessionQuery } from "./session.ts";
import { openPr, addReviewer } from "../actions.ts";
import { fixtureRef as ref, makeChecksPayload, makeSession, resetUi } from "../test/fixtures.tsx";
let h: ProductionHarness;
beforeEach(async () => {
  resetUi();
  resetAccountRevisionForTests();
  h = createProductionHarness();
  await setAccountRevision("A");
  // The PR is served by the default account, as one identity's tabs are.
  await h.readActing(ref);
});
afterEach(() => {
  h.cleanup();
  resetAccountRevisionForTests();
  resetUi();
  vi.restoreAllMocks();
});
const seed = (d: any, v: any) => {
  h.client.getQueryCache().build(h.client, d);
  h.client.setQueryData(d.queryKey, v);
};
const change = async () => {
  await setAccountRevision("B");
  await handleAccountRevisionChange(TEST_HOST);
  // The PR re-reads its acting answer and moves to B with the default account.
  await h.advance(0);
};
const fail = async (d = checksQuery(ref)) => {
  const p = h.client.fetchQuery({ ...d, staleTime: 0, retry: false }).catch((e) => e);
  await h.advance(0);
  h.network
    .pending(/\/checks/)
    .at(-1)!
    .resolve({ error: "not visible", code: "not-found-or-inaccessible" }, 404, {
      "x-purr-account": "B",
    });
  await h.advance(5);
  expect(await p).toBeInstanceOf(ApiError);
};
it("a pending checks edit does not relabel the old account baseline", async () => {
  const def = checksQuery(ref);
  const old = makeChecksPayload({ prState: "OPEN" });
  seed(def, old);
  await change();
  const defB = checksQuery(ref);
  const response = Promise.withResolvers<ReturnType<typeof makeChecksPayload>>();
  const write = runChecksMutation(
    h.client,
    ref,
    { kind: "reviewer", login: "alice", active: true },
    () => response.promise,
  );
  void write.catch(() => {});
  await h.advance(0);
  expect(previousGithubData(h.client, defB.queryKey)).toEqual(old);
  expect(h.client.getQueryData(defB.queryKey)).toBeUndefined();
  await fail(defB);
  expect(previousGithubData(h.client, defB.queryKey)).toBeUndefined();
  expect(h.client.getQueryData(defB.queryKey)).toBeUndefined();
  response.reject(new Error("write failed"));
  await write.catch(() => {});
  expect(previousGithubData(h.client, defB.queryKey)).toBeUndefined();
  expect(h.client.getQueryData(defB.queryKey)).toBeUndefined();
});
it("two real overlapping reviewer values do not relabel an unadopted A baseline", async () => {
  openPr(ref);
  const def = checksQuery(ref);
  seed(def, makeChecksPayload({ prState: "OPEN" }));
  await change();
  const defB = checksQuery(ref);
  const a = addReviewer("alice"),
    b = addReviewer("bob");
  await h.advance(0);
  const posts = h.network.pending(/\/review\/reviewers/);
  expect(posts).toHaveLength(2);
  posts[0]!.resolve(makeChecksPayload({ prState: "MERGED" }), 200, { "x-purr-account": "B" });
  await h.advance(5);
  expect(
    previousGithubData<ReturnType<typeof makeChecksPayload>>(h.client, defB.queryKey)?.prState,
  ).toBe("OPEN");
  expect(h.client.getQueryData(defB.queryKey)).toBeUndefined();
  posts[1]!.resolve(makeChecksPayload({ prState: "MERGED" }), 200, { "x-purr-account": "B" });
  await h.advance(5);
  await Promise.all([a, b]);
  const reread = h.network.pending(/\/checks/).at(-1);
  expect(reread).toBeDefined();
  reread!.resolve({ error: "not visible", code: "not-found-or-inaccessible" }, 404, {
    "x-purr-account": "B",
  });
  await h.advance(5);
  expect(previousGithubData(h.client, defB.queryKey)).toBeUndefined();
  expect(h.client.getQueryData(defB.queryKey)).toBeUndefined();
});
it("accepted promise seed has current revision", async () => {
  await change();
  const def = checksQuery(ref);
  const fresh = makeChecksPayload({ prState: "MERGED" });
  h.client.getQueryCache().build(h.client, { queryKey: def.queryKey, meta: def.meta });
  h.client.setQueryData(def.queryKey, fresh);
  await h.advance(0);
  expect(h.client.getQueryData(def.queryKey)).toEqual(fresh);
  await fail(def);
  expect(h.client.getQueryData(def.queryKey)).toEqual(fresh);
});

it("refresh while a description edit is pending keeps its current-account provenance", async () => {
  const def = sessionQuery(ref);
  seed(def, makeSession({ snapshotId: "old" }));
  await change();
  const defB = sessionQuery(ref);
  const pending = Promise.withResolvers<{ body: string }>();
  const edit = runDescriptionMutation(h.client, ref, "draft", () => pending.promise);
  void edit.catch(() => {});
  await h.advance(0);
  await runSessionRefresh(h.client, ref, async () => makeSession({ snapshotId: "new" }));
  expect(h.client.getQueryData(defB.queryKey)?.snapshotId).toBe("new");
  const read = h.client.fetchQuery({ ...defB, staleTime: 0, retry: false }).catch((e) => e);
  await h.advance(0);
  h.network
    .pending(/\/session/)
    .at(-1)!
    .resolve({ error: "not visible", code: "not-found-or-inaccessible" }, 404, {
      "x-purr-account": "B",
    });
  await h.advance(5);
  await read;
  expect(h.client.getQueryData(defB.queryKey)?.snapshotId).toBe("new");
  pending.reject(new Error("cancel"));
  await edit.catch(() => {});
});
it("an accepted prefetch has the current revision", async () => {
  await change();
  const def = checksQuery(ref),
    fresh = makeChecksPayload({ prState: "MERGED" });
  const p = h.client.prefetchQuery(def);
  await h.advance(0);
  h.network
    .pending(/\/checks/)
    .at(-1)!
    .resolve(fresh, 200, { "x-purr-account": "B" });
  await h.advance(5);
  await p;
  await fail(def);
  expect(h.client.getQueryData(def.queryKey)).toEqual(fresh);
});

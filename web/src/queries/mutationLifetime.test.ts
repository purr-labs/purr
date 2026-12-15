import { afterEach, expect, it, vi } from "vitest";
import { QueryObserver } from "@tanstack/react-query";
import { queryClient } from "../queryClient.ts";
import { emptyReview, fixtureRef, makeSession } from "../test/fixtures.tsx";
import { defineQuery } from "./define.ts";
import { observeMutationQuery } from "./mutationLifetime.ts";
import type { NotesPayload, ReviewPayload } from "@purr/api-types";
import { notesQuery, mutateNotesQuery } from "./notes.ts";
import { reviewQuery } from "./review.ts";
import { runReviewMutation } from "./reviewMutations.ts";
import { sessionQuery } from "./session.ts";
import { projectSession, runDescriptionMutation } from "./sessionMutations.ts";

afterEach(() => {
  queryClient.clear();
  vi.useRealTimers();
});

it("does not mount a passive observer for an in-flight mutation", () => {
  const client = queryClient;
  client.clear();
  const def = defineQuery({
    class: "snapshot",
    account: "local",
    queryKey: ["global", "mutation-lifetime"],
    queryFn: async () => "data",
  });
  const lifetime = observeMutationQuery(client, fixtureRef, def, () => {});
  const query = client.getQueryCache().find({ queryKey: def.queryKey, exact: true });
  expect(query).toBeUndefined();
  lifetime.dispose();
  client.clear();
});

it("lets an unobserved session expire while its pending write survives and projects on remount", async () => {
  vi.useFakeTimers();
  const client = queryClient;
  client.clear();
  const base = makeSession({ snapshotId: "s", stamp: { epoch: 1, revision: 1 } });
  const def = sessionQuery(fixtureRef);
  client.getQueryCache().build(client, { queryKey: def.queryKey, meta: def.meta, gcTime: 10 });
  client.setQueryData(def.queryKey, base);
  const answer = Promise.withResolvers<{
    body: string;
    stamp: { epoch: number; revision: number };
  }>();
  const write = runDescriptionMutation(client, fixtureRef, "draft", () => answer.promise);
  await vi.advanceTimersByTimeAsync(25);
  expect(client.getQueryData(def.queryKey)).toBeUndefined();
  answer.resolve({ body: "draft", stamp: { epoch: 1, revision: 2 } });
  await write;
  await vi.advanceTimersByTimeAsync(0);
  expect(client.getQueryCache().find({ queryKey: def.queryKey, exact: true })).toBeUndefined();
  let requests = 0;
  const observer = new QueryObserver(client, {
    ...def,
    queryFn: async () => {
      requests++;
      return base;
    },
  });
  const off = observer.subscribe(() => {});
  await vi.advanceTimersByTimeAsync(1);
  expect(requests).toBe(1);
  const loaded = client.getQueryData(def.queryKey);
  expect(loaded).toBeDefined();
  expect(projectSession(client, fixtureRef, loaded!).pr.body).toBe("draft");
  off();
  client.clear();
  vi.useRealTimers();
});

it("does not recreate a collected notes query when its write completes", async () => {
  vi.useFakeTimers();
  const client = queryClient;
  client.clear();
  const session = sessionQuery(fixtureRef);
  client.setQueryData(session.queryKey, makeSession({ snapshotId: "A" }));
  const sessionObserver = new QueryObserver(client, session);
  const offSession = sessionObserver.subscribe(() => {});
  const notes = notesQuery(fixtureRef, "A");
  client.getQueryCache().build(client, { queryKey: notes.queryKey, meta: notes.meta, gcTime: 10 });
  client.setQueryData(notes.queryKey, { snapshotId: "A", notes: [] });
  const response = Promise.withResolvers<NotesPayload>();
  const write = mutateNotesQuery(client, fixtureRef, "A", () => response.promise);
  await vi.advanceTimersByTimeAsync(25);
  expect(client.getQueryData(notes.queryKey)).toBeUndefined();
  const result = { snapshotId: "A", notes: [] };
  response.resolve(result);
  expect(await write).toEqual(result);
  await vi.advanceTimersByTimeAsync(0);
  expect(client.getQueryCache().find({ queryKey: notes.queryKey, exact: true })).toBeUndefined();
  offSession();
  client.clear();
  vi.useRealTimers();
});

it("does not recreate a collected review query after an outbox write", async () => {
  vi.useFakeTimers();
  const client = queryClient;
  client.clear();
  const def = reviewQuery(fixtureRef);
  client.getQueryCache().build(client, { queryKey: def.queryKey, meta: def.meta, gcTime: 10 });
  client.setQueryData(def.queryKey, emptyReview);
  const response = Promise.withResolvers<ReviewPayload>();
  const write = runReviewMutation(client, fixtureRef, undefined, () => response.promise);
  await vi.advanceTimersByTimeAsync(25);
  expect(client.getQueryData(def.queryKey)).toBeUndefined();
  const result = { ...emptyReview, receipt: { committed: 1, queued: true as const } };
  response.resolve(result);
  expect(await write).toEqual(result);
  await vi.advanceTimersByTimeAsync(0);
  expect(client.getQueryCache().find({ queryKey: def.queryKey, exact: true })).toBeUndefined();
  client.clear();
  vi.useRealTimers();
});

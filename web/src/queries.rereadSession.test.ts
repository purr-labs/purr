// The guarded session re-read every background refetch goes through: it is
// asked after the change that prompted it, and a refresh landing first wins.

import { afterEach, describe, expect, it, vi } from "vitest";
import { QueryClient } from "@tanstack/react-query";
import type { SessionPayload } from "@purr/api-types";

import {
  adoptServerSession,
  bumpReviewWriteGen,
  fetchSession,
  rereadSession,
  resetReviewWriteGens,
  sessionKey,
} from "./queries.ts";
import { fixtureRef, makeSession } from "./test/fixtures.tsx";

const newClient = () =>
  new QueryClient({
    defaultOptions: { queries: { retry: false, staleTime: Infinity, gcTime: Infinity } },
  });

/** Session reads answered one by one: each read gets the next head, held until released. */
const gatedSessions = (heads: string[]) => {
  const answers: (() => void)[] = [];
  let reads = 0;
  vi.stubGlobal(
    "fetch",
    vi.fn((url: string) => {
      if (!url.endsWith("/session"))
        return Promise.resolve({ ok: true, json: () => Promise.resolve({}) });
      const head = heads[reads] ?? "unexpected";
      reads += 1;
      return new Promise((resolve) => {
        answers.push(() =>
          resolve({ ok: true, json: () => Promise.resolve(makeSession({ head })) }),
        );
      });
    }),
  );
  return { answers, reads: () => reads };
};

const headOf = (client: QueryClient) =>
  client.getQueryData<SessionPayload>(sessionKey(fixtureRef))?.head;

describe("rereadSession", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("an answer a review write overtook is not stored, and the session is read again", async () => {
    resetReviewWriteGens();
    const client = newClient();
    client.setQueryData(sessionKey(fixtureRef), makeSession({ head: "start" }));
    const { answers, reads } = gatedSessions(["before-write", "after-write"]);
    const rereading = rereadSession(client, fixtureRef);
    await vi.waitFor(() => expect(answers).toHaveLength(1));
    // A review write lands while the read is out: its answer is stored.
    bumpReviewWriteGen(fixtureRef);
    client.setQueryData(sessionKey(fixtureRef), makeSession({ head: "written" }));
    answers[0]?.();
    await rereading;
    expect(headOf(client)).toBe("written");
    await vi.waitFor(() => expect(reads()).toBe(2));
    answers[1]?.();
    await vi.waitFor(() => expect(headOf(client)).toBe("after-write"));
  });

  it("gives way to a refresh that lands first", async () => {
    const client = newClient();
    client.setQueryData(sessionKey(fixtureRef), makeSession({ head: "start" }));
    const { answers } = gatedSessions(["old-head"]);
    const rereading = rereadSession(client, fixtureRef);
    await vi.waitFor(() => expect(answers).toHaveLength(1));
    adoptServerSession(client, fixtureRef, makeSession({ head: "new-head" }));
    answers[0]?.();
    await rereading;
    expect(headOf(client)).toBe("new-head");
  });

  it("asks again rather than reusing a read already under way", async () => {
    const client = newClient();
    client.setQueryData(sessionKey(fixtureRef), makeSession({ head: "start" }));
    const { answers, reads } = gatedSessions(["before-change", "after-change"]);
    const older = client
      .fetchQuery({
        queryKey: sessionKey(fixtureRef),
        queryFn: () => fetchSession(fixtureRef, client),
        staleTime: 0,
      })
      .catch(() => null);
    await vi.waitFor(() => expect(reads()).toBe(1));
    const rereading = rereadSession(client, fixtureRef);
    await vi.waitFor(() => expect(reads()).toBe(2));
    for (const open of answers.splice(0)) open();
    await Promise.all([older, rereading]);
    expect(headOf(client)).toBe("after-change");
  });

  it("a refresh adopted by another client never discards this client's answer", async () => {
    const client = newClient();
    const other = newClient();
    client.setQueryData(sessionKey(fixtureRef), makeSession({ head: "start" }));
    const { answers } = gatedSessions(["fresh"]);
    const rereading = rereadSession(client, fixtureRef);
    await vi.waitFor(() => expect(answers).toHaveLength(1));
    adoptServerSession(other, fixtureRef, makeSession({ head: "elsewhere" }));
    answers[0]?.();
    await rereading;
    expect(headOf(client)).toBe("fresh");
  });
});

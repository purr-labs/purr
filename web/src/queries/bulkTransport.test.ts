import { afterEach, expect, it, vi } from "vitest";
import { onlineManager } from "@tanstack/react-query";
import { MAX_DIFF_BULK_PATHS } from "@purr/api-types";
import { resetAccountRevisionForTests, setAccountRevision, TEST_HOST } from "../test/hosts.ts";
import { queryClient } from "../queryClient.ts";
import { fixtureRef, makeSession } from "../test/fixtures.tsx";
import { diffBulkQuery, diffQuery, prefetchDiffs } from "./diff.ts";
import { diffBulkPrefix } from "./keys.ts";
import { sessionQuery } from "./session.ts";
import { highlightQuery, prefetchHighlights } from "./highlight.ts";
import { handleAccountRevisionChange, nextEpoch } from "../queries.ts";

const answer = { diffs: [{ files: [], revs: { left: "l", right: "r" }, whitespaceOnly: false }] };
const parseBody = (init?: RequestInit): { paths: string[] } =>
  typeof init?.body === "string" ? JSON.parse(init.body) : { paths: [] };
afterEach(() => {
  onlineManager.setOnline(true);
  resetAccountRevisionForTests();
  vi.unstubAllGlobals();
  queryClient.clear();
});

it("sends one bulk request per chunk, skips fresh files, and dedups concurrent identical bulk prefetches", async () => {
  const client = queryClient;
  client.clear();
  client.setQueryData(sessionQuery(fixtureRef).queryKey, makeSession({ snapshotId: "A" }));
  const freshDef = diffQuery(fixtureRef, "A", "head", "fresh.ts", 3, false);
  const freshData = { files: [], revs: { left: "cached", right: "r" }, whitespaceOnly: false };
  client.setQueryData(freshDef.queryKey, freshData);

  const missingPaths = Array.from({ length: MAX_DIFF_BULK_PATHS + 1 }, (_, i) => `f-${i}.ts`);
  const chunk1Gate = Promise.withResolvers<void>();
  const requestedChunks: string[][] = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (_url: string, init?: RequestInit) => {
      const body = parseBody(init);
      requestedChunks.push(body.paths);
      if (requestedChunks.length === 1) await chunk1Gate.promise;
      return new Response(
        JSON.stringify({
          diffs: body.paths.map((p) => ({
            files: [],
            revs: { left: `rev-${p}`, right: "r" },
            whitespaceOnly: false,
          })),
        }),
      );
    }),
  );

  const first = prefetchDiffs(fixtureRef, "A", "head", ["fresh.ts", ...missingPaths], 3, false);
  const duplicateChunk1 = prefetchDiffs(
    fixtureRef,
    "A",
    "head",
    ["fresh.ts", ...missingPaths.slice(0, MAX_DIFF_BULK_PATHS)],
    3,
    false,
  );
  await vi.waitFor(() => expect(requestedChunks).toHaveLength(1));
  chunk1Gate.resolve();
  await Promise.all([first, duplicateChunk1]);

  expect(requestedChunks).toEqual([
    missingPaths.slice(0, MAX_DIFF_BULK_PATHS),
    missingPaths.slice(MAX_DIFF_BULK_PATHS),
  ]);
  expect(client.getQueryData(freshDef.queryKey)).toEqual(freshData);
  expect(
    client.getQueryData(diffQuery(fixtureRef, "A", "head", "f-0.ts", 3, false).queryKey)?.revs.left,
  ).toBe("rev-f-0.ts");
  expect(
    client.getQueryData(
      diffQuery(fixtureRef, "A", "head", `f-${MAX_DIFF_BULK_PATHS}.ts`, 3, false).queryKey,
    )?.revs.left,
  ).toBe(`rev-f-${MAX_DIFF_BULK_PATHS}.ts`);
  client.clear();
});

it("a per-file reader mounting mid-bulk joins the in-flight bulk query without sending its own request", async () => {
  const client = queryClient;
  client.clear();
  client.setQueryData(sessionQuery(fixtureRef).queryKey, makeSession({ snapshotId: "A" }));
  const response = Promise.withResolvers<Response>();
  let singles = 0;
  vi.stubGlobal(
    "fetch",
    vi.fn((url: string) => {
      if (url.includes("/diff/bulk")) return response.promise;
      singles++;
      return Promise.resolve(new Response(JSON.stringify(answer.diffs[0])));
    }),
  );
  const def = diffQuery(fixtureRef, "A", "head", "f", 3, false);
  const pending = prefetchDiffs(fixtureRef, "A", "head", ["f"], 3, false);
  const reader = client.fetchQuery(def);
  response.resolve(new Response(JSON.stringify(answer)));
  await pending;
  expect((await reader).revs.left).toBe("l");
  expect(singles).toBe(0);
  client.clear();
});

it("a cancelled per-file reader does not cancel the bulk query for other files", async () => {
  const client = queryClient;
  client.clear();
  client.setQueryData(sessionQuery(fixtureRef).queryKey, makeSession({ snapshotId: "A" }));
  const response = Promise.withResolvers<Response>();
  vi.stubGlobal(
    "fetch",
    vi.fn(() => response.promise),
  );
  const defF = diffQuery(fixtureRef, "A", "head", "f", 3, false);
  const defG = diffQuery(fixtureRef, "A", "head", "g", 3, false);
  const pending = prefetchDiffs(fixtureRef, "A", "head", ["f", "g"], 3, false);
  const readingF = client.fetchQuery(defF);
  await client.cancelQueries({ queryKey: defF.queryKey, exact: true });
  response.resolve(
    new Response(
      JSON.stringify({
        diffs: [
          { files: [], revs: { left: "from-f", right: "r" }, whitespaceOnly: false },
          { files: [], revs: { left: "from-g", right: "r" }, whitespaceOnly: false },
        ],
      }),
    ),
  );
  await pending;
  await readingF.catch(() => {});
  expect(client.getQueryData(defG.queryKey)?.revs.left).toBe("from-g");
  client.clear();
});

it("a snapshot change during a bulk never shows the old answer under the new key", async () => {
  const client = queryClient;
  client.clear();
  const session = sessionQuery(fixtureRef);
  client.setQueryData(session.queryKey, makeSession({ snapshotId: "A" }));
  const response = Promise.withResolvers<Response>();
  vi.stubGlobal(
    "fetch",
    vi.fn(() => response.promise),
  );
  const pending = prefetchDiffs(fixtureRef, "A", "head", ["f"], 3, false);
  client.setQueryData(session.queryKey, makeSession({ snapshotId: "B" }));
  const newDef = diffQuery(fixtureRef, "B", "head", "f", 3, false);
  response.resolve(new Response(JSON.stringify(answer)));
  await pending;
  expect(client.getQueryData(newDef.queryKey)).toBeUndefined();
  client.clear();
});

it("a cancelled bulk query does not make a later fresh read join the old request", async () => {
  const client = queryClient;
  client.clear();
  client.setQueryData(sessionQuery(fixtureRef).queryKey, makeSession({ snapshotId: "A" }));
  const response = Promise.withResolvers<Response>();
  let singles = 0;
  vi.stubGlobal(
    "fetch",
    vi.fn((url: string) => {
      if (url.includes("/diff/bulk")) return response.promise;
      singles++;
      return Promise.resolve(
        new Response(
          JSON.stringify({ files: [], revs: { left: "fresh", right: "r" }, whitespaceOnly: false }),
        ),
      );
    }),
  );
  const def = diffQuery(fixtureRef, "A", "head", "f", 3, false);
  const pending = prefetchDiffs(fixtureRef, "A", "head", ["f"], 3, false);
  await client.cancelQueries({ queryKey: diffBulkPrefix(fixtureRef, "A") });
  const fresh = client.fetchQuery({ ...def, staleTime: 0 });
  try {
    await vi.waitFor(() => expect(singles).toBe(1));
    expect((await fresh).revs.left).toBe("fresh");
  } finally {
    response.resolve(new Response(JSON.stringify(answer)));
    await pending;
    await fresh.catch(() => {});
  }
  expect(client.getQueryData(def.queryKey)?.revs.left).toBe("fresh");
  client.clear();
});

it("does not replace a newer answer written while bulk is in flight", async () => {
  const client = queryClient;
  client.clear();
  client.setQueryData(sessionQuery(fixtureRef).queryKey, makeSession({ snapshotId: "A" }));
  const response = Promise.withResolvers<Response>();
  vi.stubGlobal(
    "fetch",
    vi.fn(() => response.promise),
  );
  const def = diffQuery(fixtureRef, "A", "head", "f", 3, false);
  const pending = prefetchDiffs(fixtureRef, "A", "head", ["f"], 3, false);
  const fresh = { files: [], revs: { left: "newer", right: "r" }, whitespaceOnly: false };
  client.setQueryData(def.queryKey, fresh);
  response.resolve(new Response(JSON.stringify(answer)));
  await pending;
  expect(client.getQueryData(def.queryKey)).toEqual(fresh);
  client.clear();
});

it("cancelling a paused bulk query lets a later online read use its canonical transport", async () => {
  const client = queryClient;
  client.clear();
  client.setQueryData(sessionQuery(fixtureRef).queryKey, makeSession({ snapshotId: "A" }));
  const response = Promise.withResolvers<Response>();
  let singles = 0;
  vi.stubGlobal(
    "fetch",
    vi.fn((url: string) => {
      if (url.includes("/diff/bulk")) return response.promise;
      singles++;
      return Promise.resolve(
        new Response(
          JSON.stringify({ files: [], revs: { left: "fresh", right: "r" }, whitespaceOnly: false }),
        ),
      );
    }),
  );
  onlineManager.setOnline(false);
  const def = diffQuery(fixtureRef, "A", "head", "f", 3, false);
  const bulkDef = diffBulkQuery(fixtureRef, "A", "head", ["f"], 3, false);
  const pending = prefetchDiffs(fixtureRef, "A", "head", ["f"], 3, false);
  expect(client.getQueryState(bulkDef.queryKey)?.fetchStatus).toBe("paused");
  await client.cancelQueries({ queryKey: bulkDef.queryKey, exact: true });
  onlineManager.setOnline(true);
  const fresh = client.fetchQuery({ ...def, staleTime: 0 });
  try {
    await vi.waitFor(() => expect(singles).toBe(1));
    expect((await fresh).revs.left).toBe("fresh");
  } finally {
    response.resolve(new Response(JSON.stringify(answer)));
    await pending;
    await fresh.catch(() => {});
  }
  expect(client.getQueryData(def.queryKey)?.revs.left).toBe("fresh");
  client.clear();
});

it("a highlight batch does not show the old answer under a new snapshot's key or after an account switch", async () => {
  const client = queryClient;
  client.clear();
  await setAccountRevision("acct-1");
  const session = sessionQuery(fixtureRef);
  client.setQueryData(session.queryKey, makeSession({ snapshotId: "A" }));
  const response = Promise.withResolvers<Response>();
  vi.stubGlobal(
    "fetch",
    vi.fn(() => response.promise),
  );
  const sideA = { blob: "blob-a", rev: "rev-a", path: "f" };
  const sideB = { blob: "blob-b", rev: "rev-b", path: "f" };
  const defA = highlightQuery(fixtureRef, sideA.blob, sideA.rev, sideA.path);
  const defB = highlightQuery(fixtureRef, sideB.blob, sideB.rev, sideB.path);
  const pending = prefetchHighlights(fixtureRef, [sideA]);
  await setAccountRevision("acct-2");
  await handleAccountRevisionChange(TEST_HOST);
  response.resolve(
    new Response(JSON.stringify({ sides: [{ blob: sideA.blob, language: null, lines: ["old"] }] })),
  );
  await pending;
  expect(client.getQueryData(defA.queryKey)).toBeUndefined();
  expect(client.getQueryData(defB.queryKey)).toBeUndefined();
  client.clear();
});

it("does not seed over a per-file read that was already in flight", async () => {
  const client = queryClient;
  client.clear();
  client.setQueryData(sessionQuery(fixtureRef).queryKey, makeSession({ snapshotId: "A" }));
  const single = Promise.withResolvers<Response>();
  const batch = Promise.withResolvers<Response>();
  vi.stubGlobal(
    "fetch",
    vi.fn((url: string) => (url.includes("/diff/bulk") ? batch.promise : single.promise)),
  );
  const def = diffQuery(fixtureRef, "A", "head", "f", 3, false);
  const reading = client.fetchQuery(def);
  const prefetching = prefetchDiffs(fixtureRef, "A", "head", ["f"], 3, false);
  batch.resolve(new Response(JSON.stringify(answer)));
  await new Promise((resolve) => setTimeout(resolve, 0));
  try {
    expect(client.getQueryData(def.queryKey)).toBeUndefined();
  } finally {
    single.resolve(
      new Response(
        JSON.stringify({ files: [], revs: { left: "fresh", right: "r" }, whitespaceOnly: false }),
      ),
    );
    await Promise.all([reading, prefetching]);
  }
  expect(client.getQueryData(def.queryKey)?.revs.left).toBe("fresh");
  client.clear();
});

it("does not seed over an already-running per-file highlight", async () => {
  const client = queryClient;
  client.clear();
  client.setQueryData(sessionQuery(fixtureRef).queryKey, makeSession({ snapshotId: "A" }));
  const single = Promise.withResolvers<Response>();
  const batch = Promise.withResolvers<Response>();
  vi.stubGlobal(
    "fetch",
    vi.fn((url: string) => (url.includes("/highlight/bulk") ? batch.promise : single.promise)),
  );
  const side = { blob: "blob", rev: "head", path: "f" };
  const def = highlightQuery(fixtureRef, side.blob, side.rev, side.path);
  const reading = client.fetchQuery(def);
  const prefetching = prefetchHighlights(fixtureRef, [side]);
  batch.resolve(
    new Response(JSON.stringify({ sides: [{ blob: side.blob, language: null, lines: ["old"] }] })),
  );
  await new Promise((resolve) => setTimeout(resolve, 0));
  try {
    expect(client.getQueryData(def.queryKey)).toBeUndefined();
  } finally {
    single.resolve(
      new Response(JSON.stringify({ blob: side.blob, language: null, lines: ["fresh"] })),
    );
    await Promise.all([reading, prefetching]);
  }
  expect(client.getQueryData(def.queryKey)?.lines).toEqual(["fresh"]);
  client.clear();
});

it("when a bulk diff fails, joining per-file readers fall back to single-file GET or error normally", async () => {
  const client = queryClient;
  client.clear();
  client.setQueryData(sessionQuery(fixtureRef).queryKey, makeSession({ snapshotId: "A" }));
  const bulk = Promise.withResolvers<Response>();
  vi.stubGlobal(
    "fetch",
    vi.fn((url: string) => {
      if (url.includes("/diff/bulk")) return bulk.promise;
      if (url.includes("path=ok")) {
        return Promise.resolve(
          new Response(
            JSON.stringify({
              files: [],
              revs: { left: "recovered", right: "r" },
              whitespaceOnly: false,
            }),
          ),
        );
      }
      return Promise.resolve(new Response(JSON.stringify({ error: "boom" }), { status: 500 }));
    }),
  );
  const okDef = diffQuery(fixtureRef, "A", "head", "ok", 3, false);
  const failDef = diffQuery(fixtureRef, "A", "head", "fail", 3, false);
  const pending = prefetchDiffs(fixtureRef, "A", "head", ["ok", "fail"], 3, false);
  const okRead = client.fetchQuery({ ...okDef, retry: false });
  const failRead = client.fetchQuery({ ...failDef, retry: false });
  bulk.reject(new Error("bulk network failure"));
  await pending;
  expect((await okRead).revs.left).toBe("recovered");
  await expect(failRead).rejects.toThrow();
  client.clear();
});

it("an account switch mid-bulk prevents a new-account reader from joining the old bulk and drops the old seed", async () => {
  const client = queryClient;
  client.clear();
  await setAccountRevision("acct-1");
  client.setQueryData(sessionQuery(fixtureRef).queryKey, makeSession({ snapshotId: "A" }));
  const oldBulk = Promise.withResolvers<Response>();
  let singles = 0;
  vi.stubGlobal(
    "fetch",
    vi.fn((url: string) => {
      if (url.includes("/diff/bulk")) return oldBulk.promise;
      singles++;
      return Promise.resolve(
        new Response(
          JSON.stringify({
            files: [],
            revs: { left: "acct-2-single", right: "r" },
            whitespaceOnly: false,
          }),
        ),
      );
    }),
  );
  const def = diffQuery(fixtureRef, "A", "head", "f", 3, false);
  const pending = prefetchDiffs(fixtureRef, "A", "head", ["f"], 3, false);
  await setAccountRevision("acct-2");
  const reader = client.fetchQuery(def);
  expect((await reader).revs.left).toBe("acct-2-single");
  expect(singles).toBe(1);
  oldBulk.resolve(new Response(JSON.stringify(answer)));
  await pending;
  expect(client.getQueryData(def.queryKey)?.revs.left).toBe("acct-2-single");
  client.clear();
});

it("an old-epoch bulk seed cannot remove or overwrite replacement data", async () => {
  const client = queryClient;
  client.clear();
  client.setQueryData(sessionQuery(fixtureRef).queryKey, makeSession({ snapshotId: "A" }));
  const response = Promise.withResolvers<Response>();
  vi.stubGlobal(
    "fetch",
    vi.fn(() => response.promise),
  );
  const def = diffQuery(fixtureRef, "A", "head", "f", 3, false);
  const pending = prefetchDiffs(fixtureRef, "A", "head", ["f"], 3, false);
  nextEpoch(TEST_HOST);
  const replacement = {
    files: [],
    revs: { left: "replacement", right: "r" },
    whitespaceOnly: false,
  };
  client.setQueryData(def.queryKey, replacement);
  response.resolve(new Response(JSON.stringify(answer)));
  await pending;
  expect(client.getQueryData(def.queryKey)).toEqual(replacement);
  client.clear();
});

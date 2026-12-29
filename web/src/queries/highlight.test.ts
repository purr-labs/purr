import { resetAccountRevisionForTests, TEST_HOST } from "../test/hosts.ts";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { GLOBAL_READ_SCOPE } from "../lib/prRef.ts";
import { queryClient } from "../queryClient.ts";
import { fixtureRef } from "../test/fixtures.tsx";
import { lacksHighlight, nextEpoch } from "../queries.ts";
import { highlightKey, repoHighlightKey } from "./keys.ts";
import {
  highlightQuery,
  lacksRepoHighlight,
  prefetchHighlights,
  prefetchRepoHighlights,
  repoHighlightQuery,
} from "./highlight.ts";

const cachedLines = (key: readonly unknown[]) =>
  queryClient.getQueryData<{ lines: string[] }>(key)?.lines;

describe("syntax highlight query definitions and caching", () => {
  beforeEach(() => {
    nextEpoch(TEST_HOST);
    queryClient.clear();
    resetAccountRevisionForTests();
    vi.restoreAllMocks();
  });

  it("highlightQuery defines a snapshot query with local account and GET highlight route", () => {
    const def = highlightQuery(fixtureRef, "blob-1", "rev-1", "src/file.ts");
    expect(def.meta.class).toBe("snapshot");
    expect(def.meta.account).toBe("local");
    expect(def.meta.route).toBe("GET highlight");
    expect(def.queryKey).toEqual(highlightKey(fixtureRef, "blob-1", "rev-1", "src/file.ts"));
  });

  it("repoHighlightQuery defines a repo-scoped snapshot query with local account", async () => {
    const def = repoHighlightQuery(
      GLOBAL_READ_SCOPE,
      "octo/purr",
      "blob-1",
      "rev-1",
      "src/file.ts",
    );
    expect(def.meta.class).toBe("snapshot");
    expect(def.meta.account).toBe("local");
    expect(def.queryKey).toEqual(
      repoHighlightKey(GLOBAL_READ_SCOPE, "octo/purr", "blob-1", "rev-1", "src/file.ts"),
    );

    const urls: string[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: string | URL | Request) => {
        urls.push(
          typeof input === "string" ? input : input instanceof URL ? input.href : input.url,
        );
        return new Response(
          JSON.stringify({
            blob: "blob-1",
            language: "typescript",
            lines: ['<span class="hl-keyword">const</span> x = 1;'],
          }),
          { status: 200 },
        );
      }),
    );

    const res = await queryClient.fetchQuery(def);
    expect(res.lines).toEqual(['<span class="hl-keyword">const</span> x = 1;']);
    expect(urls).toEqual([
      "/api/hosts/github.com/repos/octo/purr/highlight?rev=rev-1&path=src%2Ffile.ts",
    ]);
  });

  it("highlightQuery uses default gcTime (no 10-minute override)", () => {
    const def = highlightQuery(fixtureRef, "blob-1", "rev-1", "src/file.ts");
    // Definition does not specify an overriding gcTime, so it inherits the client's default 5 minutes
    expect(def.gcTime).toBeUndefined();
  });

  it("lacksHighlight and lacksRepoHighlight return true when not cached and not fetching, false when cached", () => {
    const side = { blob: "blob-1", rev: "rev-1", path: "src/file.ts" };
    expect(lacksHighlight(fixtureRef, side)).toBe(true);
    expect(lacksRepoHighlight(GLOBAL_READ_SCOPE, "octo/purr", side)).toBe(true);

    const def = highlightQuery(fixtureRef, side.blob, side.rev, side.path);
    queryClient.setQueryData(def.queryKey, {
      blob: side.blob,
      language: "typescript",
      lines: ["const a = 1;"],
    });
    expect(lacksHighlight(fixtureRef, side)).toBe(false);
    expect(lacksRepoHighlight(GLOBAL_READ_SCOPE, "octo/purr", side)).toBe(true);

    const repoDef = repoHighlightQuery(
      GLOBAL_READ_SCOPE,
      "octo/purr",
      side.blob,
      side.rev,
      side.path,
    );
    queryClient.setQueryData(repoDef.queryKey, {
      blob: side.blob,
      language: "typescript",
      lines: ["const a = 1;"],
    });
    expect(lacksRepoHighlight(GLOBAL_READ_SCOPE, "octo/purr", side)).toBe(false);
  });

  it("highlight bulk prefetch keeps the default gc time", async () => {
    const side = { blob: "blob", rev: "rev", path: "f" };
    vi.stubGlobal(
      "fetch",
      vi.fn(
        async () =>
          new Response(JSON.stringify({ sides: [{ blob: "blob", lines: [] }] }), { status: 200 }),
      ),
    );
    await prefetchHighlights(fixtureRef, [side]);
    expect(
      queryClient
        .getQueryCache()
        .find({ queryKey: highlightKey(fixtureRef, side.blob, side.rev, side.path) })?.gcTime,
    ).toBe(300000);
  });

  it("highlightQuery and repoHighlightQuery send their single-file GET and resolve before a pending bulk prefetch", async () => {
    const sideA = { blob: "blob-a", rev: "rev-1", path: "src/a.ts" };
    const sideB = { blob: "blob-b", rev: "rev-1", path: "src/b.ts" };
    const bulkGate = Promise.withResolvers<Response>();
    const repoBulkGate = Promise.withResolvers<Response>();
    const urls: string[] = [];

    vi.stubGlobal(
      "fetch",
      vi.fn((input: string | URL | Request) => {
        const url =
          typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
        urls.push(url);
        if (url === "/api/pr/L1/highlight/bulk") return bulkGate.promise;
        if (url === "/api/hosts/github.com/repos/octo/purr/highlight/bulk")
          return repoBulkGate.promise;
        return Promise.resolve(
          new Response(
            JSON.stringify({
              blob: "blob-b",
              language: "typescript",
              lines: ["promoted-b"],
            }),
            { status: 200 },
          ),
        );
      }),
    );

    // 1. PR-scoped: start bulk prefetch for [a.ts, b.ts], then request b.ts via highlightQuery
    let prBulkDone = false;
    const prPrefetch = prefetchHighlights(fixtureRef, [sideA, sideB]).then(() => {
      prBulkDone = true;
    });
    const prSingle = await queryClient.fetchQuery(
      highlightQuery(fixtureRef, sideB.blob, sideB.rev, sideB.path),
    );
    expect(prSingle.lines).toEqual(["promoted-b"]);
    expect(prBulkDone).toBe(false);

    // 2. Repo-scoped: start bulk prefetch for [a.ts, b.ts], then request b.ts via repoHighlightQuery
    let repoBulkDone = false;
    const repoPrefetch = prefetchRepoHighlights(GLOBAL_READ_SCOPE, "octo/purr", [
      sideA,
      sideB,
    ]).then(() => {
      repoBulkDone = true;
    });
    const repoSingle = await queryClient.fetchQuery(
      repoHighlightQuery(GLOBAL_READ_SCOPE, "octo/purr", sideB.blob, sideB.rev, sideB.path),
    );
    expect(repoSingle.lines).toEqual(["promoted-b"]);
    expect(repoBulkDone).toBe(false);

    expect(urls).toEqual([
      "/api/pr/L1/highlight/bulk",
      "/api/pr/L1/highlight?rev=rev-1&path=src%2Fb.ts",
      "/api/hosts/github.com/repos/octo/purr/highlight/bulk",
      "/api/hosts/github.com/repos/octo/purr/highlight?rev=rev-1&path=src%2Fb.ts",
    ]);

    bulkGate.resolve(
      new Response(
        JSON.stringify({
          sides: [
            { blob: "blob-a", language: "typescript", lines: ["bulk-a"] },
            { blob: "blob-b", language: "typescript", lines: ["bulk-b"] },
          ],
        }),
        { status: 200 },
      ),
    );
    repoBulkGate.resolve(
      new Response(
        JSON.stringify({
          sides: [
            { blob: "blob-a", language: "typescript", lines: ["bulk-a"] },
            { blob: "blob-b", language: "typescript", lines: ["bulk-b"] },
          ],
        }),
        { status: 200 },
      ),
    );
    await Promise.all([prPrefetch, repoPrefetch]);

    // The late bulk responses seed only what the GETs didn't already fill.
    expect(cachedLines(highlightKey(fixtureRef, sideB.blob, sideB.rev, sideB.path))).toEqual([
      "promoted-b",
    ]);
    expect(
      cachedLines(
        repoHighlightKey(GLOBAL_READ_SCOPE, "octo/purr", sideB.blob, sideB.rev, sideB.path),
      ),
    ).toEqual(["promoted-b"]);
    expect(cachedLines(highlightKey(fixtureRef, sideA.blob, sideA.rev, sideA.path))).toEqual([
      "bulk-a",
    ]);
    expect(
      cachedLines(
        repoHighlightKey(GLOBAL_READ_SCOPE, "octo/purr", sideA.blob, sideA.rev, sideA.path),
      ),
    ).toEqual(["bulk-a"]);
  });
});

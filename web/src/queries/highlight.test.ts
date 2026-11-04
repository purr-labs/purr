import { beforeEach, describe, expect, it, vi } from "vitest";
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

describe("syntax highlight query definitions and caching", () => {
  beforeEach(() => {
    nextEpoch();
    queryClient.clear();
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
    const def = repoHighlightQuery("octo", "purr", "blob-1", "rev-1", "src/file.ts");
    expect(def.meta.class).toBe("snapshot");
    expect(def.meta.account).toBe("local");
    expect(def.queryKey).toEqual(
      repoHighlightKey("octo", "purr", "blob-1", "rev-1", "src/file.ts"),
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
            lines: ['<span class="hljs-keyword">const</span> x = 1;'],
          }),
          { status: 200 },
        );
      }),
    );

    const res = await queryClient.fetchQuery(def);
    expect(res.lines).toEqual(['<span class="hljs-keyword">const</span> x = 1;']);
    expect(urls).toEqual(["/api/repos/octo/purr/highlight?rev=rev-1&path=src%2Ffile.ts"]);
  });

  it("highlightQuery uses default gcTime (no 10-minute override)", () => {
    const def = highlightQuery(fixtureRef, "blob-1", "rev-1", "src/file.ts");
    // Definition does not specify an overriding gcTime, so it inherits the client's default 5 minutes
    expect(def.gcTime).toBeUndefined();
  });

  it("lacksHighlight and lacksRepoHighlight return true when not cached and not fetching, false when cached", () => {
    const side = { blob: "blob-1", rev: "rev-1", path: "src/file.ts" };
    expect(lacksHighlight(fixtureRef, side)).toBe(true);
    expect(lacksRepoHighlight("octo", "purr", side)).toBe(true);

    const def = highlightQuery(fixtureRef, side.blob, side.rev, side.path);
    queryClient.setQueryData(def.queryKey, {
      blob: side.blob,
      language: "typescript",
      lines: ["const a = 1;"],
    });
    expect(lacksHighlight(fixtureRef, side)).toBe(false);
    expect(lacksRepoHighlight("octo", "purr", side)).toBe(true);

    const repoDef = repoHighlightQuery("octo", "purr", side.blob, side.rev, side.path);
    queryClient.setQueryData(repoDef.queryKey, {
      blob: side.blob,
      language: "typescript",
      lines: ["const a = 1;"],
    });
    expect(lacksRepoHighlight("octo", "purr", side)).toBe(false);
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

  it("repoHighlightQuery joins an in-flight repoHighlightBulkQuery without sending a second request", async () => {
    const side = { blob: "blob-1", rev: "rev-1", path: "src/file.ts" };
    const gate = Promise.withResolvers<Response>();
    const urls: string[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn((input: string | URL | Request) => {
        const url =
          typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
        urls.push(url);
        return gate.promise;
      }),
    );

    const prefetch = prefetchRepoHighlights("octo", "purr", [side]);
    const single = queryClient.fetchQuery(
      repoHighlightQuery("octo", "purr", side.blob, side.rev, side.path),
    );
    gate.resolve(
      new Response(
        JSON.stringify({
          sides: [{ blob: "blob-1", language: "typescript", lines: ["highlighted"] }],
        }),
        { status: 200 },
      ),
    );
    await prefetch;
    expect((await single).lines).toEqual(["highlighted"]);
    expect(urls).toEqual(["/api/repos/octo/purr/highlight/bulk"]);
  });
});

import { beforeEach, describe, expect, it, vi } from "vitest";
import { queryClient } from "../queryClient.ts";
import { fixtureRef } from "../test/fixtures.tsx";
import { lacksHighlight, nextEpoch } from "../queries.ts";
import { highlightKey } from "./keys.ts";
import { highlightQuery, prefetchHighlights } from "./highlight.ts";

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

  it("highlightQuery uses default gcTime (no 10-minute override)", () => {
    const def = highlightQuery(fixtureRef, "blob-1", "rev-1", "src/file.ts");
    // Definition does not specify an overriding gcTime, so it inherits the client's default 5 minutes
    expect(def.gcTime).toBeUndefined();
  });

  it("lacksHighlight returns true when not cached and not fetching, false when cached or fetching", () => {
    const side = { blob: "blob-1", rev: "rev-1", path: "src/file.ts" };
    expect(lacksHighlight(fixtureRef, side)).toBe(true);

    const def = highlightQuery(fixtureRef, side.blob, side.rev, side.path);
    queryClient.setQueryData(def.queryKey, {
      blob: side.blob,
      language: "typescript",
      lines: ["const a = 1;"],
    });

    expect(lacksHighlight(fixtureRef, side)).toBe(false);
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
});

import { describe, expect, it } from "vitest";
import type { PrRefPayload, PrStack, PrStackLayer } from "@purr/api-types";

import { scoped } from "../test/scopes.ts";
import { layerIdentity, layerRef, stackChipLabel } from "./stackLayers.ts";

const ref: PrRefPayload = {
  locator: "L128",
  repoPath: "octo/purr",
  repoName: "purr",
  repoOwner: "octo",
  number: 128,
};

const layer = (overrides: Partial<PrStackLayer> = {}): PrStackLayer => ({
  locator: `L${overrides.number ?? 100}`,
  number: 100,
  position: 1,
  title: "fix(web): settings modal toggle",
  state: "OPEN",
  isDraft: false,
  headRefName: "v29/polish",
  ...overrides,
});

const stack = (overrides: Partial<PrStack> = {}): PrStack => ({
  key: "S1",
  number: 131,
  size: 25,
  position: 23,
  baseRefName: "main",
  layers: [
    layer({ number: 100, position: 1, headRefName: "v29/polish" }),
    layer({ number: 127, position: 22, headRefName: "v211/tab-identity" }),
    layer({ number: 128, position: 23, headRefName: "v211/multiline", title: "current" }),
    layer({ number: 129, position: 24, headRefName: "v211/tab-reorder" }),
  ],
  ...overrides,
});

describe("layerRef", () => {
  it("keeps the repo path, takes the layer's server-named locator and number", () => {
    expect(layerRef(ref, layer({ number: 129, locator: "L-layer" }))).toEqual({
      locator: "L-layer",
      repoPath: "octo/purr",
      repoName: "purr",
      repoOwner: "octo",
      number: 129,
    });
  });
});

describe("layerRef's scopes", () => {
  it("are the open PR's own: a stack is in one repository", () => {
    const { scopes } = scoped(ref);
    expect(layerRef({ ...ref, scopes }, layer({ number: 129 })).scopes).toEqual(scopes);
  });
});

describe("layerIdentity", () => {
  it("bases position 1 on the stack's trunk", () => {
    const identity = layerIdentity(
      stack(),
      layer({ number: 100, position: 1 }),
      "2026-09-15T00:00:00Z",
    );
    expect(identity).toEqual({
      title: "fix(web): settings modal toggle",
      state: "OPEN",
      isDraft: false,
      headRefName: "v29/polish",
      baseRefName: "main",
      asOf: "2026-09-15T00:00:00Z",
    });
  });

  it("stamps the SOURCE identity's asOf verbatim, never wall-clock now", () => {
    // `mergeIdentity` keeps the newer `asOf`, so a seed stamped "now" would
    // outrank the real identity answer replayed out of the 30s server cache
    // and strand the reopened layer tab without a `stack`.
    const before = Date.now();
    const identity = layerIdentity(
      stack(),
      layer({ number: 100, position: 1 }),
      "2020-01-01T00:00:00Z",
    );
    expect(identity.asOf).toBe("2020-01-01T00:00:00Z");
    expect(Date.parse(identity.asOf)).toBeLessThan(before);
  });

  it("bases a higher layer on the layer directly below it", () => {
    const identity = layerIdentity(
      stack(),
      layer({ number: 129, position: 24, headRefName: "v211/tab-reorder" }),
      "2026-09-15T00:00:00Z",
    );
    expect(identity.baseRefName).toBe("v211/multiline");
  });

  it("falls back to the stack's trunk when the layer below is missing (viewer can't see it)", () => {
    const identity = layerIdentity(
      stack({ layers: [layer({ number: 129, position: 24, headRefName: "v211/tab-reorder" })] }),
      layer({ number: 129, position: 24, headRefName: "v211/tab-reorder" }),
      "2026-09-15T00:00:00Z",
    );
    expect(identity.baseRefName).toBe("main");
  });
});

describe("stackChipLabel", () => {
  it("renders 'Stack #N · position/size'", () => {
    expect(stackChipLabel({ number: 131, position: 23, size: 25 })).toBe("Stack #131 · 23/25");
  });
});

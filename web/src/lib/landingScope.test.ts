import { beforeEach, describe, expect, it } from "vitest";
import { act, renderHook } from "@testing-library/react";
import type { FinderScope } from "@purr/api-types";

import { resetLandingScope, setLandingScope, useLandingScope } from "./landingScope.ts";

const PURR: FinderScope = { kind: "repo", owner: "faux-org", repo: "demo" };
const CLI: FinderScope = { kind: "repo", owner: "cli", repo: "cli" };

describe("landingScope", () => {
  beforeEach(resetLandingScope);

  it("starts with no explicit choice", () => {
    const { result } = renderHook(() => useLandingScope());
    expect(result.current).toBeNull();
  });

  it("setLandingScope is visible to every subscriber immediately — the whole point of sharing one chip", () => {
    const finder = renderHook(() => useLandingScope());
    const dashboard = renderHook(() => useLandingScope());
    act(() => {
      setLandingScope(PURR);
    });
    expect(finder.result.current).toEqual(PURR);
    expect(dashboard.result.current).toEqual(PURR);
  });

  it("a later choice overwrites the earlier one for every subscriber", () => {
    const { result } = renderHook(() => useLandingScope());
    act(() => {
      setLandingScope(PURR);
      setLandingScope(CLI);
    });
    expect(result.current).toEqual(CLI);
  });

  it("resetLandingScope clears back to null (test isolation, like resetUi)", () => {
    setLandingScope(PURR);
    resetLandingScope();
    const { result } = renderHook(() => useLandingScope());
    expect(result.current).toBeNull();
  });
});

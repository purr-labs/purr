import { act, renderHook } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { useRangeSelection } from "./useRangeSelection.ts";

describe("useRangeSelection", () => {
  it("toggles individual items and Shift-selects inclusive display ranges in either direction", () => {
    const ordered = ["a", "b", "c", "d"];
    const { result } = renderHook(() => useRangeSelection(ordered));

    act(() => result.current.toggleSelect("b", false));
    expect(Array.from(result.current.selectedKeys)).toEqual(["b"]);
    expect(result.current.someVisibleSelected).toBe(true);
    expect(result.current.allVisibleSelected).toBe(false);

    act(() => result.current.toggleSelect("d", true));
    expect(Array.from(result.current.selectedKeys)).toEqual(["b", "c", "d"]);

    act(() => result.current.toggleSelect("a", true));
    expect(new Set(result.current.selectedKeys)).toEqual(new Set(["a", "b", "c", "d"]));
    expect(result.current.allVisibleSelected).toBe(true);
  });

  it("retains selections inside collapsed groups while pruning removed items via retainKeys", () => {
    const allOpen = new Set(["a", "b", "c"]);
    const { result, rerender } = renderHook(
      ({ visible, retain }) => useRangeSelection(visible, retain),
      { initialProps: { visible: ["a", "b", "c"], retain: allOpen } },
    );

    act(() => result.current.toggleSelectAllVisible());
    expect(result.current.selectedKeys.size).toBe(3);

    // Collapse group hiding "b" -> "b" stays selected because it is still in `retain`
    rerender({ visible: ["a", "c"], retain: allOpen });
    expect(new Set(result.current.selectedKeys)).toEqual(new Set(["a", "b", "c"]));

    // Close "c" -> "c" is pruned once absent from `retain`
    rerender({ visible: ["a"], retain: new Set(["a", "b"]) });
    expect(new Set(result.current.selectedKeys)).toEqual(new Set(["a", "b"]));
  });
});

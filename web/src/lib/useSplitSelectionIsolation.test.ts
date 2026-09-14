import { act, renderHook } from "@testing-library/react";
import { useRef } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";

import { useSplitSelectionIsolation } from "./useSplitSelectionIsolation.ts";

const setupTable = () => {
  const table = document.createElement("table");
  table.className = "diff-table split";
  table.innerHTML = `
    <tbody>
      <tr>
        <td class="num" data-side="LEFT">1</td>
        <td class="code left" data-side="LEFT">left code 1</td>
        <td class="num" data-side="RIGHT">1</td>
        <td class="code right" data-side="RIGHT">right code 1</td>
      </tr>
      <tr>
        <td class="num" data-side="LEFT">2</td>
        <td class="code left" data-side="LEFT">left code 2</td>
        <td class="num" data-side="RIGHT">2</td>
        <td class="code right" data-side="RIGHT">right code 2</td>
      </tr>
    </tbody>
  `;
  document.body.appendChild(table);
  return table;
};

describe("useSplitSelectionIsolation", () => {
  afterEach(() => {
    document.body.innerHTML = "";
    window.getSelection()?.removeAllRanges();
    vi.restoreAllMocks();
  });

  it("sets data-selecting-side='RIGHT' on mousedown on a right cell", () => {
    const table = setupTable();
    const rightCell = table.querySelector('td.code[data-side="RIGHT"]')!;

    renderHook(() => {
      const ref = useRef<HTMLTableElement>(table);
      useSplitSelectionIsolation(ref, true);
    });

    rightCell.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, button: 0 }));
    expect(table.dataset.selectingSide).toBe("RIGHT");
  });

  it("sets data-selecting-side='LEFT' on mousedown on a left cell", () => {
    const table = setupTable();
    const leftCell = table.querySelector('td.code[data-side="LEFT"]')!;

    renderHook(() => {
      const ref = useRef<HTMLTableElement>(table);
      useSplitSelectionIsolation(ref, true);
    });

    leftCell.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, button: 0 }));
    expect(table.dataset.selectingSide).toBe("LEFT");
  });

  it("ignores non-primary mouse clicks", () => {
    const table = setupTable();
    const rightCell = table.querySelector('td.code[data-side="RIGHT"]')!;

    renderHook(() => {
      const ref = useRef<HTMLTableElement>(table);
      useSplitSelectionIsolation(ref, true);
    });

    rightCell.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, button: 2 }));
    expect(table.dataset.selectingSide).toBeUndefined();
  });

  it("clears selecting side when clicking outside the table", () => {
    const table = setupTable();
    const rightCell = table.querySelector('td.code[data-side="RIGHT"]')!;
    const outside = document.createElement("div");
    document.body.appendChild(outside);

    renderHook(() => {
      const ref = useRef<HTMLTableElement>(table);
      useSplitSelectionIsolation(ref, true);
    });

    rightCell.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, button: 0 }));
    expect(table.dataset.selectingSide).toBe("RIGHT");

    outside.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, button: 0 }));
    expect(table.dataset.selectingSide).toBeUndefined();
  });

  it("does nothing when active is false", () => {
    const table = setupTable();
    const rightCell = table.querySelector('td.code[data-side="RIGHT"]')!;

    renderHook(() => {
      const ref = useRef<HTMLTableElement>(table);
      useSplitSelectionIsolation(ref, false);
    });

    rightCell.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, button: 0 }));
    expect(table.dataset.selectingSide).toBeUndefined();
  });

  it("clears selecting side on mouseup when selection is collapsed", async () => {
    vi.useFakeTimers();
    const table = setupTable();
    const rightCell = table.querySelector('td.code[data-side="RIGHT"]')!;

    renderHook(() => {
      const ref = useRef<HTMLTableElement>(table);
      useSplitSelectionIsolation(ref, true);
    });

    rightCell.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, button: 0 }));
    expect(table.dataset.selectingSide).toBe("RIGHT");

    window.dispatchEvent(new MouseEvent("mouseup", { bubbles: true, button: 0 }));
    act(() => {
      vi.advanceTimersByTime(10);
    });
    expect(table.dataset.selectingSide).toBeUndefined();
    vi.useRealTimers();
  });

  it("retains selecting side on mouseup when selection is NOT collapsed, and clears on selectionchange", () => {
    const table = setupTable();
    const rightCell = table.querySelector('td.code[data-side="RIGHT"]')!;

    renderHook(() => {
      const ref = useRef<HTMLTableElement>(table);
      useSplitSelectionIsolation(ref, true);
    });

    const range = document.createRange();
    range.selectNodeContents(rightCell);
    const sel = window.getSelection();
    sel?.removeAllRanges();
    sel?.addRange(range);

    rightCell.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, button: 0 }));
    expect(table.dataset.selectingSide).toBe("RIGHT");

    // mouseup occurs, but user dragged so selection is not collapsed
    window.dispatchEvent(new MouseEvent("mouseup", { bubbles: true, button: 0 }));
    expect(table.dataset.selectingSide).toBe("RIGHT");

    // Later, selection collapses (e.g. user deselects or clicks elsewhere)
    sel?.removeAllRanges();
    document.dispatchEvent(new Event("selectionchange"));
    expect(table.dataset.selectingSide).toBeUndefined();
  });

  it("cleans up selecting side attribute on unmount", () => {
    const table = setupTable();
    const rightCell = table.querySelector('td.code[data-side="RIGHT"]')!;

    const { unmount } = renderHook(() => {
      const ref = useRef<HTMLTableElement>(table);
      useSplitSelectionIsolation(ref, true);
    });

    rightCell.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, button: 0 }));
    expect(table.dataset.selectingSide).toBe("RIGHT");

    unmount();
    expect(table.dataset.selectingSide).toBeUndefined();
  });
});

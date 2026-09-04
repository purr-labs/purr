import { useRef, type ReactNode } from "react";
import { cleanup, fireEvent, render } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { usePaneResize, type UsePaneResizeOptions } from "./usePaneResize.ts";

/**
 * Every value the hook asked to persist, in order — this harness's stand-in for
 * the durable ui-state store the real callers write to (see lib/uiState.ts).
 */
let persisted: number[] = [];

/**
 * A minimal harness rendering the hook's target element and its divider —
 * the hook itself renders nothing, so a component is needed to exercise it
 * through real DOM events (pointer/keyboard), same as `DiffPane.test.tsx`'s
 * `SplitResizeHandle` coverage.
 */
const Harness = (props: Partial<UsePaneResizeOptions>): ReactNode => {
  const targetRef = useRef<HTMLDivElement>(null);
  const { value, handleProps } = usePaneResize({
    axis: "column",
    stored: undefined,
    persist: (next) => persisted.push(next),
    defaultValue: 100,
    min: 0,
    max: 200,
    targetRef,
    fromPointer: (pos, rect) => pos - rect.left,
    ...props,
  });
  return (
    <div>
      <div ref={targetRef} data-testid="target" />
      <div data-testid="handle" {...handleProps} />
      <div data-testid="value">{value}</div>
    </div>
  );
};

/** `target.getBoundingClientRect()` is unmocked-zero in jsdom; stub a fixed layout. */
const stubTargetRect = (rect: DOMRect): void => {
  const target = document.querySelector<HTMLElement>('[data-testid="target"]');
  expect(target).toBeTruthy();
  vi.spyOn(target!, "getBoundingClientRect").mockReturnValue(rect);
};

const readValue = (): number =>
  Number(document.querySelector('[data-testid="value"]')!.textContent);

beforeEach(() => {
  persisted = [];
});
afterEach(() => {
  cleanup();
  // `document` is shared by every test in this file, and the cleanup suite below
  // spies on its `addEventListener`/`removeEventListener`. Those spies call
  // through, so nothing breaks visibly — but left un-restored, every later test
  // runs against a wrapped `document` whose call log keeps growing, and a second
  // `spyOn` for the same method stacks on top of the first.
  vi.restoreAllMocks();
});

describe("usePaneResize — pointer drag", () => {
  it("maps a pointer position to a value via fromPointer", () => {
    render(<Harness />);
    stubTargetRect(new DOMRect(0, 0, 400, 400));
    const handle = document.querySelector('[data-testid="handle"]')!;

    fireEvent.pointerDown(handle, { clientX: 100, pointerId: 1 });
    fireEvent(document, new PointerEvent("pointermove", { pointerId: 1, clientX: 150 }));

    expect(readValue()).toBe(150); // fromPointer: clientX - rect.left(0)
  });

  it("clamps the dragged value to [min, max]", () => {
    render(<Harness min={0} max={200} />);
    stubTargetRect(new DOMRect(0, 0, 400, 400));
    const handle = document.querySelector('[data-testid="handle"]')!;

    fireEvent.pointerDown(handle, { clientX: 100, pointerId: 1 });
    fireEvent(document, new PointerEvent("pointermove", { pointerId: 1, clientX: 9999 }));
    expect(readValue()).toBe(200);

    fireEvent(document, new PointerEvent("pointermove", { pointerId: 1, clientX: -9999 }));
    expect(readValue()).toBe(0);
  });

  it("uses clientY (not clientX) for a row-axis handle", () => {
    render(
      <Harness
        axis="row"
        fromPointer={(pos, rect) => pos - rect.top}
        min={0}
        max={500}
        defaultValue={50}
      />,
    );
    stubTargetRect(new DOMRect(0, 0, 400, 400));
    const handle = document.querySelector('[data-testid="handle"]')!;

    fireEvent.pointerDown(handle, { clientX: 999, clientY: 30, pointerId: 1 });
    fireEvent(
      document,
      new PointerEvent("pointermove", { pointerId: 1, clientX: 999, clientY: 60 }),
    );

    expect(readValue()).toBe(60);
  });

  it("persists the last dragged value on pointerup, and not before", () => {
    render(<Harness />);
    stubTargetRect(new DOMRect(0, 0, 400, 400));
    const handle = document.querySelector('[data-testid="handle"]')!;

    fireEvent.pointerDown(handle, { clientX: 100, pointerId: 1 });
    fireEvent(document, new PointerEvent("pointermove", { pointerId: 1, clientX: 137 }));
    expect(persisted).toEqual([]); // not yet, mid-drag

    fireEvent(document, new PointerEvent("pointerup", { pointerId: 1 }));
    expect(persisted).toEqual([137]);
  });

  it("also persists on pointercancel (a stray OS/browser pointer reclaim)", () => {
    render(<Harness />);
    stubTargetRect(new DOMRect(0, 0, 400, 400));
    const handle = document.querySelector('[data-testid="handle"]')!;

    fireEvent.pointerDown(handle, { clientX: 100, pointerId: 1 });
    fireEvent(document, new PointerEvent("pointermove", { pointerId: 1, clientX: 142 }));
    fireEvent(document, new PointerEvent("pointercancel", { pointerId: 1 }));

    expect(persisted).toEqual([142]);
  });
});

describe("usePaneResize — double-click reset", () => {
  it("resets to defaultValue and persists it", () => {
    render(<Harness defaultValue={77} />);
    stubTargetRect(new DOMRect(0, 0, 400, 400));
    const handle = document.querySelector('[data-testid="handle"]')!;

    fireEvent.pointerDown(handle, { clientX: 100, pointerId: 1 });
    fireEvent(document, new PointerEvent("pointermove", { pointerId: 1, clientX: 190 }));
    fireEvent(document, new PointerEvent("pointerup", { pointerId: 1 }));
    expect(readValue()).not.toBe(77);

    fireEvent.dblClick(handle);
    expect(readValue()).toBe(77);
    expect(persisted.at(-1)).toBe(77);
  });
});

describe("usePaneResize — keyboard", () => {
  it("ArrowRight/ArrowLeft adjust a column handle by step, clamped, and persist", () => {
    render(<Harness defaultValue={100} min={0} max={200} step={16} />);
    const handle = document.querySelector('[data-testid="handle"]')!;

    fireEvent.keyDown(handle, { key: "ArrowRight" });
    expect(readValue()).toBe(116);
    expect(persisted).toEqual([116]);

    fireEvent.keyDown(handle, { key: "ArrowLeft" });
    fireEvent.keyDown(handle, { key: "ArrowLeft" });
    expect(readValue()).toBe(84);
  });

  it("ArrowUp/ArrowDown (not left/right) adjust a row handle", () => {
    render(<Harness axis="row" defaultValue={40} min={15} max={70} step={4} />);
    const handle = document.querySelector('[data-testid="handle"]')!;

    fireEvent.keyDown(handle, { key: "ArrowRight" }); // wrong axis — no-op
    expect(readValue()).toBe(40);

    fireEvent.keyDown(handle, { key: "ArrowDown" });
    expect(readValue()).toBe(44);
    fireEvent.keyDown(handle, { key: "ArrowUp" });
    expect(readValue()).toBe(40);
  });

  it("Home/End jump to min/max", () => {
    render(<Harness defaultValue={100} min={0} max={200} />);
    const handle = document.querySelector('[data-testid="handle"]')!;

    fireEvent.keyDown(handle, { key: "End" });
    expect(readValue()).toBe(200);
    fireEvent.keyDown(handle, { key: "Home" });
    expect(readValue()).toBe(0);
  });

  it("clamps arrow-key adjustment at the boundary", () => {
    render(<Harness defaultValue={200} min={0} max={200} step={16} />);
    const handle = document.querySelector('[data-testid="handle"]')!;

    fireEvent.keyDown(handle, { key: "ArrowRight" });
    expect(readValue()).toBe(200);
  });
});

describe("usePaneResize — persistence", () => {
  it("restores a valid persisted value on mount", () => {
    render(<Harness stored={163} defaultValue={100} min={0} max={200} />);
    expect(readValue()).toBe(163);
  });

  it("falls back to defaultValue when nothing is stored", () => {
    render(<Harness stored={undefined} defaultValue={88} min={0} max={200} />);
    expect(readValue()).toBe(88);
  });

  it("falls back to defaultValue for a non-finite stored value", () => {
    render(<Harness stored={Number.NaN} defaultValue={88} min={0} max={200} />);
    expect(readValue()).toBe(88);
  });

  it("clamps an out-of-range persisted value (e.g. from a shrunk clamp range)", () => {
    render(<Harness stored={9999} defaultValue={100} min={0} max={200} />);
    expect(readValue()).toBe(200);
  });
});

describe("usePaneResize — accessibility", () => {
  it("exposes a separator role with aria-orientation and a 0-100 aria-valuenow", () => {
    render(<Harness defaultValue={100} min={0} max={200} />);
    const handle = document.querySelector('[data-testid="handle"]')!;

    expect(handle.getAttribute("role")).toBe("separator");
    expect(handle.getAttribute("aria-orientation")).toBe("vertical");
    expect(handle.getAttribute("aria-valuenow")).toBe("50");
    expect(handle.getAttribute("aria-valuemin")).toBe("0");
    expect(handle.getAttribute("aria-valuemax")).toBe("100");
    expect(handle.getAttribute("tabindex")).toBe("0");
  });

  it("uses aria-orientation=horizontal for a row-axis handle", () => {
    render(<Harness axis="row" defaultValue={40} min={15} max={70} />);
    const handle = document.querySelector('[data-testid="handle"]')!;
    expect(handle.getAttribute("aria-orientation")).toBe("horizontal");
  });
});

describe("usePaneResize — cleanup", () => {
  it("removes the drag listeners on unmount, even mid-drag", () => {
    const { unmount } = render(<Harness />);
    stubTargetRect(new DOMRect(0, 0, 400, 400));
    const handle = document.querySelector('[data-testid="handle"]')!;
    const addSpy = vi.spyOn(document, "addEventListener");
    const removeSpy = vi.spyOn(document, "removeEventListener");

    fireEvent.pointerDown(handle, { clientX: 100, pointerId: 1 });
    const added = addSpy.mock.calls.map(([type]) => type);
    expect(added).toEqual(expect.arrayContaining(["pointermove", "pointerup", "pointercancel"]));

    unmount();
    const removed = removeSpy.mock.calls.map(([type]) => type);
    expect(removed).toEqual(expect.arrayContaining(["pointermove", "pointerup", "pointercancel"]));
  });

  it("a stray drag's listeners are replaced (not doubled) by a new pointerdown", () => {
    render(<Harness />);
    stubTargetRect(new DOMRect(0, 0, 400, 400));
    const handle = document.querySelector('[data-testid="handle"]')!;

    fireEvent.pointerDown(handle, { clientX: 100, pointerId: 1 });
    fireEvent.pointerDown(handle, { clientX: 110, pointerId: 2 }); // no pointerup between
    // The replacement drag belongs to pointer 2: the superseded pointer 1's
    // moves are ignored (a second finger must never yank the divider)...
    fireEvent(document, new PointerEvent("pointermove", { pointerId: 1, clientX: 150 }));
    expect(readValue()).toBe(100);
    // ...while pointer 2 drives it.
    fireEvent(document, new PointerEvent("pointermove", { pointerId: 2, clientX: 150 }));
    expect(readValue()).toBe(150);

    // Pointer 1's up doesn't end pointer 2's drag; pointer 2's does — and
    // exactly once, with no leaked listener from the superseded drag.
    fireEvent(document, new PointerEvent("pointerup", { pointerId: 1 }));
    fireEvent(document, new PointerEvent("pointermove", { pointerId: 2, clientX: 200 }));
    expect(readValue()).toBe(200);
    fireEvent(document, new PointerEvent("pointerup", { pointerId: 2 }));
    fireEvent(document, new PointerEvent("pointermove", { pointerId: 2, clientX: 300 }));
    expect(readValue()).toBe(200);
  });
});

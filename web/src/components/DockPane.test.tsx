import { Profiler, type ReactNode } from "react";
import { act, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { registerPaneHold } from "../lib/paneHolds.ts";
import { DockPane } from "./DockPane.tsx";

const HEIGHT = 300;

let events: string[] = [];
let frames: FrameRequestCallback[] = [];
let withdraw = (): void => {};
const onHeight = vi.fn();
const onRender = vi.fn();

const pane = (): HTMLElement => screen.getByRole("region", { name: "Dock" });
const handle = (): HTMLElement => screen.getByRole("separator", { name: "Resize dock" });
const height = (): string => pane().style.getPropertyValue("--dock-height");
const move = (clientY: number): void =>
  void fireEvent(document, new PointerEvent("pointermove", { pointerId: 1, clientY }));
const paint = (): void =>
  act(() => {
    for (const frame of frames.splice(0)) frame(performance.now());
  });

const Dock = (): ReactNode => (
  <Profiler id="dock" onRender={onRender}>
    <DockPane
      aria-label="Dock"
      resizeLabel="Resize dock"
      height={HEIGHT}
      onHeight={onHeight}
      defaultHeight={360}
      minHeight={180}
    >
      <p>Content</p>
    </DockPane>
  </Profiler>
);

beforeEach(() => {
  events = [];
  frames = [];
  vi.stubGlobal("requestAnimationFrame", (callback: FrameRequestCallback) => frames.push(callback));
  vi.stubGlobal("cancelAnimationFrame", () => {
    frames = [];
  });
  withdraw = registerPaneHold("main", {
    shift: () => {},
    begin: () => {
      events.push(`hold at ${height()}`);
      return { extend: () => events.push(`extend at ${height()}`) };
    },
  });
  render(<Dock />);
  // The pane's bottom edge is at 800.
  pane().getBoundingClientRect = () => new DOMRect(0, 500, 1000, HEIGHT);
  onHeight.mockReset();
  onRender.mockReset();
});

afterEach(() => {
  withdraw();
  vi.unstubAllGlobals();
});

describe("resizing a docked pane", () => {
  it("holds the diff once per drag, extends that hold before each frame's write, and renders nothing", () => {
    fireEvent.pointerDown(handle(), { clientY: 500, pointerId: 1 });
    expect(events).toEqual(["hold at 300px"]);

    move(480);
    move(460);
    paint();
    expect(height()).toBe("340px");
    move(440);
    paint();
    expect(height()).toBe("360px");
    expect(events).toEqual(["hold at 300px", "extend at 300px", "extend at 340px"]);
    expect(onRender).not.toHaveBeenCalled();
    expect(onHeight).not.toHaveBeenCalled();

    fireEvent(document, new PointerEvent("pointerup", { pointerId: 1, clientY: 440 }));
    expect(onHeight).toHaveBeenCalledWith(360);
  });

  it("extends the hold for the height a release commits before its frame ran", () => {
    fireEvent.pointerDown(handle(), { clientY: 500, pointerId: 1 });
    move(460);
    fireEvent(document, new PointerEvent("pointerup", { pointerId: 1, clientY: 460 }));
    expect(onHeight).toHaveBeenCalledWith(340);
    expect(height()).toBe("340px");
    expect(events).toEqual(["hold at 300px", "extend at 300px"]);
  });

  it.each(["pointerup", "pointercancel"])(
    "is back at the height it started from when a %s comes before that frame",
    (type) => {
      const value = handle().getAttribute("aria-valuenow");
      fireEvent.pointerDown(handle(), { clientY: 500, pointerId: 1 });
      move(460);
      paint();
      expect(height()).toBe("340px");
      move(500);
      fireEvent(document, new PointerEvent(type, { pointerId: 1, clientY: 500 }));
      expect(onHeight).toHaveBeenCalledWith(300);
      expect(height()).toBe("300px");
      expect(handle().getAttribute("aria-valuenow")).toBe(value);
    },
  );

  it("holds the diff before a key or a double click changes the height", () => {
    fireEvent.keyDown(handle(), { key: "ArrowUp" });
    expect(height()).toBe("316px");
    expect(events[0]).toBe("hold at 300px");
    expect(events.filter((event) => event.startsWith("hold"))).toHaveLength(1);

    events = [];
    fireEvent.doubleClick(handle());
    expect(height()).toBe("360px");
    expect(events[0]).toBe("hold at 316px");
    expect(events.filter((event) => event.startsWith("hold"))).toHaveLength(1);
  });

  it("holds nothing for a key that doesn't resize", () => {
    fireEvent.keyDown(handle(), { key: "Tab" });
    expect(events).toEqual([]);
  });
});

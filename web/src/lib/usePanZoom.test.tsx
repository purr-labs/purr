import { afterEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import {
  createPanZoomSyncGroup,
  formatSvgDownloadFilename,
  serializeSvgForDownload,
  usePanZoom,
  type PanZoomSyncGroup,
} from "./usePanZoom.ts";

function PanZoomHarness({
  label,
  enabled = true,
  wheelMode = "ctrl-only",
  panWhenUnzoomed = false,
  syncGroup = null,
  resetKey = "doc-1",
  onRender,
}: {
  label: string;
  enabled?: boolean;
  wheelMode?: "direct" | "ctrl-only";
  panWhenUnzoomed?: boolean;
  syncGroup?: PanZoomSyncGroup | null;
  resetKey?: string;
  onRender?: () => void;
}) {
  onRender?.();
  const pz = usePanZoom({
    enabled,
    wheelMode,
    panWhenUnzoomed,
    syncGroup,
    resetKey,
  });
  return (
    <div>
      <button type="button" onClick={pz.zoomIn} aria-label={`${label} zoom in`}>
        +
      </button>
      <button type="button" onClick={pz.zoomOut} aria-label={`${label} zoom out`}>
        -
      </button>
      <button type="button" onClick={pz.reset} aria-label={`${label} reset`}>
        Reset
      </button>
      <span data-testid={`${label}-pct`}>{pz.zoomPercent}%</span>
      {enabled && (
        <div
          ref={pz.viewportRef}
          data-testid={`${label}-vp`}
          onPointerDown={pz.onPointerDown}
          onDoubleClick={pz.onDoubleClick}
        >
          <div ref={pz.contentRef} data-testid={`${label}-stage`}>
            SVG
          </div>
        </div>
      )}
    </div>
  );
}

describe("usePanZoom", () => {
  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
  });

  it("zooms in/out/resets via buttons and double-click", () => {
    vi.spyOn(window, "requestAnimationFrame").mockImplementation((cb) => {
      cb(0);
      return 1;
    });

    render(<PanZoomHarness label="a" />);
    const stage = screen.getByTestId("a-stage");
    const pct = screen.getByTestId("a-pct");

    expect(pct.textContent).toBe("100%");
    expect(stage.style.transform).toBe("");

    fireEvent.click(screen.getByRole("button", { name: "a zoom in" }));
    expect(pct.textContent).toBe("125%");
    expect(stage.style.transform).toContain("scale(1.25)");

    fireEvent.doubleClick(screen.getByTestId("a-vp"));
    expect(pct.textContent).toBe("100%");
    expect(stage.style.transform).toBe("");
  });

  it("does not hijack normal wheel scroll in ctrl-only mode, but zooms on Ctrl+wheel", () => {
    vi.spyOn(window, "requestAnimationFrame").mockImplementation((cb) => {
      cb(0);
      return 1;
    });

    render(<PanZoomHarness label="inline" wheelMode="ctrl-only" />);
    const vp = screen.getByTestId("inline-vp");
    const stage = screen.getByTestId("inline-stage");

    const plainWheel = new WheelEvent("wheel", { deltaY: -120, cancelable: true });
    vp.dispatchEvent(plainWheel);
    expect(plainWheel.defaultPrevented).toBe(false);
    expect(stage.style.transform).toBe("");

    const ctrlWheel = new WheelEvent("wheel", { deltaY: -120, ctrlKey: true, cancelable: true });
    vp.dispatchEvent(ctrlWheel);
    expect(ctrlWheel.defaultPrevented).toBe(true);
    expect(stage.style.transform).toContain("scale(");
  });

  it("pans imperatively without committing React state during pointermove and syncs sibling panes", () => {
    vi.spyOn(window, "requestAnimationFrame").mockImplementation((cb) => {
      cb(0);
      return 1;
    });

    const syncGroup = createPanZoomSyncGroup();
    const renderCountA = vi.fn();
    const renderCountB = vi.fn();

    render(
      <>
        <PanZoomHarness
          label="left"
          panWhenUnzoomed
          syncGroup={syncGroup}
          onRender={renderCountA}
        />
        <PanZoomHarness
          label="right"
          panWhenUnzoomed
          syncGroup={syncGroup}
          onRender={renderCountB}
        />
      </>,
    );

    const rendersBeforeDragA = renderCountA.mock.calls.length;
    const rendersBeforeDragB = renderCountB.mock.calls.length;

    const leftVp = screen.getByTestId("left-vp");
    const leftStage = screen.getByTestId("left-stage");
    const rightStage = screen.getByTestId("right-stage");

    fireEvent.pointerDown(leftVp, { pointerId: 1, button: 0, clientX: 100, clientY: 100 });
    act(() => {
      window.dispatchEvent(
        new PointerEvent("pointermove", { pointerId: 1, clientX: 140, clientY: 120 }),
      );
      window.dispatchEvent(
        new PointerEvent("pointermove", { pointerId: 1, clientX: 160, clientY: 130 }),
      );
    });

    // Zero React re-renders during continuous pointermove on both panes!
    expect(renderCountA.mock.calls.length).toBe(rendersBeforeDragA);
    expect(renderCountB.mock.calls.length).toBe(rendersBeforeDragB);
    expect(leftStage.style.transform).toBe("translate3d(60px, 30px, 0) scale(1)");
    expect(rightStage.style.transform).toBe("translate3d(60px, 30px, 0) scale(1)");

    act(() => {
      window.dispatchEvent(
        new PointerEvent("pointerup", { pointerId: 1, clientX: 160, clientY: 130 }),
      );
    });
    expect(leftStage.style.transform).toBe("translate3d(60px, 30px, 0) scale(1)");
  });

  it("coalesces getBoundingClientRect reads to once per wheel burst (M1)", () => {
    vi.spyOn(window, "requestAnimationFrame").mockImplementation((cb) => {
      cb(0);
      return 1;
    });

    const onRender = vi.fn();
    render(<PanZoomHarness label="wheel" wheelMode="direct" onRender={onRender} />);
    const vp = screen.getByTestId("wheel-vp");
    const rectSpy = vi.spyOn(vp, "getBoundingClientRect").mockReturnValue({
      left: 0,
      top: 0,
      right: 400,
      bottom: 300,
      width: 400,
      height: 300,
      x: 0,
      y: 0,
      toJSON: () => ({}),
    });

    const rendersBefore = onRender.mock.calls.length;
    for (let i = 0; i < 20; i++) {
      vp.dispatchEvent(
        new WheelEvent("wheel", { deltaY: -40, clientX: 200, clientY: 150, cancelable: true }),
      );
    }

    expect(onRender.mock.calls.length).toBe(rendersBefore);
    expect(rectSpy).toHaveBeenCalledTimes(1);
  });

  it("rejects overlapping pointers, cleans up listeners on unmount, and defers pointer capture past drag threshold (M2, M5)", () => {
    vi.spyOn(window, "requestAnimationFrame").mockImplementation((cb) => {
      cb(0);
      return 1;
    });

    const addSpy = vi.spyOn(window, "addEventListener");
    const removeSpy = vi.spyOn(window, "removeEventListener");

    const { unmount } = render(<PanZoomHarness label="cap" panWhenUnzoomed />);
    const vp = screen.getByTestId("cap-vp");
    const captureSpy = vi.fn();
    vp.setPointerCapture = captureSpy;

    // Click without exceeding 3px threshold never captures pointer (preserves node clicks).
    fireEvent.pointerDown(vp, { pointerId: 10, button: 0, clientX: 50, clientY: 50 });
    act(() => {
      window.dispatchEvent(
        new PointerEvent("pointermove", { pointerId: 10, clientX: 51, clientY: 51 }),
      );
      window.dispatchEvent(
        new PointerEvent("pointerup", { pointerId: 10, clientX: 51, clientY: 51 }),
      );
    });
    expect(captureSpy).not.toHaveBeenCalled();

    // Overlapping pointer down + unmount mid-drag leaves zero leaked pointermove listeners.
    fireEvent.pointerDown(vp, { pointerId: 20, button: 0, clientX: 50, clientY: 50 });
    fireEvent.pointerDown(vp, { pointerId: 21, button: 0, clientX: 60, clientY: 60 });
    unmount();

    const addedMove = addSpy.mock.calls.filter(([type]) => type === "pointermove").length;
    const removedMove = removeSpy.mock.calls.filter(([type]) => type === "pointermove").length;
    expect(removedMove).toBe(addedMove);
  });

  it("initializes late-joining synced panes from the group's current transform (m1)", () => {
    vi.spyOn(window, "requestAnimationFrame").mockImplementation((cb) => {
      cb(0);
      return 1;
    });

    const syncGroup = createPanZoomSyncGroup();
    const { rerender } = render(<PanZoomHarness label="first" syncGroup={syncGroup} />);
    fireEvent.click(screen.getByRole("button", { name: "first zoom in" }));
    expect(screen.getByTestId("first-pct").textContent).toBe("125%");

    rerender(
      <>
        <PanZoomHarness label="first" syncGroup={syncGroup} />
        <PanZoomHarness label="second" syncGroup={syncGroup} />
      </>,
    );
    expect(screen.getByTestId("second-pct").textContent).toBe("125%");
    expect(screen.getByTestId("second-stage").style.transform).toContain("scale(1.25)");

    // Re-enabling sync also inherits identity when a pane zoomed independently.
    rerender(
      <>
        <PanZoomHarness label="first" syncGroup={syncGroup} />
        <PanZoomHarness label="second" syncGroup={null} />
      </>,
    );
    fireEvent.click(screen.getByRole("button", { name: "first reset" }));
    fireEvent.click(screen.getByRole("button", { name: "second zoom in" }));
    expect(screen.getByTestId("second-pct").textContent).toBe("156%");

    rerender(
      <>
        <PanZoomHarness label="first" syncGroup={syncGroup} />
        <PanZoomHarness label="second" syncGroup={syncGroup} />
      </>,
    );
    expect(screen.getByTestId("second-pct").textContent).toBe("100%");
    expect(screen.getByTestId("second-stage").style.transform).toBe("");
  });

  it("cancels pending wheel settlement timer on disable so stale transforms cannot overwrite sibling panes (m2)", () => {
    vi.useFakeTimers();
    vi.spyOn(window, "requestAnimationFrame").mockImplementation((cb) => {
      cb(0);
      return 1;
    });

    const syncGroup = createPanZoomSyncGroup();
    const { rerender } = render(
      <>
        <PanZoomHarness label="a" wheelMode="direct" syncGroup={syncGroup} />
        <PanZoomHarness label="b" wheelMode="direct" syncGroup={syncGroup} />
      </>,
    );

    const vpA = screen.getByTestId("a-vp");
    vpA.dispatchEvent(new WheelEvent("wheel", { deltaY: -40, cancelable: true }));

    // Disable pane A before its 120ms wheel settlement timer fires, then zoom pane B.
    rerender(
      <>
        <PanZoomHarness label="a" enabled={false} wheelMode="direct" syncGroup={syncGroup} />
        <PanZoomHarness label="b" wheelMode="direct" syncGroup={syncGroup} />
      </>,
    );
    fireEvent.click(screen.getByRole("button", { name: "b zoom in" }));
    const pctAfterB = screen.getByTestId("b-pct").textContent;

    act(() => {
      vi.advanceTimersByTime(200);
    });
    expect(screen.getByTestId("b-pct").textContent).toBe(pctAfterB);
    vi.useRealTimers();
  });

  it("serializes foreignObject HTML into valid image/svg+xml and preserves Before/After filenames (M3, m4)", () => {
    const htmlSvg =
      '<svg id="m1"><g><foreignObject width="100" height="40"><div xmlns="http://www.w3.org/1999/xhtml">Start<br>here</div></foreignObject></g></svg>';
    const xml = serializeSvgForDownload(htmlSvg);
    expect(xml).toContain('xmlns="http://www.w3.org/2000/svg"');
    const doc = new DOMParser().parseFromString(xml, "image/svg+xml");
    expect(doc.querySelector("parsererror")).toBeNull();

    expect(formatSvgDownloadFilename("diagrams/request-flow.mmd (Before)")).toBe(
      "request-flow-before.svg",
    );
    expect(formatSvgDownloadFilename("diagrams/request-flow.mmd (After)")).toBe(
      "request-flow-after.svg",
    );
  });

  it("repaints the retained transform when an unsynchronized stage unmounts and remounts (Source -> Diagram)", () => {
    vi.spyOn(window, "requestAnimationFrame").mockImplementation((cb) => {
      cb(0);
      return 1;
    });

    const { rerender } = render(<PanZoomHarness label="toggle" enabled />);
    fireEvent.click(screen.getByRole("button", { name: "toggle zoom in" }));
    expect(screen.getByTestId("toggle-pct").textContent).toBe("125%");
    expect(screen.getByTestId("toggle-stage").style.transform).toContain("scale(1.25)");

    // Switch to Source mode (stage unmounts, enabled=false)
    rerender(<PanZoomHarness label="toggle" enabled={false} />);
    expect(screen.queryByTestId("toggle-stage")).toBeNull();

    // Return to Diagram mode (stage remounts, enabled=true)
    rerender(<PanZoomHarness label="toggle" enabled />);
    expect(screen.getByTestId("toggle-pct").textContent).toBe("125%");
    expect(screen.getByTestId("toggle-stage").style.transform).toContain("scale(1.25)");
  });
});

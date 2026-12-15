import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type PointerEvent as ReactPointerEvent,
  type RefObject,
} from "react";

export interface PanZoomState {
  scale: number;
  tx: number;
  ty: number;
}

export interface PanZoomSyncGroup {
  getState: () => PanZoomState;
  subscribe: (
    listener: (state: PanZoomState, source: symbol, commit: boolean) => void,
  ) => () => void;
  publish: (state: PanZoomState, source: symbol, commit: boolean) => void;
}

const IDENTITY: PanZoomState = { scale: 1, tx: 0, ty: 0 };

export const createPanZoomSyncGroup = (): PanZoomSyncGroup => {
  const listeners = new Set<(state: PanZoomState, source: symbol, commit: boolean) => void>();
  let current: PanZoomState = { ...IDENTITY };
  return {
    getState() {
      return { ...current };
    },
    subscribe(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    publish(state, source, commit) {
      current = { ...state };
      for (const listener of listeners) {
        listener(state, source, commit);
      }
    },
  };
};

export const PAN_ZOOM_MIN_SCALE = 0.25;
export const PAN_ZOOM_MAX_SCALE = 4;
export const PAN_ZOOM_STEP = 1.25;

const clampScale = (scale: number): number =>
  Math.min(PAN_ZOOM_MAX_SCALE, Math.max(PAN_ZOOM_MIN_SCALE, scale));

const isIdentityState = (s: PanZoomState): boolean =>
  Math.abs(s.scale - 1) <= 0.005 && Math.abs(s.tx) <= 0.5 && Math.abs(s.ty) <= 0.5;

export interface UsePanZoomOptions {
  /** Whether pan/zoom interaction is active. */
  enabled?: boolean;
  /**
   * `"direct"` zooms on any wheel event (lightbox).
   * `"ctrl-only"` zooms only on Ctrl/Meta+wheel so normal page scrolling is never hijacked.
   */
  wheelMode: "direct" | "ctrl-only";
  /** Whether dragging pans even at scale === 1 (true in lightbox, false inline). */
  panWhenUnzoomed?: boolean;
  /** Optional sync group to keep sibling diagrams (2-up Before/After) in lockstep. */
  syncGroup?: PanZoomSyncGroup | null;
  /** Reset transform when this key changes (e.g. new diagram/image). */
  resetKey?: string;
}

export interface UsePanZoomResult {
  viewportRef: RefObject<HTMLDivElement | null>;
  contentRef: RefObject<HTMLDivElement | null>;
  /** Committed integer percentage (e.g. 100) for toolbar display. */
  zoomPercent: number;
  /** True when transform differs from identity (zoomed or panned). */
  isTransformed: boolean;
  zoomIn: () => void;
  zoomOut: () => void;
  reset: () => void;
  setScale: (nextScale: number) => void;
  onPointerDown: (e: ReactPointerEvent<HTMLDivElement>) => void;
  onDoubleClick: () => void;
  /** Returns true (and resets) if the most recent pointer interaction was a pan drag. */
  consumeDrag: () => boolean;
}

/**
 * Imperative, 60/120fps pan & zoom controller.
 *
 * - Continuous gestures (`pointermove`, `wheel`) paint `transform: translate3d(...) scale(...)`
 *   inside `requestAnimationFrame` without invoking React `setState` per frame (§2.1).
 * - Viewport geometry is measured at most once per wheel burst, never on every event (§2.2).
 * - Pointer capture is deferred until movement exceeds the drag threshold so genuine clicks
 *   on zoomed SVG descendants are never swallowed by the viewport.
 */
export const usePanZoom = ({
  enabled = true,
  wheelMode,
  panWhenUnzoomed = false,
  syncGroup = null,
  resetKey,
}: UsePanZoomOptions): UsePanZoomResult => {
  const viewportRef = useRef<HTMLDivElement | null>(null);
  const contentRef = useRef<HTMLDivElement | null>(null);
  const sourceIdRef = useRef<symbol>(Symbol("pan-zoom"));
  const stateRef = useRef<PanZoomState>({ ...IDENTITY });
  const rafRef = useRef<number | null>(null);
  const wheelCommitTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const wheelBurstRectRef = useRef<{
    left: number;
    top: number;
    width: number;
    height: number;
  } | null>(null);
  const activeGestureCleanupRef = useRef<(() => void) | null>(null);
  const isPanningRef = useRef(false);
  const lastDragMovedRef = useRef(false);
  const prevResetKeyRef = useRef(resetKey);

  const [zoomPercent, setZoomPercent] = useState(100);
  const [isTransformed, setIsTransformed] = useState(false);

  const commitUi = useCallback(() => {
    const s = stateRef.current;
    const pct = Math.round(s.scale * 100);
    const transformed = !isIdentityState(s);
    setZoomPercent((prev) => (prev === pct ? prev : pct));
    setIsTransformed((prev) => (prev === transformed ? prev : transformed));
  }, []);

  const paintNow = useCallback(() => {
    rafRef.current = null;
    const el = contentRef.current;
    const vp = viewportRef.current;
    if (!el) return;
    const s = stateRef.current;
    el.style.transform = isIdentityState(s)
      ? ""
      : `translate3d(${s.tx}px, ${s.ty}px, 0) scale(${s.scale})`;
    if (vp) {
      const canPan = enabled && (panWhenUnzoomed || s.scale > 1.005);
      vp.dataset.panState = isPanningRef.current ? "grabbing" : canPan ? "grab" : "idle";
    }
  }, [enabled, panWhenUnzoomed]);

  const schedulePaint = useCallback(() => {
    if (rafRef.current !== null) return;
    if (typeof requestAnimationFrame === "function") {
      let ranSync = false;
      const id = requestAnimationFrame(() => {
        ranSync = true;
        paintNow();
      });
      rafRef.current = ranSync ? null : id;
    } else {
      paintNow();
    }
  }, [paintNow]);

  const cancelActiveGesture = useCallback(() => {
    const cleanup = activeGestureCleanupRef.current;
    if (cleanup) {
      activeGestureCleanupRef.current = null;
      cleanup();
    }
  }, []);

  const cancelWheelBurst = useCallback(() => {
    if (wheelCommitTimerRef.current !== null) {
      clearTimeout(wheelCommitTimerRef.current);
      wheelCommitTimerRef.current = null;
    }
    wheelBurstRectRef.current = null;
  }, []);

  const applyState = useCallback(
    (next: PanZoomState, { broadcast, commit }: { broadcast: boolean; commit: boolean }) => {
      stateRef.current = next;
      schedulePaint();
      if (broadcast && syncGroup) {
        syncGroup.publish(next, sourceIdRef.current, commit);
      }
      if (commit) {
        commitUi();
      }
    },
    [schedulePaint, syncGroup, commitUi],
  );

  // Reset ONLY when `resetKey` actually changes (not on initial mount, so a
  // late-joining synced pane inherits the group's current transform cleanly).
  useEffect(() => {
    if (prevResetKeyRef.current === resetKey) return;
    prevResetKeyRef.current = resetKey;
    cancelActiveGesture();
    cancelWheelBurst();
    stateRef.current = { ...IDENTITY };
    paintNow();
    commitUi();
  }, [resetKey, cancelActiveGesture, cancelWheelBurst, paintNow, commitUi]);

  // Sync from sibling panes in a 2-up diff, and inherit the group's current
  // transform immediately on join (including identity when re-enabling sync).
  useEffect(() => {
    if (!syncGroup || !enabled) return undefined;
    const initial = syncGroup.getState();
    stateRef.current = initial;
    paintNow();
    commitUi();
    const unsubscribe = syncGroup.subscribe((incoming, source, commit) => {
      if (source === sourceIdRef.current) return;
      stateRef.current = { ...incoming };
      schedulePaint();
      if (commit) {
        commitUi();
      }
    });
    return () => {
      cancelWheelBurst();
      unsubscribe();
    };
  }, [syncGroup, enabled, paintNow, schedulePaint, commitUi, cancelWheelBurst]);

  // Cancel active gesture & pending wheel settlement when disabled; repaint the
  // newly mounted stage when re-enabled (e.g. returning from Source mode).
  useEffect(() => {
    if (enabled) {
      paintNow();
      commitUi();
    } else {
      cancelActiveGesture();
      cancelWheelBurst();
    }
  }, [enabled, paintNow, commitUi, cancelActiveGesture, cancelWheelBurst]);

  // Clean up rAF, timers, and any in-flight pointer listeners on unmount.
  useEffect(() => {
    return () => {
      cancelActiveGesture();
      cancelWheelBurst();
      if (rafRef.current !== null && typeof cancelAnimationFrame === "function") {
        cancelAnimationFrame(rafRef.current);
      }
    };
  }, [cancelActiveGesture, cancelWheelBurst]);

  // Non-passive wheel listener so we can preventDefault when zooming.
  // Viewport rect is measured once at the start of a wheel burst and cleared
  // when the burst settles (zero per-event forced synchronous layout reads).
  useEffect(() => {
    const vp = viewportRef.current;
    if (!vp || !enabled) return undefined;

    const onWheel = (e: WheelEvent) => {
      const shouldZoom = wheelMode === "direct" || e.ctrlKey || e.metaKey;
      if (!shouldZoom) return;
      e.preventDefault();

      const prev = stateRef.current;
      const factor = Math.exp(-e.deltaY * 0.0025);
      const nextScale = clampScale(prev.scale * factor);
      if (Math.abs(nextScale - prev.scale) < 0.0005) return;

      if (!wheelBurstRectRef.current) {
        const rect = vp.getBoundingClientRect();
        wheelBurstRectRef.current = {
          left: rect.left,
          top: rect.top,
          width: rect.width,
          height: rect.height,
        };
      }
      const rect = wheelBurstRectRef.current;
      const cx = e.clientX - (rect.left + rect.width / 2);
      const cy = e.clientY - (rect.top + rect.height / 2);
      const ratio = nextScale / prev.scale;
      const nextTx = cx - (cx - prev.tx) * ratio;
      const nextTy = cy - (cy - prev.ty) * ratio;

      applyState(
        {
          scale: nextScale,
          tx: Math.abs(nextScale - 1) <= 0.005 && !panWhenUnzoomed ? 0 : nextTx,
          ty: Math.abs(nextScale - 1) <= 0.005 && !panWhenUnzoomed ? 0 : nextTy,
        },
        { broadcast: true, commit: false },
      );

      if (wheelCommitTimerRef.current !== null) {
        clearTimeout(wheelCommitTimerRef.current);
      }
      wheelCommitTimerRef.current = setTimeout(() => {
        wheelCommitTimerRef.current = null;
        wheelBurstRectRef.current = null;
        commitUi();
        if (syncGroup) {
          syncGroup.publish(stateRef.current, sourceIdRef.current, true);
        }
      }, 120);
    };

    vp.addEventListener("wheel", onWheel, { passive: false });
    return () => {
      vp.removeEventListener("wheel", onWheel);
      cancelWheelBurst();
    };
  }, [enabled, wheelMode, panWhenUnzoomed, applyState, commitUi, syncGroup, cancelWheelBurst]);

  const onPointerDown = useCallback(
    (e: ReactPointerEvent<HTMLDivElement>) => {
      if (!enabled || e.button !== 0) return;
      // Reject overlapping contacts while a drag is already active.
      if (activeGestureCleanupRef.current) return;
      const prev = stateRef.current;
      if (!panWhenUnzoomed && prev.scale <= 1.005) return;

      const vp = viewportRef.current;
      if (!vp) return;

      // Prevent native drag-to-select text inside the SVG while panning.
      e.preventDefault();

      const pointerId = e.pointerId;
      const startX = e.clientX;
      const startY = e.clientY;
      const originTx = prev.tx;
      const originTy = prev.ty;
      let moved = false;
      let captured = false;

      const onMove = (moveEvent: PointerEvent) => {
        if (moveEvent.pointerId !== pointerId) return;
        const dx = moveEvent.clientX - startX;
        const dy = moveEvent.clientY - startY;
        if (!moved) {
          if (Math.hypot(dx, dy) <= 3) return;
          moved = true;
          isPanningRef.current = true;
          vp.dataset.panState = "grabbing";
          if (typeof window !== "undefined") {
            window.getSelection()?.removeAllRanges();
          }
          // Delay pointer capture until movement exceeds drag threshold so
          // genuine clicks on zoomed SVG nodes still target the node itself.
          if (typeof vp.setPointerCapture === "function") {
            try {
              vp.setPointerCapture(pointerId);
              captured = true;
            } catch {
              // Synthetic events in tests may not have an active pointer.
            }
          }
        }
        applyState(
          {
            scale: stateRef.current.scale,
            tx: originTx + dx,
            ty: originTy + dy,
          },
          { broadcast: true, commit: false },
        );
      };

      const teardown = () => {
        window.removeEventListener("pointermove", onMove);
        window.removeEventListener("pointerup", onEnd);
        window.removeEventListener("pointercancel", onEnd);
        vp.removeEventListener("lostpointercapture", onLostCapture);
        if (captured && typeof vp.releasePointerCapture === "function") {
          try {
            vp.releasePointerCapture(pointerId);
          } catch {
            // ignore
          }
        }
        captured = false;
        isPanningRef.current = false;
        paintNow();
      };

      const finish = () => {
        if (activeGestureCleanupRef.current !== teardown) return;
        activeGestureCleanupRef.current = null;
        lastDragMovedRef.current = moved;
        teardown();
        if (moved) {
          commitUi();
          if (syncGroup) {
            syncGroup.publish(stateRef.current, sourceIdRef.current, true);
          }
        }
      };

      const onEnd = (endEvent: PointerEvent) => {
        if (endEvent.pointerId !== pointerId) return;
        finish();
      };

      const onLostCapture = () => {
        finish();
      };

      activeGestureCleanupRef.current = teardown;
      window.addEventListener("pointermove", onMove);
      window.addEventListener("pointerup", onEnd);
      window.addEventListener("pointercancel", onEnd);
      vp.addEventListener("lostpointercapture", onLostCapture);
    },
    [enabled, panWhenUnzoomed, applyState, paintNow, commitUi, syncGroup],
  );

  const setScale = useCallback(
    (nextScale: number) => {
      const clamped = clampScale(nextScale);
      const prev = stateRef.current;
      const ratio = clamped / prev.scale;
      const isIdentity = Math.abs(clamped - 1) <= 0.005;
      applyState(
        {
          scale: isIdentity ? 1 : clamped,
          tx: isIdentity && !panWhenUnzoomed ? 0 : prev.tx * ratio,
          ty: isIdentity && !panWhenUnzoomed ? 0 : prev.ty * ratio,
        },
        { broadcast: true, commit: true },
      );
    },
    [applyState, panWhenUnzoomed],
  );

  const zoomIn = useCallback(() => {
    setScale(stateRef.current.scale * PAN_ZOOM_STEP);
  }, [setScale]);

  const zoomOut = useCallback(() => {
    setScale(stateRef.current.scale / PAN_ZOOM_STEP);
  }, [setScale]);

  const reset = useCallback(() => {
    cancelActiveGesture();
    cancelWheelBurst();
    applyState({ ...IDENTITY }, { broadcast: true, commit: true });
  }, [cancelActiveGesture, cancelWheelBurst, applyState]);

  const onDoubleClick = useCallback(() => {
    if (!enabled) return;
    reset();
  }, [enabled, reset]);

  const consumeDrag = useCallback(() => {
    const moved = lastDragMovedRef.current;
    lastDragMovedRef.current = false;
    return moved;
  }, []);

  return {
    viewportRef,
    contentRef,
    zoomPercent,
    isTransformed,
    zoomIn,
    zoomOut,
    reset,
    setScale,
    onPointerDown,
    onDoubleClick,
    consumeDrag,
  };
};

/**
 * Formats a clean, distinct `.svg` download filename from a diagram title or path,
 * preserving comparison-side suffixes like `(Before)` / `(After)` instead of
 * truncating at the file extension dot.
 */
export const formatSvgDownloadFilename = (rawName = "diagram"): string => {
  const trimmed = rawName.trim();
  const baseSegment = trimmed.split("/").pop() ?? trimmed;
  // Strip recognized diagram extensions before sanitizing so
  // `architecture.mmd (Before)` -> `architecture-before.svg`.
  const withoutExt = baseSegment.replace(/\.(?:mmd|mermaid|svg)(?=\s|\(|$)/i, "");
  const safeBase =
    withoutExt
      .replace(/[^a-zA-Z0-9._-]+/g, "-")
      .replace(/^-+|-+$/g, "")
      .toLowerCase() || "diagram";
  return `${safeBase}.svg`;
};

/**
 * Serializes sanitized Mermaid SVG HTML into well-formed standalone `image/svg+xml`
 * so HTML void elements (e.g. `<br>` inside `<foreignObject>`) and SVG/XHTML
 * namespaces parse cleanly in external SVG viewers and design tools.
 */
export const serializeSvgForDownload = (svgHtml: string): string => {
  if (!svgHtml || typeof document === "undefined") return svgHtml;
  const host = document.createElement("div");
  host.innerHTML = svgHtml;
  const svgEl = host.querySelector("svg");
  if (!svgEl) return svgHtml;

  // Remove explicit `xmlns` attributes that match the element's own DOM
  // namespaceURI (including on the root `<svg>`) so `XMLSerializer` emits a
  // single canonical `xmlns` per namespace boundary without duplicate attrs.
  if (svgEl.getAttribute("xmlns") === svgEl.namespaceURI) {
    svgEl.removeAttribute("xmlns");
  }
  for (const el of svgEl.querySelectorAll("[xmlns]")) {
    if (el.getAttribute("xmlns") === el.namespaceURI) {
      el.removeAttribute("xmlns");
    }
  }
  if (svgEl.querySelector("[xlink\\:href]") && !svgEl.getAttribute("xmlns:xlink")) {
    svgEl.setAttribute("xmlns:xlink", "http://www.w3.org/1999/xlink");
  }

  if (typeof XMLSerializer === "function") {
    const serialized = new XMLSerializer().serializeToString(svgEl);
    return `<?xml version="1.0" encoding="UTF-8"?>\n${serialized}`;
  }
  return svgHtml;
};

/** Triggers a browser download of a sanitized Mermaid SVG string as valid XML. */
export const downloadSvgFile = (svgHtml: string, rawName = "diagram"): void => {
  if (!svgHtml || typeof document === "undefined" || typeof URL === "undefined") return;
  const xml = serializeSvgForDownload(svgHtml);
  const blob = new Blob([xml], { type: "image/svg+xml;charset=utf-8" });
  const url = URL.createObjectURL(blob);
  const link = document.createElement("a");
  link.href = url;
  link.download = formatSvgDownloadFilename(rawName);
  document.body.append(link);
  link.click();
  link.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
};

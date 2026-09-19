/**
 * Tracks whether a continuous user gesture (scrolling, dragging) is in flight.
 * Used to defer applying late diff results so React state is never committed mid-gesture.
 */

const activePointers = new Set<number>();
let isScrolling = false;
let scrollIdleTimer: ReturnType<typeof setTimeout> | null = null;
let programmaticScroll = false;
let forcedGestureActive: boolean | null = null;
const idleListeners = new Set<() => void>();

export const isGestureActive = (): boolean => {
  if (forcedGestureActive !== null) return forcedGestureActive;
  return activePointers.size > 0 || isScrolling;
};

export const setProgrammaticScroll = (value: boolean): void => {
  programmaticScroll = value;
};

export const setGestureActiveForTesting = (active: boolean | null): void => {
  forcedGestureActive = active;
  if (active === false) {
    checkIdle();
  }
};

export const resetGestureTrackingForTests = (): void => {
  activePointers.clear();
  isScrolling = false;
  if (scrollIdleTimer !== null) {
    clearTimeout(scrollIdleTimer);
    scrollIdleTimer = null;
  }
  programmaticScroll = false;
  forcedGestureActive = null;
  idleListeners.clear();
};

const checkIdle = (): void => {
  if (!isGestureActive()) {
    const cbs = Array.from(idleListeners);
    idleListeners.clear();
    for (const cb of cbs) {
      try {
        cb();
      } catch (err) {
        console.error("Error in gesture idle callback:", err);
      }
    }
  }
};

export const onGestureIdle = (cb: () => void): (() => void) => {
  idleListeners.add(cb);
  return () => {
    idleListeners.delete(cb);
  };
};

const onPointerDown = (e: PointerEvent): void => {
  activePointers.add(e.pointerId ?? 1);
};

const onPointerUp = (e: PointerEvent): void => {
  activePointers.delete(e.pointerId ?? 1);
  if (activePointers.size === 0) {
    checkIdle();
  }
};

const onPointerCancel = (e: PointerEvent): void => {
  activePointers.delete(e.pointerId ?? 1);
  if (activePointers.size === 0) {
    checkIdle();
  }
};

const triggerScroll = (): void => {
  if (programmaticScroll) return;
  isScrolling = true;
  if (scrollIdleTimer !== null) {
    clearTimeout(scrollIdleTimer);
  }
  scrollIdleTimer = setTimeout(() => {
    scrollIdleTimer = null;
    isScrolling = false;
    checkIdle();
  }, 120);
};

const onWheel = (): void => {
  triggerScroll();
};

const onTouchMove = (): void => {
  triggerScroll();
};

const onScroll = (): void => {
  triggerScroll();
};

const onScrollEnd = (): void => {
  if (programmaticScroll) return;
  if (scrollIdleTimer !== null) {
    clearTimeout(scrollIdleTimer);
    scrollIdleTimer = null;
  }
  isScrolling = false;
  checkIdle();
};

if (typeof window !== "undefined") {
  window.addEventListener("pointerdown", onPointerDown, { capture: true, passive: true });
  window.addEventListener("pointerup", onPointerUp, { capture: true, passive: true });
  window.addEventListener("pointercancel", onPointerCancel, { capture: true, passive: true });
  window.addEventListener("wheel", onWheel, { capture: true, passive: true });
  window.addEventListener("touchmove", onTouchMove, { capture: true, passive: true });
  window.addEventListener("scroll", onScroll, { capture: true, passive: true });
  window.addEventListener("scrollend", onScrollEnd, { capture: true, passive: true });
}
if (typeof document !== "undefined") {
  document.addEventListener("pointerdown", onPointerDown, { capture: true, passive: true });
  document.addEventListener("pointerup", onPointerUp, { capture: true, passive: true });
  document.addEventListener("pointercancel", onPointerCancel, { capture: true, passive: true });
}

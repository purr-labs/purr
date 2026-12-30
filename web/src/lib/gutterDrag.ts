import type { MouseEventHandler, PointerEventHandler } from "react";
import type { Side } from "@purr/api-types";
import { setRangeReviewed } from "../actions.ts";
import { isOnStop, shownStop, stopOfPanel } from "../shownStop.ts";
import { beginLineSelection, clearLineSelection, dragLineSelection, useUi } from "../store.ts";
import { inSelection, selectionBounds } from "./lineSelection.ts";
import { reviewModel } from "./reviewModels.ts";
import { revsAt } from "./rowRevs.ts";
import { isSameStop, type ShownStop } from "./walkPart.ts";

export type GutterDragSource = "comment" | "mark";

export type GutterDragCommitHandler = (result: {
  path: string;
  side: Side;
  start: number;
  end: number;
  intent: boolean;
  panelId?: string;
}) => void | Promise<void>;

export type ComposerOpener = (side: Side, line: number, path?: string, panelId?: string) => void;

let isGutterDraggingState = false;
let gutterDragMovedState = false;
let gutterDragSource: GutterDragSource = "comment";
let markDragIntent = true;
let gutterPointerId: number | null = null;
let gutterCaptureElement: HTMLElement | null = null;
let gutterHasCaptured = false;
let gutterDragHead: number | null = null;
let gutterDragPath: string | null = null;
let gutterDragSide: Side | null = null;
let gutterDragPinned: { left: string; right: string } | undefined;
let gutterDragPanelId: string | undefined = undefined;
/** The stop of a walkthrough the rows were of when the drag started; null for a whole file. */
let gutterDragStop: ShownStop | null = null;
let gutterDragIsolateSide = false;
let customCommitHandler: GutterDragCommitHandler | null = null;
let activeCanDragLine: ((line: number) => boolean) | null = null;
let globalComposerOpener: ComposerOpener | null = null;
let suppressNextClick = false;

export const asHtmlElement = (target: unknown): HTMLElement | null =>
  target instanceof HTMLElement ? target : null;

export const isGutterDragging = (): boolean => isGutterDraggingState;

/**
 * Whether the gesture under way began in another file than `path`. That file's rows count its own
 * lines, so moving over them leaves the selection as it is.
 */
export const isGutterDragElsewhere = (path: string): boolean =>
  isGutterDraggingState && gutterDragPath !== null && gutterDragPath !== path;

export const consumeGutterClickSuppression = (): boolean => {
  const suppressed = suppressNextClick;
  suppressNextClick = false;
  return suppressed;
};

export const clearGutterClickSuppression = (): void => {
  suppressNextClick = false;
};

export const setGutterDragComposerOpener = (opener: ComposerOpener | null): void => {
  globalComposerOpener = opener;
};

export const endGutterDrag = (): boolean => {
  if (!isGutterDraggingState) return false;
  const hadMoved = gutterDragMovedState;
  if (hadMoved) {
    suppressNextClick = true;
  }
  if (gutterHasCaptured && gutterCaptureElement && gutterPointerId !== null) {
    try {
      gutterCaptureElement.releasePointerCapture(gutterPointerId);
    } catch {
      // Safe fallback in test or constrained environments
    }
  }
  isGutterDraggingState = false;
  gutterDragMovedState = false;
  gutterDragSource = "comment";
  gutterPointerId = null;
  gutterCaptureElement = null;
  gutterHasCaptured = false;
  gutterDragHead = null;
  gutterDragPath = null;
  gutterDragSide = null;
  gutterDragPanelId = undefined;
  gutterDragStop = null;
  gutterDragPinned = undefined;
  gutterDragIsolateSide = false;
  customCommitHandler = null;
  activeCanDragLine = null;
  if (typeof window !== "undefined") {
    window.removeEventListener("pointermove", onWindowPointerMove);
    window.removeEventListener("pointerup", onWindowPointerUp);
    window.removeEventListener("pointercancel", onWindowPointerCancel);
    window.removeEventListener("mouseup", onWindowMouseUp);
  }
  if (typeof document !== "undefined") {
    delete document.documentElement.dataset.gutterDragging;
  }
  return hadMoved;
};

/** Whether the panel shows `at` still: the same lines of it, for the same whitespace setting. */
const isStillStop = (at: ShownStop | null, panelId: string | undefined): boolean => {
  if (at === null) return !isOnStop(panelId);
  const now = shownStop(panelId);
  return now !== null && isSameStop(at, now);
};

export const handleGutterDragEnd = (): void => {
  if (!isGutterDraggingState) return;
  const source = gutterDragSource;
  const intent = markDragIntent;
  const onCommit = customCommitHandler;
  const panelId = gutterDragPanelId;
  const pinned = gutterDragPinned;
  // A comment is on its lines, whosever they are: for it the page has to be the same, no more.
  const isSameDocument =
    source === "mark"
      ? isStillStop(gutterDragStop, panelId)
      : gutterDragStop?.stop.id === stopOfPanel(panelId)?.id;
  const hadMoved = endGutterDrag();
  if (!isSameDocument) {
    // The lines were dragged over in rows of which others would be marked now.
    clearLineSelection();
    return;
  }
  if (hadMoved) {
    const { lineSelection } = useUi.getState();
    if (lineSelection) {
      if (onCommit) {
        const bounds = selectionBounds(lineSelection);
        void onCommit({
          path: lineSelection.path,
          side: lineSelection.side,
          start: bounds.start,
          end: bounds.end,
          intent,
          panelId,
        });
        clearLineSelection();
      } else if (source === "mark") {
        void setRangeReviewed(
          lineSelection.path,
          lineSelection.side,
          selectionBounds(lineSelection),
          intent,
          panelId,
          pinned,
        );
        clearLineSelection();
      } else if (lineSelection.anchor !== lineSelection.head) {
        if (globalComposerOpener) {
          globalComposerOpener(lineSelection.side, lineSelection.head, lineSelection.path, panelId);
        } else {
          throw new Error(
            "Gutter drag finished with comment intent but no composer opener was registered.",
          );
        }
      }
    }
  }
};

export const onWindowPointerUp = (event: PointerEvent): void => {
  if (event.button !== 0) return;
  if (gutterPointerId !== null && event.pointerId !== gutterPointerId) return;
  handleGutterDragEnd();
};

export const onWindowMouseUp = (event: MouseEvent): void => {
  if (event.button !== 0) return;
  handleGutterDragEnd();
};

export const onWindowPointerCancel = (): void => {
  endGutterDrag();
  clearLineSelection();
};

export const cleanupGutterDrag = (): void => {
  endGutterDrag();
  clearLineSelection();
};

/**
 * Whether `target` is the active gesture's capture element, one of its descendants
 * (such as an action button), or its enclosing row (`tr`).
 *
 * Used by gutter hover handlers to ignore synthetic `mouseenter`/`pointerenter` events
 * dispatched by browsers to the capturing element upon `setPointerCapture`.
 */
export const isGutterCaptureElement = (target: EventTarget | null): boolean => {
  if (!isGutterDraggingState || !gutterCaptureElement || !(target instanceof Element)) {
    return false;
  }
  return (
    target === gutterCaptureElement ||
    gutterCaptureElement.contains(target) ||
    (target.tagName === "TR" && target.contains(gutterCaptureElement))
  );
};

export const markGutterDragMoved = (): void => {
  if (isGutterDraggingState && !gutterDragMovedState) {
    gutterDragMovedState = true;
    if (typeof document !== "undefined") {
      document.documentElement.dataset.gutterDragging = "true";
    }
  }
};

export interface StartGutterDragOptions {
  path?: string;
  side?: Side;
  panelId?: string;
  onCommit?: GutterDragCommitHandler;
  canDragLine?: (line: number) => boolean;
  isolateSide?: boolean;
  /** The rows' revisions when the drag starts; a mark drag writes only if they still hold. */
  pinned?: { left: string; right: string };
}

export function startGutterDrag(
  source?: GutterDragSource,
  intent?: boolean,
  pointerId?: number | null,
  element?: HTMLElement | null,
  options?: StartGutterDragOptions,
): void {
  isGutterDraggingState = true;
  gutterDragMovedState = false;
  gutterDragSource = source ?? "comment";
  markDragIntent = intent ?? true;
  if (pointerId !== null || gutterPointerId === null) {
    gutterPointerId = pointerId ?? null;
  }
  // Always capture on the persistent td[data-line-key] host, never on .line-actions
  // which becomes display: none and cancels pointer capture!
  gutterCaptureElement = element?.closest<HTMLElement>("td[data-line-key]") ?? element ?? null;
  gutterHasCaptured = false;
  gutterDragHead = null;
  gutterDragPath = options?.path ?? null;
  gutterDragSide = options?.side ?? null;
  gutterDragPanelId = options?.panelId;
  gutterDragStop =
    reviewModel(options?.panelId ?? useUi.getState().panels.active, options?.path ?? "")?.stop ??
    shownStop(options?.panelId);
  gutterDragPinned = options?.pinned;
  gutterDragIsolateSide = options?.isolateSide ?? false;
  customCommitHandler = options?.onCommit ?? null;
  activeCanDragLine = options?.canDragLine ?? null;

  if (typeof window !== "undefined") {
    window.removeEventListener("pointermove", onWindowPointerMove);
    window.removeEventListener("pointerup", onWindowPointerUp);
    window.removeEventListener("pointercancel", onWindowPointerCancel);
    window.removeEventListener("mouseup", onWindowMouseUp);
    window.addEventListener("pointermove", onWindowPointerMove);
    window.addEventListener("pointerup", onWindowPointerUp);
    window.addEventListener("pointercancel", onWindowPointerCancel);
    window.addEventListener("mouseup", onWindowMouseUp);
  }
}

export const onWindowPointerMove = (event: PointerEvent): void => {
  if (!isGutterDraggingState) return;
  if (gutterPointerId !== null && event.pointerId !== gutterPointerId) return;

  if (!gutterHasCaptured && gutterCaptureElement && gutterPointerId !== null) {
    try {
      gutterCaptureElement.setPointerCapture(gutterPointerId);
      gutterHasCaptured = true;
    } catch {
      // Safe fallback
    }
  }

  markGutterDragMoved();

  if (typeof document !== "undefined" && typeof document.elementFromPoint === "function") {
    const target = document.elementFromPoint(event.clientX, event.clientY);
    const cell = target?.closest<HTMLElement>("td[data-line-key]");
    // Off a gutter cell, the row stands for the dragged side's line only: a
    // split row with nothing on that side (the grey filler) keeps the head
    // where it is rather than restarting the selection on the other side.
    const dragSide = gutterDragSide ?? useUi.getState().lineSelection?.side ?? null;
    const row = target?.closest<HTMLElement>("tr[data-right-key], tr[data-left-key]");
    const lineKey =
      cell?.dataset.lineKey ??
      (dragSide === "LEFT"
        ? row?.dataset.leftKey
        : dragSide === "RIGHT"
          ? row?.dataset.rightKey
          : (row?.dataset.rightKey ?? row?.dataset.leftKey));

    if (lineKey) {
      const colon = lineKey.indexOf(":");
      if (colon !== -1) {
        const side: Side = lineKey.startsWith("LEFT:") ? "LEFT" : "RIGHT";
        if (gutterDragIsolateSide && gutterDragSide && side !== gutterDragSide) {
          return;
        }
        const lineNum = parseInt(lineKey.slice(colon + 1), 10);
        if (!Number.isNaN(lineNum) && lineNum !== gutterDragHead) {
          if (activeCanDragLine && !activeCanDragLine(lineNum)) {
            return;
          }
          const over = target?.closest<HTMLElement>("table[data-path]")?.dataset.path;
          if (over !== undefined && isGutterDragElsewhere(over)) return;
          const path = gutterDragPath ?? useUi.getState().path;
          if (path) {
            gutterDragHead = lineNum;
            dragLineSelection(path, side, lineNum, revsAt(target));
          }
        }
      }
    }
  }
};

export interface GutterGesturePropsOptions {
  keepCoveringSelection?: boolean;
  panelId?: string;
  source?: GutterDragSource;
  intent?: boolean;
  onCommit?: GutterDragCommitHandler;
  canDragLine?: (line: number) => boolean;
  isolateSide?: boolean;
}

export const gutterGestureProps = (
  path: string,
  side: Side,
  line: number,
  {
    keepCoveringSelection = false,
    panelId,
    source = "comment",
    intent = true,
    onCommit,
    canDragLine,
    isolateSide,
  }: GutterGesturePropsOptions = {},
): {
  onPointerDown: PointerEventHandler;
  onMouseDown: MouseEventHandler;
  onMouseEnter: MouseEventHandler;
} => ({
  onPointerDown: (event) => {
    if (event.button !== 0) return;
    if (canDragLine && !canDragLine(line)) return;
    clearGutterClickSuppression();
    event.preventDefault();
    const ui = useUi.getState();
    const isPanelSwitch = Boolean(
      panelId && ui.activeCommit === null && ui.panels.active !== panelId,
    );
    if (
      !isPanelSwitch &&
      keepCoveringSelection &&
      !event.shiftKey &&
      inSelection(useUi.getState().lineSelection, path, side, line)
    ) {
      return;
    }
    startGutterDrag(source, intent, event.pointerId, asHtmlElement(event.currentTarget), {
      path,
      side,
      panelId,
      onCommit,
      canDragLine,
      isolateSide,
    });
    beginLineSelection(path, side, line, event.shiftKey, panelId, revsAt(event.currentTarget));
  },
  onMouseDown: (event) => {
    if (event.button !== 0) return;
    if (canDragLine && !canDragLine(line)) return;
    clearGutterClickSuppression();
    event.preventDefault();
    const ui = useUi.getState();
    const isPanelSwitch = Boolean(
      panelId && ui.activeCommit === null && ui.panels.active !== panelId,
    );
    if (
      !isPanelSwitch &&
      keepCoveringSelection &&
      !event.shiftKey &&
      inSelection(useUi.getState().lineSelection, path, side, line)
    ) {
      return;
    }
    startGutterDrag(source, intent, null, asHtmlElement(event.currentTarget), {
      path,
      side,
      panelId,
      onCommit,
      canDragLine,
      isolateSide,
    });
    beginLineSelection(path, side, line, event.shiftKey, panelId, revsAt(event.currentTarget));
  },
  onMouseEnter: (event) => {
    if (event.buttons === 1) {
      if (isGutterCaptureElement(event.currentTarget) || isGutterCaptureElement(event.target)) {
        return;
      }
      if (isGutterDragElsewhere(path)) return;
      const isSideKept = isGutterDraggingState && gutterDragIsolateSide && gutterDragSide !== null;
      if (isSideKept && side !== gutterDragSide) return;
      if (canDragLine && !canDragLine(line)) return;
      if (!isGutterDraggingState)
        startGutterDrag(source, intent, null, asHtmlElement(event.currentTarget), {
          path,
          side,
          panelId,
          onCommit,
          canDragLine,
          isolateSide,
        });
      markGutterDragMoved();
      dragLineSelection(path, side, line, revsAt(event.currentTarget));
    }
  },
});

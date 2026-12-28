import type { MouseEventHandler, PointerEventHandler } from "react";
import type { Side } from "@purr/api-types";
import { setRangeReviewed } from "../actions.ts";
import { beginLineSelection, clearLineSelection, dragLineSelection, useUi } from "../store.ts";
import { inSelection, selectionBounds } from "./lineSelection.ts";
import { parseRemovalKey } from "./removals.ts";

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

/**
 * A drag over the lines of one removal (`lib/removals.ts`). Its range is painted on the rows and
 * reaches the store only through what `onCommit` does: a removal can have thousands of lines.
 */
export interface RemovalDrag {
  /** The removal's id. */
  id: string;
  /** How many lines it has. */
  count: number;
  /** The line pressed, 1-based. */
  line: number;
  /** `head` is the line it ended on, which may be above the one pressed. */
  onCommit: (line: number, head: number) => void;
}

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
let gutterDragIsolateSide = false;
let removalDrag: RemovalDrag | null = null;
let customCommitHandler: GutterDragCommitHandler | null = null;
let activeCanDragLine: ((line: number) => boolean) | null = null;
let globalComposerOpener: ComposerOpener | null = null;
let suppressNextClick = false;

export const asHtmlElement = (target: unknown): HTMLElement | null =>
  target instanceof HTMLElement ? target : null;

export const isGutterDragging = (): boolean => isGutterDraggingState;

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
  if (removalDrag) paintRemovalDrag(removalDrag, null);
  removalDrag = null;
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

export const handleGutterDragEnd = (): void => {
  if (!isGutterDraggingState) return;
  const source = gutterDragSource;
  const intent = markDragIntent;
  const onCommit = customCommitHandler;
  const panelId = gutterDragPanelId;
  const pinned = gutterDragPinned;
  const removal = removalDrag;
  const head = gutterDragHead;
  const hadMoved = endGutterDrag();
  if (removal) {
    if (head !== null && head !== removal.line) removal.onCommit(removal.line, head);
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
  gutterDragPinned = options?.pinned;
  gutterDragIsolateSide = options?.isolateSide ?? false;
  removalDrag = null;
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

/** Starts a drag at a pressed cell of a removed line. */
export const startRemovalDrag = (
  pointerId: number,
  cell: HTMLElement | null,
  drag: RemovalDrag,
): void => {
  startGutterDrag("mark", true, pointerId, cell);
  removalDrag = drag;
};

/** Marks the rows of lines `from` to `to`, and of no others. */
const paintRemovalDrag = (
  { id }: RemovalDrag,
  range: { from: number; to: number } | null,
): void => {
  const rows = gutterCaptureElement
    ?.closest("table")
    ?.querySelectorAll<HTMLElement>("tr[data-removed-line]");
  for (const row of rows ?? []) {
    const key = parseRemovalKey(row.dataset.removalKey ?? "");
    const isIn =
      range !== null &&
      key?.kind === "line" &&
      key.id === id &&
      key.line >= range.from &&
      key.line <= range.to;
    row.toggleAttribute("data-dragged", isIn);
  }
};

/** The line of `drag`'s removal that `target` stands for: past either end, the one at that end. */
const removedLineUnder = (target: Element | null, { id, count }: RemovalDrag): number | null => {
  const row = target?.closest<HTMLElement>(
    "tr[data-removal-key], tr[data-right-key], tr[data-left-key], tr[data-hunk-head]",
  );
  const pressed = gutterCaptureElement;
  if (!row || !pressed?.closest("table")?.contains(row)) return null;
  const key = parseRemovalKey(row.dataset.removalKey ?? "");
  if (key?.kind === "line" && key.id === id) return key.line;
  const isBelow = pressed.compareDocumentPosition(row) & Node.DOCUMENT_POSITION_FOLLOWING;
  return isBelow ? count : 1;
};

const captureGutterPointer = (): void => {
  if (gutterHasCaptured || !gutterCaptureElement || gutterPointerId === null) return;
  try {
    gutterCaptureElement.setPointerCapture(gutterPointerId);
    gutterHasCaptured = true;
  } catch {
    // Safe fallback
  }
};

export const onWindowPointerMove = (event: PointerEvent): void => {
  if (!isGutterDraggingState) return;
  if (gutterPointerId !== null && event.pointerId !== gutterPointerId) return;

  if (removalDrag) {
    const { line } = removalDrag;
    const head = removedLineUnder(
      document.elementFromPoint(event.clientX, event.clientY),
      removalDrag,
    );
    // A press that never leaves its line is a click.
    if (head === null || head === (gutterDragHead ?? line)) return;
    // Not before: the click of a press that only slipped is the pressed button's.
    captureGutterPointer();
    markGutterDragMoved();
    gutterDragHead = head;
    paintRemovalDrag(removalDrag, { from: Math.min(head, line), to: Math.max(head, line) });
    return;
  }

  captureGutterPointer();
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
          const path = gutterDragPath ?? useUi.getState().path;
          if (path) {
            gutterDragHead = lineNum;
            dragLineSelection(path, side, lineNum);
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
    beginLineSelection(path, side, line, event.shiftKey, panelId);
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
    beginLineSelection(path, side, line, event.shiftKey, panelId);
  },
  onMouseEnter: (event) => {
    if (event.buttons === 1) {
      if (isGutterCaptureElement(event.currentTarget) || isGutterCaptureElement(event.target)) {
        return;
      }
      if (isGutterDraggingState && gutterDragIsolateSide) {
        if (gutterDragSide && side !== gutterDragSide) return;
        if (gutterDragPath && path !== gutterDragPath) return;
      }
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
      dragLineSelection(path, side, line);
    }
  },
});

import { useEffect, type RefObject } from "react";
import { LANDING_DEADLINE_MS } from "../navTransaction.ts";
import { findController, useFindSelector } from "./findController.ts";
import { whenPresent } from "./whenPresent.ts";
// Find's geometry outside React (spec §10.6): the padding tail that keeps a
// reader's place when the bar closes — installed on close, cleared with the
// document, never trimmed under the reader — and the notices that make the
// bar remeasure its insets.

export interface FindPane {
  /** The pane's scroller (`[data-diff-root]`), which carries `--find-tail`. */
  pane: HTMLElement;
  /** The document root (`[data-diff-document]`), whose padding is the tail's. */
  doc: HTMLElement;
}

const panes = new Map<string, () => FindPane | null>();

const px = (value: string): number => {
  const n = parseFloat(value);
  return Number.isFinite(n) ? n : 0;
};
const setTail = (pane: HTMLElement, value: number): void => {
  if (value <= 0) pane.style.removeProperty("--find-tail");
  else pane.style.setProperty("--find-tail", `${value}px`);
};

/** Registers `panelId`'s pane; the returned call withdraws it. */
export const registerFindPane = (panelId: string, read: () => FindPane | null): (() => void) => {
  panes.set(panelId, read);
  return () => {
    if (panes.get(panelId) === read) panes.delete(panelId);
  };
};

/**
 * Before the open rule goes: copy the padding in effect into the tail, so the
 * scroll range is unchanged. Nothing is read from `scrollTop`, which a
 * correction still on its way may not have reached (spec §10.6).
 */
export const closeFindTail = (panelId: string): void => {
  const geo = panes.get(panelId)?.();
  if (!geo) return;
  setTail(geo.pane, px(getComputedStyle(geo.doc).paddingBottom));
};

/** Document replacement and dispose: no tail. */
export const clearFindTail = (panelId: string): void => {
  const geo = panes.get(panelId)?.();
  if (geo) setTail(geo.pane, 0);
};

const stripListeners = new Set<() => void>();
/** A split strip mounted or unmounted (its ref callback). */
export const noteSplitStrip = (): void => stripListeners.forEach((listener) => listener());
export const onSplitStrip = (listener: () => void): (() => void) => {
  stripListeners.add(listener);
  return () => stripListeners.delete(listener);
};

/**
 * O(log N) binary search over the scroller's code table rows to find the first
 * code cell at or below the scroller's top edge (AGENTS.md §2.3). Called ONLY
 * when seating a find query (`anchorRow`), never during scroll.
 */
export const firstVisibleCellKey = (
  scroller: HTMLElement | null,
): { section: string; key: string } | null => {
  if (!scroller || scroller.scrollTop <= 0) return null;
  const table = scroller.querySelector<HTMLTableElement>("table[data-path]");
  const tbody = table?.tBodies[0];
  const rows = tbody?.rows;
  if (!table || !rows || rows.length === 0) return null;
  const section = table.dataset.path ?? "";
  if (!section) return null;
  const top = scroller.getBoundingClientRect().top;

  let lo = 0;
  let hi = rows.length - 1;
  let firstIdx = rows.length;
  while (lo <= hi) {
    const mid = (lo + hi) >>> 1;
    const rect = rows[mid]!.getBoundingClientRect();
    if (rect.bottom > top) {
      firstIdx = mid;
      hi = mid - 1;
    } else {
      lo = mid + 1;
    }
  }
  if (firstIdx >= rows.length) return null;
  for (let i = firstIdx; i < rows.length; i++) {
    const cell = rows[i]!.querySelector<HTMLElement>(
      'td[data-code-cell][data-side="RIGHT"][data-line], td[data-code-cell][data-line]',
    );
    const line = cell?.getAttribute("data-line");
    if (cell && line) {
      const side = cell.getAttribute("data-side") === "LEFT" ? "LEFT" : "RIGHT";
      return { section, key: `${side}:${line}` };
    }
  }
  return null;
};

/** Only called for an explicit find landing, never during scrolling. */
export const revealMatchInScroller = (scroller: HTMLElement, row: Element): void => {
  const bounds = scroller.getBoundingClientRect();
  const rect = row.getBoundingClientRect();
  const mark = row.querySelector('[data-find="current"]');
  const marked = mark?.getBoundingClientRect();
  const top =
    scroller.scrollTop + rect.top - bounds.top - (scroller.clientHeight - rect.height) / 2;

  const markCell = mark?.closest<HTMLElement>("td[data-code-cell]");
  const markSide = markCell?.getAttribute("data-side") === "LEFT" ? "left" : "right";
  const splitBar =
    marked && markCell
      ? scroller.querySelector<HTMLElement>(`[data-split-scrollbar="${markSide}"]`)
      : null;
  let left = scroller.scrollLeft;
  if (splitBar && marked && markCell) {
    const cellRect = markCell.getBoundingClientRect();
    const nextSplitLeft =
      splitBar.scrollLeft +
      Math.min(0, marked.left - cellRect.left) +
      Math.max(0, marked.right - cellRect.right);
    if (nextSplitLeft !== splitBar.scrollLeft) {
      splitBar.scrollLeft = Math.max(0, nextSplitLeft);
    }
  } else if (marked) {
    left =
      scroller.scrollLeft +
      Math.min(0, marked.left - bounds.left) +
      Math.max(0, marked.right - bounds.left - scroller.clientWidth);
  }
  scroller.scrollTo({ top, left });
};

export const useSurfaceFindReveal = (
  panelId: string,
  scroller: RefObject<HTMLElement | null>,
  docId: string | null,
  ready = true,
): void => {
  const request = useFindSelector(panelId, (s) => s.reveal);
  useEffect(
    () =>
      registerFindPane(panelId, () => {
        const pane = scroller.current;
        const doc = pane?.querySelector<HTMLElement>("[data-find-document]");
        return pane && doc ? { pane, doc } : null;
      }),
    [panelId, scroller],
  );
  useEffect(() => {
    const pane = scroller.current;
    if (!pane || !ready) return undefined;
    const controller = findController(panelId);
    const cancel = (): void => controller.gesture();
    pane.addEventListener("wheel", cancel, { passive: true });
    pane.addEventListener("touchstart", cancel, { passive: true });
    pane.addEventListener("pointerdown", cancel, { passive: true });
    return () => {
      pane.removeEventListener("wheel", cancel);
      pane.removeEventListener("touchstart", cancel);
      pane.removeEventListener("pointerdown", cancel);
    };
  }, [panelId, scroller, ready]);
  useEffect(() => {
    if (docId !== null) findController(panelId).placeRestored(docId);
  }, [panelId, docId]);
  useEffect(() => {
    if (!request || request.state !== "pending" || request.docId !== docId) return undefined;
    const controller = findController(panelId);
    const { id, target } = request;
    return whenPresent(
      () => {
        const cell = scroller.current?.querySelector(
          `[data-code-cell][data-side="${target.side}"][data-line="${target.line}"]`,
        );
        return cell?.closest("tr") ?? null;
      },
      LANDING_DEADLINE_MS,
      (row) => {
        if (!controller.isPending(id, request.docId)) return;
        if (!row || !scroller.current) {
          controller.revokeReveal(id);
          return;
        }
        revealMatchInScroller(scroller.current, row);
        controller.ackReveal(id);
      },
    );
  }, [panelId, scroller, docId, request]);
};

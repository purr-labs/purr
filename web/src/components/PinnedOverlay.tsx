import {
  createContext,
  memo,
  useEffect,
  useImperativeHandle,
  useRef,
  type ReactNode,
  type Ref,
  type RefObject,
} from "react";

import type { Side } from "@purr/api-types";

import { leastUncovered, NO_PINS, pinnedRows, type HunkPins } from "../lib/hunkPins.ts";
import { createPinGeometry, type StuckHunk } from "../lib/pinGeometry.ts";
import type { PinnedHunk } from "../lib/pinRoom.ts";
import { emptyPinRow, fillPinRow, type PinRowContent } from "../lib/pinRow.ts";
import { ROW_HEIGHT } from "../lib/sectionVirtualizer.ts";

export interface PinnedPane {
  /** After a jump into a file without room: hide its pins until the reader scrolls. */
  holdUntilScroll(): void;
  /**
   * Px from the pane's top that stay clear above `row` if its top is put at `wanted`: the nearest
   * place from there down where no header and no pinned row covers it. Reads layout.
   */
  clearTop(row: Element, wanted: number): number;
}

export const PinnedPaneContext = createContext<PinnedPane | null>(null);

/** What the pane tells its pinned rows, besides scrolling, which they listen for. */
export interface PinnedRows extends PinnedPane {
  /** Rows, heights or blocks changed, or are about to: look again in the next frame. */
  layoutChanged(): void;
  /** The same right after layout, when reading it is free and what is drawn is in this frame. */
  laidOut(): void;
  /** The reader is at the wheel: the next scroll is theirs. */
  gesture(): void;
}

const SIDES = ["LEFT", "RIGHT"] as const;
/** What the pane's sideways scrollbars set on a file, for its rows to follow. */
const SIDEWAYS = ["--split-scroll-left", "--split-scroll-right"] as const;

/** Whether its hunk's room is missing: its rows may only cover code that was scrolled away. */
const isLate = (pins: HunkPins, { room }: PinnedHunk): boolean => !room && pins.hiddenCount > 0;

/** Draws into `root`, a `PinnedOverlay`'s element in `pane`. Everything is read before it writes. */
const createPinnedRows = (
  pane: HTMLElement,
  root: HTMLElement,
  capacity: number,
  hasPins: () => boolean,
  pinsOf: (path: string, hunk: number) => PinnedHunk | null,
): PinnedRows & { dispose: () => void } => {
  const geometry = createPinGeometry(pane);
  // In the page only while something is pinned.
  const table = document.createElement("table");
  const colgroup = table.appendChild(document.createElement("colgroup"));
  const body = table.createTBody();
  const slots = Array.from({ length: capacity }, () => ({
    tr: body.insertRow(),
    shown: { LEFT: null, RIGHT: null } as Record<Side, PinRowContent | null>,
    push: "",
  }));
  let hold: "reader" | "scroll" | null = null;
  let frame: number | null = null;

  /** The file's table whose columns and sideways scrolling these rows have. */
  let source: HTMLTableElement | null = null;
  let columnsCopied = "";
  /** Answers whether the columns changed. */
  const copySource = (): boolean => {
    if (!source) return false;
    if (table.className !== source.className) table.className = source.className;
    const { style } = source.parentElement!;
    for (const name of SIDEWAYS) {
      const value = style.getPropertyValue(name);
      if (root.style.getPropertyValue(name) !== value) root.style.setProperty(name, value);
    }
    const columns = source.querySelector("colgroup")?.innerHTML ?? "";
    if (columns === columnsCopied) return false;
    columnsCopied = columns;
    colgroup.innerHTML = columns;
    return true;
  };
  // A divider drag and the sideways scrollbars write to the page without React or a scroll event.
  const sourceObserver = new MutationObserver(() => {
    if (copySource()) layoutChanged();
  });
  const followSource = (next: HTMLTableElement | null): void => {
    if (source === next) return;
    source = next;
    sourceObserver.disconnect();
    if (!next) return;
    copySource();
    const attributes = { attributes: true, attributeFilter: ["class", "style"] };
    sourceObserver.observe(next, attributes);
    sourceObserver.observe(next.parentElement!, attributes);
    const columns = next.querySelector("colgroup");
    if (columns) sourceObserver.observe(columns, { ...attributes, childList: true, subtree: true });
  };

  /** The hunk whose static rows aren't drawn, as these are in their place. */
  let covered: HTMLElement | null = null;
  const coverRoom = (head: HTMLElement | null): void => {
    if (covered === head) return;
    covered?.removeAttribute("data-pins-over-room");
    head?.setAttribute("data-pins-over-room", "");
    covered = head;
  };

  const draw = (pins: PinnedHunk, offset: number, tops: Parameters<typeof pinnedRows>[1]): void => {
    const choiceOf = (side: HunkPins | null) =>
      side ? pinnedRows(side, tops, offset, capacity, isLate(side, pins)) : NO_PINS;
    const choices = { LEFT: choiceOf(pins.left), RIGHT: choiceOf(pins.right) };
    if (choices.LEFT.rows.length + choices.RIGHT.rows.length === 0) {
      table.remove();
      return;
    }
    for (const [slot, row] of slots.entries()) {
      const { tr, shown } = row;
      const pushes = { LEFT: 0, RIGHT: 0 };
      for (const side of SIDES) {
        const { rows, push } = choices[side];
        const pinned = rows[slot];
        const content = pinned ? pins.content(pinned) : null;
        // A side without a line is pushed all the way out: what both share goes with the other.
        pushes[side] = !content ? ROW_HEIGHT : slot === rows.length - 1 ? push : 0;
        if (content === shown[side]) continue;
        if (content) {
          fillPinRow(tr, content, pins.columns);
          // They lead nowhere yet, so they aren't offered as buttons, and never have focus.
          for (const button of tr.querySelectorAll("button:enabled"))
            button.setAttribute("disabled", "");
        } else emptyPinRow(tr, side);
        shown[side] = content;
      }
      const isEmpty = !shown.LEFT && !shown.RIGHT;
      if (tr.hidden !== isEmpty) tr.hidden = isEmpty;
      const isPushed = SIDES.some((side) => shown[side] && pushes[side] > 0);
      const push = isPushed ? `${pushes.LEFT}px ${pushes.RIGHT}px` : "";
      if (push === row.push) continue;
      row.push = push;
      tr.toggleAttribute("data-pin-pushed", isPushed);
      tr.style.setProperty("--pin-push-left", `${pushes.LEFT}px`);
      tr.style.setProperty("--pin-push-right", `${pushes.RIGHT}px`);
    }
    if (!table.isConnected) root.append(table);
  };

  /** Null while the page is a step behind the file's hunks, or ahead: no block beats a wrong one. */
  const pinsIn = ({ path, hunk, hunkCount, rowCount }: StuckHunk): PinnedHunk | null => {
    const pins = pinsOf(path, hunk);
    const isSame =
      pins?.hunkCount === hunkCount &&
      [pins.left, pins.right].every((side) => !side || side.rowCount === rowCount);
    return isSame ? pins : null;
  };

  const update = (): void => {
    const stuck = hold || !hasPins() ? null : geometry.at(pane.scrollTop);
    const pins = stuck && pinsIn(stuck);
    if (!stuck || !pins) {
      coverRoom(null);
      table.remove();
      return;
    }
    const { head, path, top, tableWidth, offset, tops } = stuck;
    followSource(head.closest("table"));
    coverRoom(head);
    if (table.dataset.pinPath !== path) table.dataset.pinPath = path;
    const topPx = `${top}px`;
    if (root.style.top !== topPx) root.style.top = topPx;
    // Unwrapped unified code is as wide as its longest line, and scrolls with the pane.
    const isWide = pins.columns.view !== "split" && table.classList.contains("nowrap");
    const minWidth = isWide ? `${tableWidth}px` : "";
    if (table.style.minWidth !== minWidth) table.style.minWidth = minWidth;
    draw(pins, offset, tops);
  };

  const laidOut = (): void => {
    geometry.stale();
    // Its columns may be other elements now.
    followSource(null);
    update();
  };
  const layoutChanged = (): void => {
    frame ??= requestAnimationFrame(() => {
      frame = null;
      laidOut();
    });
  };
  const onScroll = (): void => {
    if (hold === "scroll") hold = null;
    update();
  };
  pane.addEventListener("scroll", onScroll, { passive: true });
  layoutChanged();

  return {
    layoutChanged,
    laidOut,
    gesture: () => {
      if (hold) hold = "scroll";
    },
    holdUntilScroll: () => {
      hold = "reader";
      update();
    },
    clearTop: (row, wanted) => {
      const rowTop = row.getBoundingClientRect().top - pane.getBoundingClientRect().top;
      const stuck = geometry.at(pane.scrollTop + rowTop - wanted);
      if (!stuck) return wanted;
      const pins = pinsIn(stuck);
      const { tops, top } = stuck;
      const least = Math.max(wanted, top);
      const y = stuck.offset + wanted - top;
      // Above the hunk's rows, or in a hunk below it.
      if (!pins || y < 0 || y >= tops.end) return least;
      // A comment stays clear together with its line.
      const index = tops.rowAt(y + 0.5);
      const below = y - tops.topOf(index);
      const clearOf = (side: HunkPins | null, at: number): number =>
        side ? leastUncovered(side, tops, index, at, capacity, isLate(side, pins)) : at;
      let at = least - top - below;
      for (let before = NaN; before !== at;) {
        before = at;
        at = clearOf(pins.right, clearOf(pins.left, at));
      }
      return at + below + top;
    },
    dispose: () => {
      pane.removeEventListener("scroll", onScroll);
      if (frame !== null) cancelAnimationFrame(frame);
      followSource(null);
      coverRoom(null);
      table.remove();
    },
  };
};

/**
 * The opening lines that stay in view while the pane scrolls, over the rows under the stuck hunk
 * header. First in the pane. React draws nothing in it: the rows follow the scroll.
 */
export const PinnedOverlay = memo(function PinnedOverlay({
  pane,
  capacity,
  hasPins,
  pinsOf,
  ref,
}: {
  pane: RefObject<HTMLElement | null>;
  /** How many rows there is room for. */
  capacity: number;
  /** False while no file has blocks: then no layout is read either. */
  hasPins: () => boolean;
  pinsOf: (path: string, hunk: number) => PinnedHunk | null;
  ref?: Ref<PinnedRows>;
}): ReactNode {
  const root = useRef<HTMLDivElement>(null);
  const rows = useRef<ReturnType<typeof createPinnedRows> | null>(null);
  useEffect(() => {
    if (!pane.current || !root.current) return undefined;
    const made = createPinnedRows(pane.current, root.current, capacity, hasPins, pinsOf);
    rows.current = made;
    return () => {
      rows.current = null;
      made.dispose();
    };
  }, [pane, capacity, hasPins, pinsOf]);
  useImperativeHandle(
    ref,
    () => ({
      layoutChanged: () => rows.current?.layoutChanged(),
      laidOut: () => rows.current?.laidOut(),
      gesture: () => rows.current?.gesture(),
      holdUntilScroll: () => rows.current?.holdUntilScroll(),
      clearTop: (row, wanted) => rows.current?.clearTop(row, wanted) ?? wanted,
    }),
    [],
  );
  return <div data-pin-overlay="" ref={root} />;
});

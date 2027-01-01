import {
  memo,
  useImperativeHandle,
  useLayoutEffect,
  useRef,
  type ReactNode,
  type Ref,
} from "react";

import type { Side } from "@purr/api-types";

import {
  leastUncovered,
  NO_PINS,
  pinnedRows,
  type HunkPins,
  type PinChoice,
} from "../lib/hunkPins.ts";
import type { PinnedPane } from "../lib/panels.ts";
import { createPinGeometry, type StuckHunk } from "../lib/pinGeometry.ts";
import type { PinnedHunk } from "../lib/pinRoom.ts";
import { emptyPinRow, fillPinRow, type PinRowContent } from "../lib/pinRow.ts";
import { ROW_HEIGHT } from "../lib/sectionVirtualizer.ts";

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
  /** Until the reader scrolls: first their gesture, then the scroll it makes. */
  let hold: "gesture" | "scroll" | null = null;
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

  /** Keeps an attribute on one element at a time. */
  const marker = (name: string): ((next: Element | null) => void) => {
    let marked: Element | null = null;
    return (next) => {
      if (marked === next) return;
      marked?.removeAttribute(name);
      next?.setAttribute(name, "");
      marked = next;
    };
  };
  /** The hunk whose static rows aren't drawn, as these are in their place. */
  const coverRoom = marker("data-pins-over-room");
  /** The file in a folder that these belong to: those after it are painted over them. */
  const markFile = marker("data-pins-in");

  const choose = (pins: PinnedHunk, { tops, offset }: StuckHunk): Record<Side, PinChoice> => {
    const choiceOf = (side: HunkPins | null) =>
      side ? pinnedRows(side, tops, offset, capacity, isLate(side, pins)) : NO_PINS;
    return { LEFT: choiceOf(pins.left), RIGHT: choiceOf(pins.right) };
  };

  const draw = (pins: PinnedHunk, choices: Record<Side, PinChoice>): void => {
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

  /** What is pinned at a scroll position, as the layout was last read. */
  const pinnedAt = (scrollTop: number): { stuck: StuckHunk; pins: PinnedHunk } | null => {
    const stuck = hasPins() ? geometry.at(scrollTop) : null;
    const pins = stuck && pinsIn(stuck);
    return pins && { stuck, pins };
  };
  /** The same now, but for what a jump holds back. */
  const pinnedNow = (): ReturnType<typeof pinnedAt> => {
    const now = pinnedAt(pane.scrollTop);
    return hold && !now?.pins.room ? null : now;
  };
  const bottomOf = (stuck: StuckHunk, choices: Record<Side, PinChoice>): number => {
    const px = Math.max(
      ...SIDES.map((side) => choices[side].rows.length * ROW_HEIGHT - choices[side].push),
    );
    return px > 0 ? stuck.top + px : 0;
  };

  const update = (): void => {
    const now = pinnedNow();
    if (!now) {
      coverRoom(null);
      markFile(null);
      table.remove();
      return;
    }
    const { stuck, pins } = now;
    const { head, path, top, tableWidth } = stuck;
    followSource(head.closest("table"));
    coverRoom(head);
    markFile(head.closest("[data-section-path]"));
    if (table.dataset.pinPath !== path) table.dataset.pinPath = path;
    const topPx = `${top}px`;
    if (root.style.top !== topPx) root.style.top = topPx;
    // Unwrapped unified code is as wide as its longest line, and scrolls with the pane.
    const isWide = pins.columns.view !== "split" && table.classList.contains("nowrap");
    const minWidth = isWide ? `${tableWidth}px` : "";
    if (table.style.minWidth !== minWidth) table.style.minWidth = minWidth;
    draw(pins, choose(pins, stuck));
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
    bottom: () => {
      const now = pinnedNow();
      return now ? bottomOf(now.stuck, choose(now.pins, now.stuck)) : 0;
    },
    over: (element, wanted) => {
      geometry.stale();
      const top = element.getBoundingClientRect().top - pane.getBoundingClientRect().top;
      const found = pinnedAt(pane.scrollTop + top - wanted);
      if (!found) return { bottom: 0, clear: wanted };
      const { stuck, pins } = found;
      const { tops } = stuck;
      const bottom = bottomOf(stuck, choose(pins, stuck));
      const least = Math.max(wanted, stuck.top);
      const y = stuck.offset + wanted - stuck.top;
      // Above the hunk's rows, or in a hunk below it.
      if (y < 0 || y >= tops.end) return { bottom, clear: least };
      // In its row, for a comment.
      const index = tops.rowAt(y + 0.5);
      const below = y - tops.topOf(index);
      const clearOf = (side: HunkPins | null, at: number): number =>
        side ? leastUncovered(side, tops, index, at, capacity, isLate(side, pins), below) : at;
      let at = least - stuck.top;
      for (let before = NaN; before !== at;) {
        before = at;
        at = clearOf(pins.right, clearOf(pins.left, at));
      }
      return { bottom, clear: at + stuck.top };
    },
    holdUntilScroll: () => {
      const now = pinnedAt(pane.scrollTop);
      // With room, and without needing it, they were there to land clear of.
      const isThere =
        now && ![now.pins.left, now.pins.right].some((it) => it && isLate(it, now.pins));
      hold = isThere ? null : "gesture";
      update();
    },
    dispose: () => {
      pane.removeEventListener("scroll", onScroll);
      if (frame !== null) cancelAnimationFrame(frame);
      followSource(null);
      coverRoom(null);
      markFile(null);
      table.remove();
    },
  };
};

/**
 * The opening lines that stay in view while the pane scrolls, over the rows under the stuck hunk
 * header. First in the pane. React draws nothing in it: the rows follow the scroll.
 */
export const PinnedOverlay = memo(function PinnedOverlay({
  capacity,
  hasPins,
  pinsOf,
  ref,
}: {
  /** How many rows there is room for. */
  capacity: number;
  /** False while no file has blocks: then no layout is read either. */
  hasPins: () => boolean;
  pinsOf: (path: string, hunk: number) => PinnedHunk | null;
  ref?: Ref<PinnedRows>;
}): ReactNode {
  const root = useRef<HTMLDivElement>(null);
  const rows = useRef<ReturnType<typeof createPinnedRows> | null>(null);
  // In the commit that brings them: what holds the reader's place, or jumps, asks right after it.
  useLayoutEffect(() => {
    const element = root.current!;
    const made = createPinnedRows(element.parentElement!, element, capacity, hasPins, pinsOf);
    rows.current = made;
    return () => {
      rows.current = null;
      made.dispose();
    };
  }, [capacity, hasPins, pinsOf]);
  useImperativeHandle(
    ref,
    () => ({
      layoutChanged: () => rows.current?.layoutChanged(),
      laidOut: () => rows.current?.laidOut(),
      gesture: () => rows.current?.gesture(),
      bottom: () => rows.current?.bottom() ?? 0,
      over: (element, wanted) =>
        rows.current?.over(element, wanted) ?? { bottom: 0, clear: wanted },
      holdUntilScroll: () => rows.current?.holdUntilScroll(),
    }),
    [],
  );
  return <div data-pin-overlay="" ref={root} />;
});

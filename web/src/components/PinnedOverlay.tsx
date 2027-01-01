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
import { changePins, emptyPinRow, fillPinRow, type PinRowContent } from "../lib/pinRow.ts";
import { ROW_HEIGHT } from "../lib/sectionVirtualizer.ts";

/** What the pane tells its pinned rows, besides scrolling, which they listen for. */
export interface PinnedRows extends PinnedPane {
  /** Rows, heights or blocks changed, or are about to: look again in the next frame. */
  layoutChanged(): void;
  /** The same right after layout, when reading it is free and what is drawn is in this frame. */
  laidOut(): void;
  /** The reader is at the wheel: the next scroll can be theirs. */
  gesture(): void;
  /** The pane scrolled up or down, and not to keep the reader's place. */
  scrolled(): void;
}

const SIDES = ["LEFT", "RIGHT"] as const;
/** What the pane's sideways scrollbars set on a file, for its rows to follow. */
const SIDEWAYS = ["--split-scroll-left", "--split-scroll-right"] as const;

/** What a jump waits for before these rows show: the reader's gesture, then the scroll it makes. */
type Hold = "gesture" | "scroll" | null;

/** Draws into `root`, a `PinnedOverlay`'s element in `pane`. Everything is read before it writes. */
const createPinnedRows = (
  pane: HTMLElement,
  root: HTMLElement,
  capacity: number,
  hasPins: () => boolean,
  pinsOf: (path: string, hunk: number) => PinnedHunk | null,
  hold: { current: Hold },
): PinnedRows & { dispose: () => void } => {
  const geometry = createPinGeometry(pane);
  // In the page only while something is pinned.
  const table = document.createElement("table");
  // Its rows are in the file's own table too.
  table.setAttribute("role", "presentation");
  const colgroup = table.appendChild(document.createElement("colgroup"));
  const body = table.createTBody();
  const slots = Array.from({ length: capacity }, () => ({
    tr: body.insertRow(),
    shown: { LEFT: null, RIGHT: null } as Record<Side, PinRowContent | null>,
    push: "",
  }));
  let frame: number | null = null;

  /** The file's table whose columns and sideways scrolling these rows have. */
  let source: HTMLTableElement | null = null;
  let columnsCopied = "";
  const copySource = (): void => {
    if (!source) return;
    if (table.className !== source.className) table.className = source.className;
    const { style } = source.parentElement!;
    for (const name of SIDEWAYS) {
      const value = style.getPropertyValue(name);
      if (root.style.getPropertyValue(name) !== value) root.style.setProperty(name, value);
    }
    const columns = source.querySelector("colgroup")?.innerHTML ?? "";
    if (columns === columnsCopied) return;
    columnsCopied = columns;
    colgroup.innerHTML = columns;
  };
  // A divider drag and the sideways scrollbars write to the page without React or a scroll event.
  const sourceObserver = new MutationObserver(copySource);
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

  /**
   * Whether its hunk has less room than it needs: its rows may only cover code that was scrolled
   * away. In split view the room can have been made for the other side alone.
   */
  const isLate = (pins: HunkPins, { room }: PinnedHunk): boolean =>
    room < Math.min(pins.hiddenCount, capacity) * ROW_HEIGHT;
  const isAnyLate = (pins: PinnedHunk): boolean =>
    [pins.left, pins.right].some((side) => side && isLate(side, pins));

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
        if (content) fillPinRow(tr, content, pins.columns);
        else emptyPinRow(tr, side);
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
  /** Whether a jump holds a hunk's rows back. With enough room they cover nothing that it landed on. */
  const isHeld = (pins: PinnedHunk): boolean =>
    hold.current !== null && (pins.room === 0 || isAnyLate(pins));
  /** The same now, but for what is held back. */
  const pinnedNow = (): ReturnType<typeof pinnedAt> => {
    const now = pinnedAt(pane.scrollTop);
    return now && isHeld(now.pins) ? null : now;
  };
  /** The sides whose rows are over a line of `side`: in unified view, all. */
  const sidesOver = (pins: PinnedHunk, side?: Side): readonly Side[] =>
    side && pins.columns.view === "split" ? [side] : SIDES;
  const bottomOf = (
    stuck: StuckHunk,
    choices: Record<Side, PinChoice>,
    sides: readonly Side[],
  ): number => {
    const px = Math.max(
      ...sides.map((side) => choices[side].rows.length * ROW_HEIGHT - choices[side].push),
    );
    return px > 0 ? stuck.top + px : 0;
  };

  const clear = (): void => {
    coverRoom(null);
    markFile(null);
    table.remove();
  };
  const redraw = (): void => {
    const now = pinnedNow();
    if (!now) {
      clear();
      return;
    }
    const { stuck, pins } = now;
    const { head, path, top, tableWidth } = stuck;
    const choices = choose(pins, stuck);
    followSource(head.closest("table"));
    // The room's own stay where these are late.
    coverRoom(SIDES.some((side) => choices[side].rows.length > 0) ? head : null);
    markFile(head.closest("[data-section-path]"));
    if (table.dataset.pinPath !== path) table.dataset.pinPath = path;
    const topPx = `${top}px`;
    if (root.style.top !== topPx) root.style.top = topPx;
    // Unwrapped unified code is as wide as its longest line, and scrolls with the pane.
    const isWide = pins.columns.view !== "split" && table.classList.contains("nowrap");
    const minWidth = isWide ? `${tableWidth}px` : "";
    if (table.style.minWidth !== minWidth) table.style.minWidth = minWidth;
    draw(pins, choices);
  };
  // A row of the room can have the focus too, and these cover it.
  const update = (): void => changePins(pane, redraw);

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
  const setHold = (next: Hold): void => {
    if (hold.current === next) return;
    hold.current = next;
    update();
  };
  pane.addEventListener("scroll", update, { passive: true });
  layoutChanged();

  return {
    layoutChanged,
    laidOut,
    gesture: () => {
      if (hold.current) hold.current = "scroll";
    },
    scrolled: () => {
      if (hold.current === "scroll") setHold(null);
    },
    bottom: (side) => {
      const now = pinnedNow();
      if (!now) return 0;
      return bottomOf(now.stuck, choose(now.pins, now.stuck), sidesOver(now.pins, side));
    },
    over: (element, wanted, side) => {
      geometry.stale();
      const top = element.getBoundingClientRect().top - pane.getBoundingClientRect().top;
      const found = pinnedAt(pane.scrollTop + top - wanted);
      if (!found) return { bottom: 0, clear: wanted };
      const { stuck, pins } = found;
      const { tops } = stuck;
      const least = Math.max(wanted, stuck.top);
      if (isHeld(pins)) return { bottom: 0, clear: least };
      const sides = sidesOver(pins, side);
      const bottom = bottomOf(stuck, choose(pins, stuck), sides);
      const y = stuck.offset + wanted - stuck.top;
      // Above the hunk's rows, or in a hunk below it.
      if (y < 0 || y >= tops.end) return { bottom, clear: least };
      // In its row, for a comment.
      const index = tops.rowAt(y + 0.5);
      const below = y - tops.topOf(index);
      const clearOf = (own: HunkPins | null, at: number): number =>
        own ? leastUncovered(own, tops, index, at, capacity, isLate(own, pins), below) : at;
      let at = least - stuck.top;
      for (let before = NaN; before !== at;) {
        before = at;
        for (const each of sides) at = clearOf(each === "LEFT" ? pins.left : pins.right, at);
      }
      return { bottom, clear: at + stuck.top };
    },
    isHolding: () => hold.current !== null,
    setHold: (on) => setHold(on ? "gesture" : null),
    holdUntilScroll: () => {
      const now = pinnedAt(pane.scrollTop);
      // With enough room, and without needing it, they were there to land clear of.
      setHold(now && !isAnyLate(now.pins) ? null : "gesture");
    },
    dispose: () => {
      pane.removeEventListener("scroll", update);
      if (frame !== null) cancelAnimationFrame(frame);
      followSource(null);
      changePins(pane, clear);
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
  const rows = useRef<PinnedRows | null>(null);
  // Here, as another number of rows is no scroll by the reader.
  const hold = useRef<Hold>(null);
  // In the commit that brings them: what holds the reader's place, or jumps, asks right after it.
  useLayoutEffect(() => {
    const element = root.current!;
    const made = createPinnedRows(element.parentElement!, element, capacity, hasPins, pinsOf, hold);
    rows.current = made;
    return made.dispose;
  }, [capacity, hasPins, pinsOf]);
  useImperativeHandle(ref, () => rows.current!, [capacity, hasPins, pinsOf]);
  return <div data-pin-overlay="" ref={root} />;
});

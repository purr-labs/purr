// The place keeper, per diff pane: the one owner of INCREMENTAL height
// changes. A block above the reader changes height while the document stays
// the same document — a row chunk or a folder section swaps its placeholder
// for content, a banner appears, a section is filtered out, a thread
// collapses off-screen, an image loads — and everything the reader is
// looking at would move by the change. The pane corrects by it before the
// frame paints. (Intents — a display pref, a pane resize, a thread toggle
// held under the pointer — belong to reader-place sessions and `holdInView`;
// while a session is open, this module stands aside. A jump or a restore
// that positions the reader goes through the keeper's own pane scrolls,
// which rebase.) The browser's own scroll
// anchoring is off on the pane (`.diff { overflow-anchor: none }`), so no
// change is corrected twice.
//
// A BLOCK is any element registered here (`usePlaceBlock`), marked with
// `data-place-block`. Blocks nest as the DOM nests them: in a folder, the
// document, and in it the move-status banner and each section; in a section,
// its body; in a body (and in the single-file view), the banners, the file's
// threads (and each of their cards), the gate bar, previews and the table
// wrap; in a table, its row chunks, and in a chunk its rows that come and go
// on their own (threads, annotations, composers, move markers: `PlaceRow`). One ResizeObserver watches every block of
// the pane, and its callback — after layout, before paint, where every
// geometry read is free — applies:
//
// - A block that was ENTIRELY above the viewport top changed height: scroll
//   by the change, but only at the OUTERMOST such block (one whose nearest
//   block ancestor was not also entirely above), so a change nested in
//   blocks above is counted once. A block that ARRIVED under a block the
//   keeper already knew changed from 0; one that LEFT (unregistered, then
//   removed) changed to 0, where its siblings say it was.
// - A placeholder that started above the viewport top changed (turned into
//   content, or its estimate moved): scroll by the change even if part of it
//   was visible. Nothing inside a placeholder is being read.
// - A block straddling the viewport top otherwise is left alone: its change
//   may be below the reader.
// - Never while a reader-place session is open (the session aligns the
//   reader itself), in the frame of a programmatic pane scroll (a rebase),
//   while the pane is hidden, or in the first frame it is shown again.
//
// Every observed block with an identity also writes its latest height to the
// pane's height registry (`lib/blockHeights.ts`), at the pane's width, which
// is where chunk and section placeholders take their heights from.

import {
  createContext,
  createElement,
  useContext,
  useLayoutEffect,
  useRef,
  type ComponentPropsWithoutRef,
  type ReactNode,
  type RefObject,
} from "react";

import { withWidth, type BlockHeights } from "./blockHeights.ts";
import { scrollToClear, type PinnedPane } from "./panels.ts";

/**
 * - `chunk`: a table's row chunk (placeholder or rows).
 * - `placeholder-capable`: a block that is sometimes a placeholder (a folder
 *   section's body: placeholder, loading, or the diff).
 * - `block`: anything else that changes height (a banner, a section).
 *
 * A `chunk` or `placeholder-capable` block is a placeholder while it directly
 * holds a `[data-place-placeholder]` element.
 */
export type PlaceBlockKind = "chunk" | "placeholder-capable" | "block";

export interface PlaceBlockOptions {
  kind: PlaceBlockKind;
  /** The block's identity in the height registry; heights are recorded only with one. */
  id?: string;
  /**
   * The pane's current prefs key (`lib/blockHeights.ts`'s `prefsKey`), with
   * `id`. The keeper adds the pane's width when it records a height. A function is
   * asked at that moment, for a key that what the block shows decides.
   */
  layout?: string | (() => string);
  /** Register only while true (a thread card is a block only outside a table). */
  enabled?: boolean;
}

export interface PlaceKeeper {
  /** Watch a block (or update its identity) for as long as it is in the document. */
  register: (element: Element, options: PlaceBlockOptions) => void;
  unregister: (element: Element) => void;
  /** Whether `element` is this keeper's pane (its scroller). */
  owns: (element: Element | null) => boolean;
  /** Whether a scroll event of the pane, now at `top`, is from the keeper's own last scroll. */
  isOwnScroll: (top: number) => boolean;
  // The ONE way to scroll the pane programmatically (outside a reader-place
  // session, which aligns the reader itself): a jump, a restore, holdInView.
  // Each scrolls, and takes the changes of the
  // frame it happens in as already placed — where the scroll put them — so
  // the keeper does not correct them a second time (a "rebase").
  /** Scrolls the pane by `delta` px. */
  scrollPaneBy: (delta: number) => void;
  /** Scrolls the pane to `top` px (a remembered place). */
  scrollPaneTo: (top: number) => void;
  /** Scrolls the pane horizontally to `left` px. */
  scrollPaneLeft: (left: number) => void;
  /** Scrolls `element`, in the pane, into view. */
  revealInPane: (element: Element, options?: ScrollIntoViewOptions) => void;
}

/** Outside a diff pane nothing is kept: no observer, no registry writes, no pane to scroll. */
export const NO_PLACE_KEEPING: PlaceKeeper = {
  register: () => {},
  unregister: () => {},
  owns: () => false,
  isOwnScroll: () => false,
  scrollPaneBy: () => {},
  scrollPaneTo: () => {},
  scrollPaneLeft: () => {},
  revealInPane: (element, options) => element.scrollIntoView(options),
};

/** One observed size change: the block and its new border-box height. */
export interface BlockResize {
  target: Element;
  height: number;
}

export interface ResizeWatcher {
  observe: (element: Element) => void;
  unobserve: (element: Element) => void;
}

/** The browser's ResizeObserver, reporting border-box heights; none where there is none (jsdom). */
const browserResizeWatcher = (callback: (entries: BlockResize[]) => void): ResizeWatcher | null => {
  if (typeof ResizeObserver === "undefined") return null;
  const observer = new ResizeObserver((entries) =>
    callback(
      entries.map((entry) => ({
        target: entry.target,
        height: entry.borderBoxSize?.[0]?.blockSize ?? entry.contentRect?.height,
      })),
    ),
  );
  return {
    observe: (element) => observer.observe(element),
    unobserve: (element) => observer.unobserve(element),
  };
};

const nextFrame = (callback: () => void): unknown =>
  typeof requestAnimationFrame === "function"
    ? requestAnimationFrame(callback)
    : setTimeout(callback, 16);

export const PLACE_BLOCK_ATTRIBUTE = "data-place-block";
export const PLACEHOLDER_ATTRIBUTE = "data-place-placeholder";

/** The placeholder a `chunk` or `placeholder-capable` block directly holds, if it holds one. */
const placeholderIn = (element: Element, kind: PlaceBlockKind): Element | null =>
  kind === "block" ? null : element.querySelector(`:scope > [${PLACEHOLDER_ATTRIBUTE}]`);

interface Block {
  kind: PlaceBlockKind;
  id: string | undefined;
  layout: PlaceBlockOptions["layout"];
  /** The border-box height the observer last reported; undefined before its first report. */
  height: number | undefined;
  /** The callback that first reported it: a block known only since this one is new. */
  since: number;
  /** Whether it was a placeholder when the observer last saw it (or its placeholder) change. */
  placeholder: boolean;
  /** The placeholders of its own the observer is watching (see `placeholders`). */
  watched: Set<Element>;
}

/** A block unregistered with a known height, and its neighbours when it was. */
interface Departure {
  element: Element;
  block: Block;
  parent: Element | null;
  previous: Element | null;
  next: Element | null;
  /** The frame it was unregistered in (see `frame`). */
  stamp: number;
  /** Unregister order: departures at the same point keep it. */
  index: number;
}

// A point in the document, relative to a node: just before it, at it (a
// present block entering), just inside its start, just inside its end, just
// after it. A present block is AT itself; a departed one is where its
// neighbours say it was.
const BEFORE = 0;
const AT = 1;
const START = 2;
const END = 3;
const AFTER = 4;
interface Point {
  node: Element;
  at: typeof BEFORE | typeof AT | typeof START | typeof END | typeof AFTER;
}

/** Document order of two points; 0 for the same point. */
const comparePoints = (a: Point, b: Point): number => {
  if (a.node === b.node) return a.at - b.at;
  const position = a.node.compareDocumentPosition(b.node);
  // b inside a: all of b lies between a's START and END.
  if (position & Node.DOCUMENT_POSITION_CONTAINED_BY) return a.at >= END ? 1 : -1;
  // a inside b.
  if (position & Node.DOCUMENT_POSITION_CONTAINS) return b.at >= END ? -1 : 1;
  return position & Node.DOCUMENT_POSITION_FOLLOWING ? -1 : 1;
};

/** Whether `point` lies inside `element`. */
const holds = (element: Element, point: Point): boolean =>
  point.at === START || point.at === END
    ? element === point.node || element.contains(point.node)
    : element !== point.node && element.contains(point.node);

/** One change this frame: a present block's resize or arrival, or a departure. */
interface Item {
  point: Point;
  /** The block, while it is in the document. */
  element: Element | null;
  previous: number;
  delta: number;
  wasPlaceholder: boolean;
  /** Arrived or departed whole (its margins are its parent's to report). */
  whole: boolean;
  order: number;
  /** The nearest block holding it. */
  parent: Element | null;
}

export const createPlaceKeeper = ({
  scroller,
  inSession,
  heights,
  onResized,
  pins,
  observeResize = browserResizeWatcher,
  schedule = nextFrame,
}: {
  /** The pane's scroll container (`.diff`). */
  scroller: () => HTMLElement | null;
  /** A reader-place session is open (lib/useReaderPlace.ts): it aligns the reader itself. */
  inSession: () => boolean;
  /** The pane's height registry (`lib/blockHeights.ts`). */
  heights: BlockHeights;
  /** Blocks changed size, and the pane is corrected: after layout, before paint. */
  onResized?: () => void;
  /** What is pinned over the pane's rows, for a jump to land below. */
  pins?: PinnedPane;
  observeResize?: (callback: (entries: BlockResize[]) => void) => ResizeWatcher | null;
  /** The next animation frame (injectable for tests). */
  schedule?: (callback: () => void) => unknown;
}): PlaceKeeper => {
  const blocks = new Map<Element, Block>();
  // Each placeholder element the observer watches, and the block holding it.
  // A block can swap its placeholder for content (or back) at the same
  // height, and then the block itself is never reported: its placeholder
  // leaving (reported at 0, disconnected) or arriving (its first report) is
  // the only sign, in the same frame. Without it, a block that swapped
  // unseen would still count as a placeholder at its next change, and the
  // placeholder rule would correct a change that may be below the reader.
  const placeholders = new Map<Element, Element>();
  // What the last correction could not scroll (a fraction of a pixel), and
  // the scrollTop the keeper last left the pane at.
  let carry = 0;
  let leftAt: number | null = null;
  // Callbacks so far: a block first reported in the current one is new.
  let calls = 0;
  // Frames, counted only while something waits on one: departures no
  // callback has seen yet, and a rebase. Either lasts through the callback
  // of the frame it happened in, then lapses: a departure placed a frame late
  // would be placed against another frame's geometry.
  let frame = 0;
  let ticking = false;
  let rebaseStamp: number | null = null;
  const departures = new Map<Element, Departure>();
  let departureIndex = 0;
  // The pane was hidden at the last callback: its first visible one is a
  // baseline (what changed while hidden was never on screen).
  let wasHidden = false;
  // Where the reader left the pane: its scrollTop at the last scroll event or
  // callback. Content shrinking near the bottom makes the browser clamp the
  // pane to its new bottom at layout, before the observer reports, so the
  // shrink is then corrected from here, not from the clamp (which already
  // took part of it). A scroll event that moves the pane up onto its bottom is
  // that clamp, not the reader: it keeps the reader's place.
  let settledTop: number | null = null;
  let followed: HTMLElement | null = null;
  const atBottom = (pane: HTMLElement): boolean =>
    pane.scrollTop >= pane.scrollHeight - pane.clientHeight - 1;
  const onScroll = (): void => {
    const pane = followed;
    if (pane === null) return;
    const top = pane.scrollTop;
    if (settledTop !== null && top < settledTop && atBottom(pane)) return;
    settledTop = top;
  };
  /** Follows the pane's scroll events (once per pane element). */
  const follow = (pane: HTMLElement): void => {
    if (pane === followed) return;
    followed?.removeEventListener("scroll", onScroll);
    followed = pane;
    settledTop = pane.scrollTop;
    pane.addEventListener("scroll", onScroll, { passive: true });
  };
  /** The reader's place is where the pane is now (after a callback or the keeper's own scroll). */
  const settle = (pane: HTMLElement): void => {
    if (pane.clientHeight > 0) settledTop = pane.scrollTop;
  };

  const tick = (): void => {
    frame += 1;
    for (const [element, departure] of departures) {
      if (departure.stamp < frame - 1) departures.delete(element);
    }
    if (rebaseStamp !== null && rebaseStamp < frame - 1) rebaseStamp = null;
    ticking = departures.size > 0 || rebaseStamp !== null;
    if (ticking) schedule(tick);
  };
  const keepTicking = (): void => {
    if (ticking) return;
    ticking = true;
    schedule(tick);
  };

  /** The nearest registered block at or above `node`, if any. */
  const blockFrom = (node: Element | null): Element | null => {
    let current = node?.closest(`[${PLACE_BLOCK_ATTRIBUTE}]`) ?? null;
    while (current !== null && !blocks.has(current)) {
      current = current.parentElement?.closest(`[${PLACE_BLOCK_ATTRIBUTE}]`) ?? null;
    }
    return current;
  };

  /** Watches the placeholder `element` holds now, if it is a new one. */
  const watchPlaceholder = (element: Element, block: Block): void => {
    const placeholder = placeholderIn(element, block.kind);
    if (placeholder === null || placeholders.has(placeholder)) return;
    placeholders.set(placeholder, element);
    block.watched.add(placeholder);
    watcher?.observe(placeholder);
  };

  /**
   * Where each departed block was, from its neighbours then; null when
   * nothing places it. A block that left inside another left block (its
   * parent is gone too) is counted with that one. A run of departed siblings
   * all sit at the same point: just before the first connected sibling after
   * the run, else just after the last connected one before it, else at their
   * parent's end or start. Placed iteratively and each departure once, so a
   * run of any length costs one pass and no stack.
   */
  const placeAll = (left: Departure[]): Map<Departure, Point | null> => {
    const gone = new Map(left.map((departure) => [departure.element, departure]));
    const placed = new Map<Departure, Point | null>();
    /**
     * Follows departed neighbours one way until a placed, connected or
     * missing one. Revisiting a departure of this walk is a dead end: the
     * recorded neighbours can form a cycle (a keyed reorder between two
     * unregistrations, both still attached), and a cycle places nothing.
     * So does reaching a departure that was placed nowhere.
     */
    const walk = (from: Departure, way: "next" | "previous"): Point | null | undefined => {
      const run: Departure[] = [];
      const visited = new Set<Departure>();
      let current: Departure | undefined = from;
      let point: Point | null | undefined;
      while (current !== undefined && !visited.has(current)) {
        const known = placed.get(current);
        if (known) {
          point = known;
          break;
        }
        if (known === null) break;
        run.push(current);
        visited.add(current);
        const neighbour: Element | null = current[way];
        if (neighbour === null) {
          point = current.parent && { node: current.parent, at: way === "next" ? END : START };
          break;
        }
        if (neighbour.isConnected) {
          point = { node: neighbour, at: way === "next" ? BEFORE : AFTER };
          break;
        }
        current = gone.get(neighbour);
      }
      // A dead end (a neighbour gone without a departure of its own, a cycle,
      // a departure placed nowhere) places nothing this way.
      if (point !== undefined) for (const each of run) placed.set(each, point);
      return point;
    };
    for (const departure of left) {
      if (placed.has(departure)) continue;
      if (!departure.parent?.isConnected) {
        placed.set(departure, null);
        continue;
      }
      if (walk(departure, "next") === undefined && walk(departure, "previous") === undefined) {
        placed.set(departure, null);
      }
    }
    return placed;
  };

  // Runs after layout, before paint: every read here is free, and a scroll
  // written here is what the frame paints.
  const onResize = (entries: BlockResize[]): void => {
    const pane = scroller();
    if (pane !== null) follow(pane);
    correct(entries, pane);
    if (pane !== null) settle(pane);
    onResized?.();
  };

  const correct = (entries: BlockResize[], pane: HTMLElement | null): void => {
    // A hidden pane reports its blocks at 0: nothing it reports is a change,
    // and nothing it reports is a height.
    if (pane !== null && pane.clientHeight === 0) {
      wasHidden = true;
      return;
    }
    const shown = wasHidden;
    wasHidden = false;
    calls += 1;
    // Blocks whose placeholder arrived or left this frame.
    const swapped = new Set<Element>();
    const reported = new Set<Element>();
    const items = new Map<Element, Item>();
    const width = pane?.clientWidth ?? 0;
    for (const { target, height } of entries) {
      const owner = placeholders.get(target);
      if (owner !== undefined) {
        swapped.add(owner);
        if (!target.isConnected || target.parentElement !== owner) {
          placeholders.delete(target);
          blocks.get(owner)?.watched.delete(target);
          watcher?.unobserve(target);
        }
        continue;
      }
      const block = blocks.get(target);
      if (!block || typeof height !== "number" || !Number.isFinite(height)) continue;
      // A detached block's 0 says nothing about where anything is.
      if (!target.isConnected) continue;
      reported.add(target);
      const previous = block.height;
      const wasPlaceholder = block.placeholder;
      const placeholder = placeholderIn(target, block.kind) !== null;
      block.height = height;
      block.placeholder = placeholder;
      watchPlaceholder(target, block);
      if (!placeholder && height > 0 && block.id !== undefined && block.layout !== undefined) {
        const layout = typeof block.layout === "function" ? block.layout() : block.layout;
        heights.set(block.id, withWidth(layout, width), height);
      }
      if (previous === undefined) {
        block.since = calls;
        // A first report is a baseline, unless the block arrived under a
        // block the keeper already knew: then it changed from nothing. (The
        // pane's document root is its one top-level block, so everything
        // else arrives under a known block.)
        const parent = blockFrom(target.parentElement);
        const known = parent === null ? undefined : blocks.get(parent);
        if (known?.height === undefined || known.since >= calls || height === 0) continue;
        items.set(target, {
          point: { node: target, at: AT },
          element: target,
          previous: 0,
          delta: height,
          wasPlaceholder: false,
          whole: true,
          order: 0,
          parent,
        });
        continue;
      }
      if (previous === height) continue;
      items.set(target, {
        point: { node: target, at: AT },
        element: target,
        previous,
        delta: height - previous,
        wasPlaceholder,
        whole: false,
        order: 0,
        parent: blockFrom(target.parentElement),
      });
    }
    // A swap at the same height: nothing moved, but the block is what it now is.
    for (const owner of swapped) {
      const block = blocks.get(owner);
      if (!block || reported.has(owner)) continue;
      block.placeholder = placeholderIn(owner, block.kind) !== null;
      watchPlaceholder(owner, block);
    }

    // Nothing this frame is corrected: the changes above are baselines now,
    // and departures need no placing.
    if (pane === null || inSession() || rebaseStamp !== null || shown) {
      departures.clear();
      leftAt = null;
      return;
    }

    // Blocks that left since the last callback (one still in the document
    // was only re-registered).
    const left = [...departures.values()].filter(
      (departure) => !departure.element.isConnected && !blocks.has(departure.element),
    );
    departures.clear();
    const placed = placeAll(left);
    for (const departure of left) {
      const point = placed.get(departure) ?? null;
      const height = departure.block.height ?? 0;
      if (point === null || height === 0) continue;
      items.set(departure.element, {
        point,
        element: null,
        previous: height,
        delta: -height,
        wasPlaceholder: departure.block.placeholder,
        whole: true,
        order: departure.index,
        parent:
          point.at === START || point.at === END
            ? blockFrom(point.node)
            : blockFrom(point.node.parentElement),
      });
    }

    if (items.size === 0) return;
    const viewTop = pane.getBoundingClientRect().top;

    // An item arriving or leaving alone in a block that reported its own
    // change takes that change: the block's height counts the item's
    // margins, which the item's own border box does not.
    const byParent = new Map<Element, Item[]>();
    for (const item of items.values()) {
      if (item.parent === null) continue;
      const siblings = byParent.get(item.parent) ?? [];
      siblings.push(item);
      byParent.set(item.parent, siblings);
    }
    for (const [parent, children] of byParent) {
      const own = items.get(parent);
      const only = children.length === 1 ? children[0] : undefined;
      if (own === undefined || only === undefined || !only.whole) continue;
      if (Math.sign(own.delta) === Math.sign(only.delta)) only.delta = own.delta;
    }

    // Where each item's top was before this frame's changes: its top now,
    // less every change that lies wholly before it in the document. Two
    // sections above the reader mounting in one frame is the case: the lower
    // one's top has already moved by the upper one. The items and their
    // parent blocks, walked once in document order: an item that ended before
    // the next one moved everything after it by its own change, which already
    // includes the changes nested in it (an unchanged block: none).
    const walk: {
      point: Point;
      key: Item | Element;
      element: Element | null;
      delta: number;
      order: number;
    }[] = [];
    for (const item of items.values()) {
      walk.push({
        point: item.point,
        key: item,
        element: item.element,
        delta: item.delta,
        order: item.order,
      });
    }
    const unchanged = new Set<Element>();
    for (const item of items.values()) {
      if (item.parent !== null && !items.has(item.parent)) unchanged.add(item.parent);
    }
    for (const element of unchanged) {
      walk.push({ point: { node: element, at: AT }, key: element, element, delta: 0, order: 0 });
    }
    walk.sort((a, b) => comparePoints(a.point, b.point) || a.order - b.order);
    const shiftBefore = new Map<Item | Element, number>();
    const open: { element: Element | null; delta: number; closedAtEntry: number }[] = [];
    let closed = 0;
    for (const step of walk) {
      for (
        let top = open.at(-1);
        top !== undefined && (top.element === null || !holds(top.element, step.point));
        top = open.at(-1)
      ) {
        open.pop();
        closed = top.closedAtEntry + top.delta;
      }
      shiftBefore.set(step.key, closed);
      open.push({ element: step.element, delta: step.delta, closedAtEntry: closed });
    }

    const tops = new Map<Item | Element, number>();
    const topBefore = (key: Item | Element, point: Point): number => {
      const known = tops.get(key);
      if (known !== undefined) return known;
      const box = point.node.getBoundingClientRect();
      const now = point.at === END || point.at === AFTER ? box.bottom : box.top;
      const top = now - (shiftBefore.get(key) ?? 0);
      tops.set(key, top);
      return top;
    };

    // Whether an item (or, unchanged, a parent block) is corrected at its
    // own level: it lay wholly above the viewport, or it was a placeholder
    // that started above it.
    const qualifies = (key: Item | Element): boolean => {
      if (key instanceof Element) {
        const item = items.get(key);
        if (item !== undefined) return qualifies(item);
        const height = blocks.get(key)?.height;
        return height !== undefined && topBefore(key, { node: key, at: AT }) + height <= viewTop;
      }
      const top = topBefore(key, key.point);
      // An arrival sat at a point: above the viewport only strictly so.
      const wholly = key.previous > 0 ? top + key.previous <= viewTop : top < viewTop;
      return wholly || (key.wasPlaceholder && top < viewTop);
    };

    let shift = 0;
    for (const item of items.values()) {
      if (!qualifies(item)) continue;
      // Counted once, at the outermost level: an enclosing block that also
      // qualifies carries this change in its own (or, unchanged, nets it out).
      if (item.parent !== null && qualifies(item.parent)) continue;
      shift += item.delta;
    }
    if (shift === 0) return;
    // The pane scrolls in whole pixels and a change can be fractional (a
    // wrapped row's sub-pixel height): what a correction could not scroll is
    // carried into the next one, so rounding never adds up. A scroll by
    // anyone else since (the reader, a session, a jump) starts afresh.
    const now = pane.scrollTop;
    // A shrink the browser already clamped (the pane sits on its new bottom,
    // above where the reader was): correct from the reader's place.
    const clamped = shift < 0 && settledTop !== null && now < settledTop && atBottom(pane);
    const from = clamped && settledTop !== null ? settledTop : now;
    const carried = now === leftAt ? carry : 0;
    const target = from + shift + carried;
    pane.scrollTop = target;
    leftAt = pane.scrollTop;
    // Only a fraction: a pane clamped at either end did not fall short by rounding.
    const rest = target - leftAt;
    carry = Math.abs(rest) < 1 ? rest : 0;
  };

  const watcher = observeResize(onResize);

  /** This frame's changes are already where a programmatic scroll put them. */
  const rebase = (): void => {
    rebaseStamp = frame;
    carry = 0;
    keepTicking();
  };

  const scrollPaneBy = (delta: number): void => {
    const pane = scroller();
    if (pane === null) return;
    rebase();
    pane.scrollTop += delta;
    leftAt = pane.scrollTop;
    settle(pane);
  };

  return {
    register: (element, { kind, id, layout }) => {
      let block = blocks.get(element);
      if (!block) {
        // Re-registered before it left (an effect re-run): the same block.
        const kept = departures.get(element);
        departures.delete(element);
        block = kept?.block ?? {
          kind,
          id,
          layout,
          height: undefined,
          since: 0,
          placeholder: placeholderIn(element, kind) !== null,
          watched: new Set(),
        };
        blocks.set(element, block);
        element.setAttribute(PLACE_BLOCK_ATTRIBUTE, kind);
        watcher?.observe(element);
      }
      block.kind = kind;
      block.id = id;
      block.layout = layout;
      // Called on every commit of the block's component: a placeholder it
      // renders in this commit is watched from its first frame.
      watchPlaceholder(element, block);
    },
    unregister: (element) => {
      const block = blocks.get(element);
      if (!block) return;
      blocks.delete(element);
      element.removeAttribute(PLACE_BLOCK_ATTRIBUTE);
      watcher?.unobserve(element);
      for (const placeholder of block.watched) {
        placeholders.delete(placeholder);
        watcher?.unobserve(placeholder);
      }
      block.watched = new Set();
      // Unmounting runs before React removes the element, so its neighbours
      // now are where it was. (One already gone has nothing to place it.)
      if (block.height === undefined || !element.isConnected) return;
      departures.set(element, {
        element,
        block,
        parent: element.parentElement,
        previous: element.previousElementSibling,
        next: element.nextElementSibling,
        stamp: frame,
        index: (departureIndex += 1),
      });
      keepTicking();
    },
    owns: (element) => element !== null && element === scroller(),
    isOwnScroll: (top) => top === leftAt,
    scrollPaneBy,
    scrollPaneTo: (top) => {
      const pane = scroller();
      if (pane === null) return;
      rebase();
      pane.scrollTop = top;
      leftAt = pane.scrollTop;
      settle(pane);
    },
    scrollPaneLeft: (left) => {
      const pane = scroller();
      if (pane === null) return;
      rebase();
      pane.scrollLeft = left;
    },
    revealInPane: (element, options) => {
      rebase();
      pins?.setHold(false);
      element.scrollIntoView(options);
      const pane = scroller();
      if (pane === null) return;
      leftAt = pane.scrollTop;
      if (!pins) return;
      const covered = scrollToClear(pane, element, pins);
      if (covered !== 0) scrollPaneBy(covered);
      pins.holdUntilScroll();
    },
  };
};

/** The pane's place keeper; outside a pane, nothing is kept. */
export const PlaceKeeperContext = createContext<PlaceKeeper>(NO_PLACE_KEEPING);

/**
 * Registers `ref`'s element as a block of the pane's place keeper for as long
 * as it is mounted (and `enabled`), following the element if it changes and
 * the options if they do. No layout reads: registering only observes.
 */
export const usePlaceBlock = (
  ref: RefObject<Element | null>,
  { kind, id, layout, enabled = true }: PlaceBlockOptions,
): void => {
  const keeper = useContext(PlaceKeeperContext);
  const registered = useRef<{ element: Element; keeper: PlaceKeeper } | null>(null);
  // Every commit: a Map lookup, so a conditional root, a new layout key or a
  // new keeper is followed without dependency bookkeeping.
  useLayoutEffect(() => {
    const element = enabled ? ref.current : null;
    const current = registered.current;
    if (current !== null && (current.element !== element || current.keeper !== keeper)) {
      current.keeper.unregister(current.element);
      registered.current = null;
    }
    if (element === null) return;
    keeper.register(element, { kind, id, layout });
    registered.current = { element, keeper };
  });
  useLayoutEffect(
    () => () => {
      const current = registered.current;
      if (current !== null) current.keeper.unregister(current.element);
      registered.current = null;
    },
    [],
  );
};

/**
 * A table row that comes and goes, or resizes, on its own inside a row chunk
 * (a thread's row, an annotation row, a composer or note form, move
 * markers), as a block of its own. With the chunk straddling the viewport
 * top, such a row wholly above the reader's row is then the outermost block
 * wholly above: its arrival (a thread landing on a refresh), its resize (an
 * image loading in a card) and its departure are corrected like any other.
 * The code rows are not blocks: a change to a file's code-row model is the
 * reader place's to hold, as a session (DiffPane's `RowModelHold`).
 */
export const PlaceRow = (props: ComponentPropsWithoutRef<"tr">): ReactNode => {
  const ref = useRef<HTMLTableRowElement>(null);
  usePlaceBlock(ref, { kind: "block" });
  return createElement("tr", { ...props, ref });
};

/**
 * A `div` that is a block of its own: one part of a document that changes
 * height on its own (the Conversation pane's description, artifacts card,
 * each comment and timeline event, the reply box). Its arrival, resize and
 * departure wholly above the reader are corrected like any other block's.
 */
export const PlaceDiv = (props: ComponentPropsWithoutRef<"div">): ReactNode => {
  const ref = useRef<HTMLDivElement>(null);
  usePlaceBlock(ref, { kind: "block" });
  return createElement("div", { ...props, ref });
};

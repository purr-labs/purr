import { useEffect, useRef, type ReactNode, type RefObject } from "react";
import { css, cva } from "styled-system/css";

import { closedDetailsAround, firstPassing, type MatchRanges } from "../lib/paneFind.ts";

// The marks on found text, the current match's outline, and that of a place gone to that shows no
// match, drawn over text whose DOM must not change. Not CSS custom highlights: macOS WebKit (the
// desktop app) mispaints them. The layer is a zero-height sibling right after the searched root in
// the same scroller, so the boxes scroll with the text and a watcher of the root's DOM never sees
// them. Positions are written to the boxes, never held in React state.
//
// Measuring a range costs as much as its text node is long, so only the marks about to be seen are
// measured and drawn. An IntersectionObserver says which elements with matches those are in,
// whatever the layout (table cells, nested scrollers, closed details). Within one long element (a
// whole source in one `<pre>`) the matches follow each other down the page: a binary search finds
// the ones around the pane's visible part, again as it scrolls on.

const layerClass = css({
  position: "relative",
  flex: "none",
  height: "[0]",
  pointerEvents: "none",
  // Or the browser could hold the reader's place by a box this moves.
  overflowAnchor: "none",
});

const boxRecipe = cva({
  base: { position: "absolute", top: "0", left: "0", borderRadius: "2xs" },
  variants: {
    kind: {
      match: {
        // Translucent: a blend mode would keep the opaque fill off the glyphs, but WebKitGTK
        // doesn't blend inside a scroller, and there the fill hides the text.
        background: "find.matchTint",
        boxShadow: "[inset 0 -2px 0 {colors.accent}]",
      },
      // Over the match's own box. No `find.current` fill: that one needs the text recoloured.
      current: {
        outlineWidth: "1px",
        outlineStyle: "solid",
        outlineColor: "accent",
      },
      // A whole block, as an item of the Conversation is marked.
      place: {
        borderRadius: "card",
        outlineWidth: "1px",
        outlineStyle: "solid",
        outlineColor: "accent",
      },
    },
  },
});

interface Box {
  readonly left: number;
  readonly top: number;
  readonly right: number;
  readonly bottom: number;
}

const intersect = (a: Box, b: Box): Box => ({
  left: Math.max(a.left, b.left),
  top: Math.max(a.top, b.top),
  right: Math.min(a.right, b.right),
  bottom: Math.min(a.bottom, b.bottom),
});

/**
 * One box per line of text. A range's rects hold one per text node and one more per element
 * wholly inside, so a match across bold or inline code would be drawn as several.
 */
const lineBoxes = (rects: Iterable<Box>): Box[] => {
  const lines: Box[] = [];
  for (const { left, top, right, bottom } of rects) {
    if (right <= left || bottom <= top) continue;
    const line = lines.at(-1);
    const overlap = line ? Math.min(line.bottom, bottom) - Math.max(line.top, top) : 0;
    const sameLine = line && overlap > Math.min(line.bottom - line.top, bottom - top) / 2;
    if (sameLine && left <= line.right + 1 && right >= line.left - 1) {
      lines[lines.length - 1] = {
        left: Math.min(line.left, left),
        top: Math.min(line.top, top),
        right: Math.max(line.right, right),
        bottom: Math.max(line.bottom, bottom),
      };
    } else lines.push({ left, top, right, bottom });
  }
  return lines;
};

/** The part of the screen `element` and the scrollers around it, inside `root`, leave visible. */
const visibleArea = (
  element: Element | null,
  root: Element,
  known: Map<Element, Box | null>,
): Box | null => {
  if (!element || element === root) return null;
  const seen = known.get(element);
  if (seen !== undefined) return seen;
  let area = visibleArea(element.parentElement, root, known);
  const { overflowX, overflowY } = getComputedStyle(element);
  // jsdom answers "" for a property nothing sets.
  if ((overflowX || "visible") !== "visible" || (overflowY || "visible") !== "visible") {
    const rect = element.getBoundingClientRect();
    const left = rect.left + element.clientLeft;
    const top = rect.top + element.clientTop;
    const own = {
      left,
      top,
      right: left + element.clientWidth,
      bottom: top + element.clientHeight,
    };
    area = area ? intersect(area, own) : own;
  }
  known.set(element, area);
  return area;
};

/** How far outside the pane marks are drawn, in heights of the pane. */
const MARGIN = 0.5;

/** An element with more matches of its own than this is drawn in part. */
const LONG = 200;

/** The scroller `element` is in; null when the page itself scrolls. */
const scrollerOf = (element: Element): Element | null => {
  for (let around = element.parentElement; around; around = around.parentElement) {
    if (/auto|scroll/.test(getComputedStyle(around).overflowY)) return around;
  }
  return null;
};

type AskedRange = NonNullable<MatchRanges["marked"]>;

interface Mark<R extends Range | AskedRange = Range | AskedRange> {
  readonly kind: "match" | "current" | "place";
  /** What it is drawn over; a place is asked for each time. */
  readonly range: R;
  readonly boxes: HTMLElement[];
}

const rangeOf = ({ range }: Mark): Range | null => (typeof range === "function" ? range() : range);

/** Draws marks into `layer` over ranges in `root`, and keeps them there as the layout changes. */
const createMarks = (
  layer: HTMLElement,
  root: Element,
): { show: (ranges: MatchRanges) => void; dispose: () => void } => {
  let shown: MatchRanges = { all: [], current: null };
  let matches: Mark<Range>[] = [];
  let current: Mark[] = [];
  let place: Mark[] = [];
  /** The matches by the innermost element that holds all their text, and which of those are in view. */
  let byElement = new Map<Element, Mark<Range>[]>();
  const inView = new Set<Element>();
  /** The matches drawn; the current one's outline and a place always are. */
  let drawn = new Set<Mark>();
  const everyMark = (): Mark[] => [...drawn, ...current, ...place];
  const stale = new Set<Mark>();
  /** Whether what is drawn has to be chosen again. */
  let choose = false;
  let frame = 0;
  /** Where the pane was scrolled to when they were chosen, and its height then. */
  let chosenAt = 0;
  let paneHeight = 0;
  let hasLong = false;

  const scroller = scrollerOf(layer);
  // jsdom has none: every match is drawn there.
  const views =
    typeof IntersectionObserver === "undefined"
      ? null
      : new IntersectionObserver(
          (entries) => {
            for (const { target, isIntersecting } of entries) {
              if (isIntersecting) inView.add(target);
              else inView.delete(target);
            }
            choose = true;
            placeBoxes();
          },
          { root: scroller, rootMargin: `${MARGIN * 100}% 0px` },
        );

  /** The matches of one element that are around the pane's visible part. */
  const around = (marks: readonly Mark<Range>[], pane: DOMRect): Mark<Range>[] => {
    const box = (i: number): DOMRect => marks[i]!.range.getBoundingClientRect();
    const margin = pane.height * MARGIN;
    const from = firstPassing(marks.length, (i) => box(i).bottom > pane.top - margin);
    const count = firstPassing(
      marks.length - from,
      (i) => box(from + i).top >= pane.bottom + margin,
    );
    return marks.slice(from, from + count);
  };
  const chosen = (): Set<Mark> => {
    if (!views) return new Set(matches);
    const pane = scroller?.getBoundingClientRect();
    return new Set(
      [...inView].flatMap((element) => {
        const marks = byElement.get(element) ?? [];
        return pane && marks.length > LONG ? around(marks, pane) : marks;
      }),
    );
  };

  /** Every read, then every write. */
  const placeBoxes = (): void => {
    cancelAnimationFrame(frame);
    frame = 0;
    if (stale.size === 0 && !choose) return;
    let gone: Mark[] = [];
    if (choose) {
      choose = false;
      const before = drawn;
      drawn = chosen();
      gone = [...before].filter((mark) => !drawn.has(mark));
      for (const mark of gone) stale.delete(mark);
      for (const mark of drawn) if (!before.has(mark)) stale.add(mark);
      chosenAt = scroller?.scrollTop ?? 0;
      paneHeight = scroller?.clientHeight ?? 0;
    }
    const origin = layer.getBoundingClientRect();
    const areas = new Map<Element, Box | null>();
    const placed = [...stale].map((mark) => {
      const range = rangeOf(mark);
      if (!range) return { mark, lines: [] };
      const area = visibleArea(range.startContainer.parentElement, root, areas);
      const collapsed = closedDetailsAround(range.startContainer, root).length > 0;
      const lines = collapsed
        ? []
        : lineBoxes(
            mark.kind === "place" ? [range.getBoundingClientRect()] : range.getClientRects(),
          );
      const visible = area ? lines.map((line) => intersect(line, area)) : lines;
      return {
        mark,
        lines: visible.filter((line) => line.right > line.left && line.bottom > line.top),
      };
    });
    stale.clear();
    for (const mark of gone) for (const box of mark.boxes.splice(0)) box.remove();
    for (const { mark, lines } of placed) {
      while (mark.boxes.length > lines.length) mark.boxes.pop()!.remove();
      lines.forEach((line, i) => {
        let box = mark.boxes[i];
        if (!box) {
          box = document.createElement("div");
          box.className = boxRecipe({ kind: mark.kind });
          box.dataset.match = mark.kind;
          mark.boxes.push(box);
          layer.append(box);
        }
        box.style.transform = `translate(${line.left - origin.left}px, ${line.top - origin.top}px)`;
        box.style.width = `${line.right - line.left}px`;
        box.style.height = `${line.bottom - line.top}px`;
      });
    }
  };
  const placeOnFrame = (): void => {
    if (frame === 0) frame = requestAnimationFrame(placeBoxes);
  };

  // Its callback runs in the frame, after layout and before paint: the boxes never lag a resize.
  const resizes = new ResizeObserver(() => {
    choose = true;
    for (const mark of everyMark()) stale.add(mark);
    placeBoxes();
  });
  /** Watches afresh, which reports once at once: that report places the marks. */
  const observeSizes = (): void => {
    resizes.disconnect();
    resizes.observe(root);
    // The root can be stretched to its pane: then its content grows and it doesn't.
    for (const child of root.children) resizes.observe(child);
    // A taller pane shows more of a text that keeps its size.
    if (scroller) resizes.observe(scroller);
  };

  const children = new MutationObserver(observeSizes);
  children.observe(root, { childList: true });

  // Scroll events don't bubble; tables and code blocks inside the root scroll on their own.
  const onScroll = ({ target }: Event): void => {
    if (!(target instanceof Element)) return;
    for (const mark of everyMark()) {
      if (target.contains(rangeOf(mark)?.startContainer ?? null)) stale.add(mark);
    }
    if (hasLong) choose = true;
    if (stale.size > 0 || choose) placeOnFrame();
  };
  root.addEventListener("scroll", onScroll, { capture: true, passive: true });

  // Drawn boxes scroll with the text: only what is drawn of a long element runs out.
  const onPaneScroll = (): void => {
    if (!hasLong || Math.abs(scroller!.scrollTop - chosenAt) < (paneHeight * MARGIN) / 2) return;
    choose = true;
    placeOnFrame();
  };
  scroller?.addEventListener("scroll", onPaneScroll, { passive: true });

  /** Groups the matches, and watches the elements they are in. */
  const group = (): void => {
    const old = byElement;
    byElement = new Map();
    for (const mark of matches) {
      const { commonAncestorContainer: holder } = mark.range;
      const element = holder instanceof Element ? holder : (holder.parentElement ?? root);
      const marks = byElement.get(element);
      if (marks) marks.push(mark);
      else byElement.set(element, [mark]);
    }
    for (const element of old.keys()) {
      if (byElement.has(element)) continue;
      views?.unobserve(element);
      inView.delete(element);
    }
    for (const element of byElement.keys()) if (!old.has(element)) views?.observe(element);
    hasLong = views !== null && [...byElement.values()].some((marks) => marks.length > LONG);
    choose = true;
  };

  const replace = <R extends Range | AskedRange>(
    old: readonly Mark<R>[],
    kind: Mark["kind"],
    ranges: readonly R[],
  ): Mark<R>[] => {
    const gone = new Map(old.map((mark) => [mark.range, mark]));
    const marks = ranges.map((range): Mark<R> => {
      const kept = gone.get(range);
      gone.delete(range);
      return kept ?? { kind, range, boxes: [] };
    });
    for (const mark of gone.values()) {
      stale.delete(mark);
      drawn.delete(mark);
      for (const box of mark.boxes) box.remove();
    }
    return marks;
  };

  return {
    show: (next) => {
      if (next.all !== shown.all) {
        matches = replace(matches, "match", next.all);
        group();
        for (const mark of drawn) stale.add(mark);
      }
      if (next.current !== shown.current) {
        current = replace(current, "current", next.current ? [next.current] : []);
        for (const mark of current) stale.add(mark);
      }
      if (next.marked !== shown.marked) {
        place = replace(place, "place", next.marked ? [next.marked] : []);
        for (const mark of place) stale.add(mark);
      }
      if (next.all !== shown.all) observeSizes();
      else placeOnFrame();
      shown = next;
    },
    dispose: () => {
      cancelAnimationFrame(frame);
      resizes.disconnect();
      children.disconnect();
      views?.disconnect();
      scroller?.removeEventListener("scroll", onPaneScroll);
      root.removeEventListener("scroll", onScroll, { capture: true });
      layer.replaceChildren();
    },
  };
};

/**
 * The marks on found text. Render it right after `root`, inside the same scroller. With no
 * ranges it renders and watches nothing.
 */
export const MatchOverlay = ({
  root,
  ranges,
}: {
  root: RefObject<Element | null>;
  ranges: MatchRanges;
}): ReactNode => {
  const layerRef = useRef<HTMLDivElement>(null);
  const marksRef = useRef<ReturnType<typeof createMarks> | null>(null);
  const shown = ranges.all.length > 0 || Boolean(ranges.marked);
  useEffect(() => {
    if (!shown || !layerRef.current || !root.current) return undefined;
    const marks = createMarks(layerRef.current, root.current);
    marksRef.current = marks;
    return () => {
      marks.dispose();
      marksRef.current = null;
    };
  }, [root, shown]);
  useEffect(() => marksRef.current?.show(ranges), [ranges, shown]);
  return shown ? (
    <div ref={layerRef} data-match-overlay="" aria-hidden="true" className={layerClass} />
  ) : null;
};

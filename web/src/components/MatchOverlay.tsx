import { useEffect, useRef, type ReactNode, type RefObject } from "react";
import { css, cva } from "styled-system/css";

import { closedDetailsAround, type MatchRanges } from "../lib/paneFind.ts";

// The marks on found text, the current match's outline, and that of a place gone to that shows no
// match, drawn over text whose DOM must not change. Not CSS custom highlights: macOS WebKit (the
// desktop app) mispaints them. The layer is a zero-height sibling right after the searched root in
// the same scroller, so the boxes scroll with the text and a watcher of the root's DOM never sees
// them. Positions are written to the boxes, never held in React state.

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

type AskedRange = NonNullable<MatchRanges["marked"]>;

interface Mark {
  readonly kind: "match" | "current" | "place";
  /** What it is drawn over; a place is asked for each time. */
  readonly range: Range | AskedRange;
  readonly boxes: HTMLElement[];
}

const rangeOf = ({ range }: Mark): Range | null => (typeof range === "function" ? range() : range);

/** Draws marks into `layer` over ranges in `root`, and keeps them there as the layout changes. */
const createMarks = (
  layer: HTMLElement,
  root: Element,
): { show: (ranges: MatchRanges) => void; dispose: () => void } => {
  let shown: MatchRanges = { all: [], current: null };
  let matches: Mark[] = [];
  let current: Mark[] = [];
  let place: Mark[] = [];
  const everyMark = (): Mark[] => [...matches, ...current, ...place];
  const stale = new Set<Mark>();
  let frame = 0;

  /** Every read, then every write. */
  const placeBoxes = (): void => {
    cancelAnimationFrame(frame);
    frame = 0;
    if (stale.size === 0) return;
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
    for (const mark of everyMark()) stale.add(mark);
    placeBoxes();
  });
  /** Watches afresh, which reports once at once: that report places the marks. */
  const observeSizes = (): void => {
    resizes.disconnect();
    resizes.observe(root);
    // The root can be stretched to its pane: then its content grows and it doesn't.
    for (const child of root.children) resizes.observe(child);
  };

  const children = new MutationObserver(observeSizes);
  children.observe(root, { childList: true });

  // Scroll events don't bubble; tables and code blocks inside the root scroll on their own.
  const onScroll = ({ target }: Event): void => {
    if (!(target instanceof Element)) return;
    for (const mark of everyMark()) {
      if (target.contains(rangeOf(mark)?.startContainer ?? null)) stale.add(mark);
    }
    if (stale.size > 0) placeOnFrame();
  };
  root.addEventListener("scroll", onScroll, { capture: true, passive: true });

  const replace = (
    old: readonly Mark[],
    kind: Mark["kind"],
    ranges: readonly Mark["range"][],
  ): Mark[] => {
    const gone = new Map(old.map((mark) => [mark.range, mark]));
    const marks = ranges.map((range): Mark => {
      const kept = gone.get(range);
      gone.delete(range);
      return kept ?? { kind, range, boxes: [] };
    });
    for (const mark of gone.values()) {
      stale.delete(mark);
      for (const box of mark.boxes) box.remove();
    }
    for (const mark of marks) stale.add(mark);
    return marks;
  };

  return {
    show: (next) => {
      if (next.all !== shown.all) matches = replace(matches, "match", next.all);
      if (next.current !== shown.current) {
        current = replace(current, "current", next.current ? [next.current] : []);
      }
      if (next.marked !== shown.marked) {
        place = replace(place, "place", next.marked ? [next.marked] : []);
      }
      if (next.all !== shown.all) observeSizes();
      else placeOnFrame();
      shown = next;
    },
    dispose: () => {
      cancelAnimationFrame(frame);
      resizes.disconnect();
      children.disconnect();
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

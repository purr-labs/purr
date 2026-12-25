// Find in a pane of prose (the Conversation, an open artifact): matches in the text as displayed,
// across bold, links and inline code, within one block at a time. The code find
// (findController.ts) reads diff rows it holds as data; rendered prose has no such rows, so this
// one reads the DOM, and never writes to it: `MatchOverlay` draws the marks over the text.
//
// Each pane has its own instance (conversationFind.ts, artifactFind.ts), which says what is
// searched, and its host says where a place in it is.
//
// Search and drafts go to a place in a pane through it too (`reveal`): a reveal waits for the
// pane, then opens the bar on the match there, or marks a place that shows none.
//
// While the bar is closed and no reveal is under way nothing here watches, reads or listens.
import { flushSync } from "react-dom";
import { plainQuery, querySpecKey, type MatchSpan, type SearchQuerySpec } from "@purr/search-query";

import { beginNav, endNav, isCurrent, type NavTx } from "../navTransaction.ts";
import { useUi } from "../store.ts";
import { isPaneScrollKey } from "./readerPlace.ts";
import { matchTexts, TextMatchError, type TextMatches } from "./textMatch.ts";

/* ------------------------------------------------------------ displayed text */

export interface DisplayedBlock {
  /** The pane's item holding it, by its name in the pane. */
  readonly item: string;
  readonly text: string;
  range(span: MatchSpan): Range;
}

/** Elements whose start and end break a line of text. `img` is a block in rendered markdown. */
const BLOCK_TAGS: ReadonlySet<string> = new Set(
  (
    "P LI H1 H2 H3 H4 H5 H6 TD TH PRE BLOCKQUOTE SUMMARY FIGCAPTION DT DD " +
    "DIV HEADER FOOTER SECTION ARTICLE DETAILS FIGURE UL OL DL TABLE THEAD TBODY TFOOT TR HR IMG"
  ).split(" "),
);

/** Not displayed as text, or an open editor. */
const NEVER_READ =
  "textarea, input, select, svg, style, script, template, [contenteditable], " +
  "[data-md-editor], [data-overview-description-editor], [hidden]:not([data-find-collapsed])";

/** Controls and decoration: only what is marked `data-find-text` inside them is read. */
const READ_IF_MARKED = 'button, [aria-hidden="true"]';

/** Its child elements are laid out apart (a flex row), so their texts are separate words. */
const PARTS_APART = "[data-find-parts]";

/** Asks a collapsed `data-find-collapsed` list to expand before the event returns. */
export const FIND_EXPAND_EVENT = "purr:find-expand";

/** Consecutive characters of a block's text that are consecutive in one text node. */
interface Piece {
  /** Its first character's position in the block's text. */
  readonly at: number;
  readonly node: Text;
  readonly offset: number;
  /** Source characters per character: 0 for a space that is only in the layout. */
  readonly width: 0 | 1;
}

const pieceAt = (pieces: readonly Piece[], position: number): Piece => {
  let low = 0;
  let high = pieces.length - 1;
  while (low < high) {
    const middle = Math.ceil((low + high) / 2);
    if (pieces[middle]!.at <= position) low = middle;
    else high = middle - 1;
  }
  return pieces[low]!;
};

const makeBlock = (item: string, text: string, pieces: readonly Piece[]): DisplayedBlock => ({
  item,
  text,
  range: ({ start, end }) => {
    const first = pieceAt(pieces, start);
    const last = pieceAt(pieces, end - 1);
    const range = first.node.ownerDocument.createRange();
    range.setStart(first.node, first.offset + (start - first.at) * first.width);
    range.setEnd(last.node, last.offset + (end - last.at) * last.width);
    return range;
  },
});

/**
 * Reads one item's blocks. Recursive rather than a `TreeWalker`: a walker doesn't say when it
 * leaves an element, and the text after a nested list is not part of the text before it.
 */
const readItem = (root: Element, item: string, byLine: boolean, blocks: DisplayedBlock[]): void => {
  let text = "";
  let pieces: Piece[] = [];
  let space: Omit<Piece, "at"> | null = null;
  let previous: Text | null = null;

  const endBlock = (): void => {
    if (text.trim() !== "") blocks.push(makeBlock(item, text, pieces));
    text = "";
    pieces = [];
    space = null;
    previous = null;
  };
  /** A gap the layout shows where the source may have no whitespace. */
  const separate = (): void => {
    if (previous) space ??= { node: previous, offset: previous.length, width: 0 };
  };
  const add = (node: Text, offset: number, characters: string): void => {
    if (space && text !== "") {
      pieces.push({ at: text.length, ...space });
      text += " ";
    }
    space = null;
    pieces.push({ at: text.length, node, offset, width: 1 });
    text += characters;
  };
  const readText = (node: Text, preformatted: boolean): void => {
    if (preformatted && byLine) {
      let at = 0;
      for (const [index, line] of node.data.split("\n").entries()) {
        if (index > 0) endBlock();
        const end = at + line.length;
        const shown = end < node.length && line.endsWith("\r") ? line.slice(0, -1) : line;
        if (shown !== "") add(node, at, shown);
        at = end + 1;
      }
    } else if (preformatted) {
      if (node.length > 0) add(node, 0, node.data);
    } else {
      // Not `\s`: a no-break space doesn't collapse. A single space inside a run stays in it.
      for (const run of node.data.matchAll(/[ \t\n\r\f]+|[^ \t\n\r\f]+(?: [^ \t\n\r\f]+)*/g)) {
        if (/^[ \t\n\r\f]/.test(run[0])) space ??= { node, offset: run.index, width: 1 };
        else add(node, run.index, run[0]);
      }
    }
    previous = node;
  };
  const readChildren = (parent: Element, preformatted: boolean): void => {
    const apart = parent.matches(PARTS_APART);
    for (let child = parent.firstChild; child; child = child.nextSibling) {
      if (child instanceof Text) readText(child, preformatted);
      else if (child instanceof Element) {
        if (apart) separate();
        readElement(child, preformatted);
        if (apart) separate();
      }
    }
  };
  const readElement = (element: Element, preformatted: boolean): void => {
    if (element.matches(NEVER_READ)) {
      separate();
    } else if (element.matches(READ_IF_MARKED)) {
      separate();
      for (const marked of element.querySelectorAll("[data-find-text]")) {
        readChildren(marked, preformatted);
      }
      separate();
    } else if (element.tagName === "BR") {
      if (byLine) endBlock();
      else separate();
    } else if (BLOCK_TAGS.has(element.tagName)) {
      endBlock();
      readChildren(element, preformatted || element.tagName === "PRE");
      endBlock();
    } else {
      readChildren(element, preformatted);
    }
  };

  readChildren(root, root.closest("pre") !== null);
  endBlock();
};

/**
 * Displayed text blocks under `root`, the pane's `item`, in document order. No layout reads.
 * `byLine` makes each line of code, and each line a `<br>` ends, a block of its own, as search
 * reads a source.
 */
export const displayedBlocks = (
  root: Element,
  item: string,
  { byLine = false }: { byLine?: boolean } = {},
): DisplayedBlock[] => {
  const blocks: DisplayedBlock[] = [];
  readItem(root, item, byLine, blocks);
  return blocks;
};

/* ---------------------------------------------------------------- controller */

export interface PaneMatch {
  readonly item: string;
  /** Its block's position among the displayed blocks. */
  readonly block: number;
  readonly span: MatchSpan;
}

export interface MatchRanges {
  readonly all: readonly Range[];
  readonly current: Range | null;
  /** A place to outline that shows no match. Asked each time: the page may be rebuilt under it. */
  readonly marked?: (() => Range | null) | null;
}

/** A place a reveal goes to: `to`, in the content named `id`. */
export interface Destination<To> {
  readonly id: string;
  readonly to: To;
}

export interface PaneFindSnapshot<To = unknown> {
  open: boolean;
  query: SearchQuerySpec;
  /** The query the matches answer; a regex can take a while to. Null with none answered. */
  answered: SearchQuerySpec | null;
  matches: readonly PaneMatch[];
  /** The current match's position in `matches`; -1 with none. */
  current: number;
  timedOut: boolean;
  failed: boolean;
  /** There are more than `MAX_FIND_MATCHES`: `matches` holds the first, and the one gone to. */
  capped: boolean;
  /** Goes up each time the bar should take the focus; 0 while a reveal opened it, which leaves it. */
  focusSeq: number;
  /** The item a reveal went to that shows no match, for a moment after. */
  marked: string | null;
  /** Where the reveal under way goes; null with none. */
  destination: Destination<To> | null;
}

export interface RevealRequest<To> extends Destination<To> {
  /** The PR it was asked on. */
  readonly locator: string;
  /** What the bar opens with; null only scrolls to the place. */
  readonly spec: SearchQuerySpec | null;
  /** Told when it is given up before it went there: takes back what was asked for it elsewhere. */
  readonly cancelled?: () => void;
}

/** Where a destination is in the text as displayed. */
export interface Landing {
  /** Where the match to go to starts: a block's position, and a character of it. */
  readonly match: { readonly block: number; readonly start: number } | null;
  /** Where typing in the bar then searches from. */
  readonly origin: Range | null;
  /** The place itself, for when no match is there. Asked again if the page is rebuilt. */
  readonly around: () => Range | null;
  /** The item to mark then; null marks `around`. */
  readonly item: string | null;
}

/** The content a pane shows. */
export interface FindHost<To> {
  /** Names the content: a reveal for another one waits. */
  readonly id: string;
  /** What is searched. */
  readonly root: Element;
  readonly scroller: HTMLElement;
  /** The top of what the pane shows, on the screen: below what covers it. */
  readonly top: () => number;
  /** Scrolls to a match, or to a place that shows none, which `again` finds in a rebuilt page. */
  readonly reveal: (range: Range, again?: () => Range | null) => void;
  /** The find is closed or left: stops what `reveal` still does to keep its place in view. */
  readonly release?: () => void;
  /** Finds a place; null when it is gone. `found` is null when matching failed or wasn't asked. */
  readonly locate: (
    to: To,
    blocks: readonly DisplayedBlock[],
    found: TextMatches | null,
  ) => Landing | null;
}

export interface PaneFindOptions {
  /** The searched text under a root. */
  readonly blocks: (root: Element) => DisplayedBlock[];
  /** Whether a mutation can change that text. */
  readonly touches: (record: MutationRecord) => boolean;
  /** Says that the place a reveal went to is gone. */
  readonly gone?: () => void;
  /** Whether a reveal to a place without a match still opens the bar when there are others. */
  readonly opensOnOthers: boolean;
}

export interface PaneFind<To> {
  getSnapshot: () => PaneFindSnapshot<To>;
  /** Where the snapshot's matches are now, for `MatchOverlay`. */
  ranges: () => MatchRanges;
  subscribe: (listener: () => void) => () => void;
  open: () => void;
  typed: (query: SearchQuerySpec) => void;
  next: () => void;
  prev: () => void;
  close: () => void;
  /** Gives up the reveal under way, if any. */
  cancelReveal: () => void;
  /** The reader went elsewhere: no reveal, mark or bar is left. */
  leave: () => void;
  /**
   * Goes to a place in the pane, once the pane shows its content and has its place back. A
   * navigation like any other: a later one, or the reader scrolling the pane, cancels it. It
   * never moves the focus.
   */
  reveal: (request: RevealRequest<To>) => void;
  /** Searches what `host` shows. Returns the detach. */
  attach: (host: FindHost<To>) => () => void;
}

interface Reveal<To> {
  readonly request: RevealRequest<To>;
  readonly tx: NavTx;
  /** Opening the bar changed the text, which is read once more: once, so that it always ends. */
  readonly again?: true;
}

const NO_RANGES: MatchRanges = { all: [], current: null };
const NO_MATCHES = {
  answered: null,
  matches: [],
  current: -1,
  timedOut: false,
  failed: false,
  capped: false,
};

/** The most matches found in a pane: each is a range in its text, and boxes over it. */
export const MAX_FIND_MATCHES = 10_000;

/** Which match is current, in terms that survive other items coming and going. */
interface MatchPlace {
  readonly index: number;
  readonly item: string;
  readonly blockInItem: number;
  readonly start: number;
  readonly nthInItem: number;
}

const blockInItem = (blocks: readonly DisplayedBlock[], { item, block }: PaneMatch): number => {
  let first = block;
  while (first > 0 && blocks[first - 1]!.item === item) first--;
  return block - first;
};

const placeOf = (
  blocks: readonly DisplayedBlock[],
  matches: readonly PaneMatch[],
  index: number,
): MatchPlace | null => {
  const match = matches[index];
  if (!match) return null;
  let first = index;
  while (first > 0 && matches[first - 1]!.item === match.item) first--;
  return {
    index,
    item: match.item,
    blockInItem: blockInItem(blocks, match),
    start: match.span.start,
    nthInItem: index - first,
  };
};

/** The same match among new ones, or the nearest left to it; -1 with none. */
const indexOfPlace = (
  blocks: readonly DisplayedBlock[],
  matches: readonly PaneMatch[],
  place: MatchPlace,
): number => {
  const first = matches.findIndex((match) => match.item === place.item);
  if (first === -1) return Math.min(place.index, matches.length - 1);
  const block = matches[first]!.block - blockInItem(blocks, matches[first]!) + place.blockInItem;
  let end = first;
  for (; end < matches.length && matches[end]!.item === place.item; end++) {
    if (matches[end]!.block === block && matches[end]!.span.start === place.start) return end;
  }
  return Math.min(first + place.nthInItem, end - 1);
};

/** The position among all matches of the one starting at `match`; -1 when nothing matches there. */
const indexOfMatch = (found: TextMatches, match: Landing["match"]): number => {
  const inBlock = match
    ? (found.spans[match.block]?.findIndex(({ start }) => start === match.start) ?? -1)
    : -1;
  if (!match || inBlock === -1) return -1;
  let before = 0;
  for (let block = 0; block < match.block; block++) before += found.spans[block]!.length;
  return before + inBlock;
};

/** `found`, and the first match of `more`, whose first text is `found`'s at `from`. */
const withFirst = (found: TextMatches, more: TextMatches, from: number): TextMatches => {
  const at = more.spans.findIndex((spans) => spans.length > 0);
  if (at === -1) return found;
  const spans = [...found.spans];
  spans[from + at] = [...spans[from + at]!, more.spans[at]![0]!];
  return { ...found, spans };
};

/** The first index below `length` that passes, where every later one does too; `length` with none. */
export const firstPassing = (length: number, passes: (index: number) => boolean): number => {
  let low = 0;
  let high = length;
  while (low < high) {
    const middle = Math.floor((low + high) / 2);
    if (passes(middle)) high = middle;
    else low = middle + 1;
  }
  return low;
};

/**
 * The closed `<details>` hiding `node`, innermost first: one whose own summary holds it shows
 * it. Asked of the DOM, since Chrome gives hidden text rects, where the next content is.
 */
export const closedDetailsAround = (node: Node, root: Element): HTMLDetailsElement[] => {
  const closed: HTMLDetailsElement[] = [];
  // From the text itself: it can sit in the details with no element of its own.
  let inside: Node | null = node;
  while (inside && inside !== root) {
    const around: Element | null = inside.parentElement;
    if (
      around instanceof HTMLDetailsElement &&
      !around.open &&
      inside !== around.querySelector(":scope > summary")
    ) {
      closed.push(around);
    }
    inside = around;
  }
  return closed;
};

/** The bottom of a block, or of what is shown in its place while it is collapsed. */
const shownBottom = (block: DisplayedBlock, root: Element): number => {
  const range = block.range({ start: 0, end: block.text.length });
  const details = closedDetailsAround(range.startContainer, root).at(-1);
  if (details) return details.getBoundingClientRect().bottom;
  if (range.getClientRects().length > 0) return range.getBoundingClientRect().bottom;
  let element = range.startContainer.parentElement;
  while (element && element !== root && element.getClientRects().length === 0) {
    element = element.parentElement;
  }
  return element?.getBoundingClientRect().bottom ?? 0;
};

/** The start of the block at `top`, the pane's on the screen, or of the first with none there. */
const topOfPane = (blocks: readonly DisplayedBlock[], root: Element, top: number): Range | null => {
  const at = firstPassing(blocks.length, (i) => shownBottom(blocks[i]!, root) > top);
  const block = blocks[at] ?? blocks[0];
  return block?.range({ start: 0, end: block.text.length }) ?? null;
};

/** The first match starting at or after `origin`, or the first of all; -1 with none. */
const firstFrom = (origin: Range | null, all: readonly Range[]): number => {
  if (all.length === 0) return -1;
  if (!origin) return 0;
  const at = firstPassing(
    all.length,
    (i) => all[i]!.compareBoundaryPoints(Range.START_TO_START, origin) >= 0,
  );
  return at === all.length ? 0 : at;
};

/** `found`, with the old range wherever one covers the same text, so that its mark is kept. */
const reuseRanges = (old: readonly Range[], found: readonly Range[]): Range[] => {
  const known = new Map<Node, Map<number, Range>>();
  for (const range of old) {
    let inNode = known.get(range.startContainer);
    if (!inNode) known.set(range.startContainer, (inNode = new Map()));
    inNode.set(range.startOffset, range);
  }
  return found.map((range) => {
    const same = known.get(range.startContainer)?.get(range.startOffset);
    return same?.endContainer === range.endContainer && same.endOffset === range.endOffset
      ? same
      : range;
  });
};

/** Opens whatever collapsed content holds `range`. */
export const uncollapse = ({ startContainer }: Range, root: Element): void => {
  for (const details of closedDetailsAround(startContainer, root)) details.open = true;
  startContainer.parentElement
    ?.closest("[data-find-collapsed][hidden]")
    ?.dispatchEvent(new CustomEvent(FIND_EXPAND_EVENT, { bubbles: true }));
};

/** How long a place without a match stays marked: as long as the line a jump lands on. */
const MARK_MS = 1500;

/** How soon after the reader's input a scroll of the pane is theirs: a few slow frames. */
const SCROLL_AFTER_INPUT_MS = 250;

/**
 * Calls `listener` at each input of the reader's that scrolls `scroller`, before it scrolls: one
 * to the pane's text or its scrollbar, not to a control in it.
 */
export const onScrollInput = (
  scroller: HTMLElement,
  listener: () => void,
  signal: AbortSignal,
): void => {
  const options = { passive: true, signal };
  scroller.addEventListener("wheel", ({ deltaY }) => deltaY !== 0 && listener(), options);
  scroller.addEventListener("touchmove", listener, options);
  // A press on the scroller itself can be on its scrollbar; one on the bar or the text can't.
  scroller.addEventListener(
    "pointerdown",
    ({ target }) => target === scroller && listener(),
    options,
  );
  scroller.addEventListener(
    "keydown",
    ({ key, target }) => {
      if (isPaneScrollKey(key, target instanceof HTMLElement ? target : null)) listener();
    },
    options,
  );
};

export const createPaneFind = <To>(options: PaneFindOptions): PaneFind<To> => {
  let snapshot: PaneFindSnapshot<To> = {
    open: false,
    query: plainQuery(""),
    focusSeq: 0,
    marked: null,
    destination: null,
    ...NO_MATCHES,
  };
  let ranges = NO_RANGES;
  const listeners = new Set<() => void>();

  let host: FindHost<To> | null = null;
  let observer: MutationObserver | null = null;
  /** The displayed text, kept until the DOM changes: a keystroke only matches again. */
  let blocks: readonly DisplayedBlock[] | null = null;
  /** The blocks the snapshot's matches are in. */
  let matched: readonly DisplayedBlock[] = [];
  let place: MatchPlace | null = null;
  let frame = 0;
  let run: AbortController | null = null;
  /**
   * What the awaited answer to a typed query does: goes to its first match, or only counts and
   * marks, for a reader who scrolled meanwhile. Null with none awaited.
   */
  let awaited: "go" | "stay" | null = null;
  /**
   * Where typing searches from: the top of the pane when the search began, or the match last
   * stepped to. Null once the reader scrolls: the next search begins at what they see then.
   */
  let origin: Range | null = null;
  /** When the reader last gave input that scrolls the pane; a reveal since then takes it back. */
  let scrollInputAt = Number.NEGATIVE_INFINITY;
  let listening: AbortController | null = null;
  /** The reveal under way, and the navigation it is: nothing else says whether it still holds. */
  let revealing: Reveal<To> | null = null;
  let markTimer: ReturnType<typeof setTimeout> | undefined;

  const publish = (patch: Partial<PaneFindSnapshot<To>>, nextRanges = ranges): void => {
    snapshot = { ...snapshot, ...patch };
    ranges = nextRanges;
    listeners.forEach((listener) => listener());
  };

  /** Marks an item by its name, or a place in one, for a moment. Null unmarks. */
  const mark = (what: string | (() => Range | null) | null): void => {
    clearTimeout(markTimer);
    const item = typeof what === "string" ? what : null;
    const marked = typeof what === "function" ? what : null;
    if (item !== snapshot.marked || marked !== (ranges.marked ?? null)) {
      publish(
        { marked: item },
        marked === (ranges.marked ?? null) ? ranges : { ...ranges, marked },
      );
    }
    if (what !== null) markTimer = setTimeout(() => mark(null), MARK_MS);
  };

  /** The reveal under way, if what the pane shows is what it goes to. */
  const revealHere = (): Reveal<To> | null =>
    revealing && host?.id === revealing.request.id ? revealing : null;

  const matchOnFrame = (): void => {
    run?.abort();
    if (frame !== 0) return;
    frame = requestAnimationFrame(() => {
      frame = 0;
      void match();
    });
  };

  const onDomChange = (): void => {
    blocks = null;
    matchOnFrame();
  };

  /** Gives the reveal up. A bar that was open goes on with its own query. */
  const cancelReveal = (): void => {
    if (!revealing) return;
    const { request, tx } = revealing;
    revealing = null;
    endNav(tx, "cancelled");
    request.cancelled?.();
    publish({ destination: null });
    if (snapshot.open) matchOnFrame();
    else stop();
  };

  /** Takes the changes not yet reported; true if they can change the searched text. */
  const changesPending = (): boolean => observer?.takeRecords().some(options.touches) ?? false;

  const goTo = (index: number): void => {
    const range = ranges.all[index];
    if (!range || !host) return;
    place = placeOf(matched, snapshot.matches, index);
    if (index !== snapshot.current) {
      publish({ current: index }, { ...ranges, current: range });
    }
    uncollapse(range, host.root);
    scrollInputAt = Number.NEGATIVE_INFINITY;
    host.reveal(range);
  };

  const show = (
    query: SearchQuerySpec,
    read: readonly DisplayedBlock[],
    found: TextMatches,
    { root, top }: FindHost<To>,
    /** The match to go to, by its position; -1 for the first from `origin`. */
    at = -1,
  ): void => {
    const matches = found.spans.flatMap((spans, block) =>
      spans.map((span) => ({ item: read[block]!.item, block, span })),
    );
    const all = reuseRanges(
      ranges.all,
      matches.map(({ block, span }) => read[block]!.range(span)),
    );
    const asked = awaited;
    awaited = null;
    matched = read;
    if (asked) {
      place = null;
      if (!origin || !root.contains(origin.startContainer)) origin = topOfPane(read, root, top());
    }
    let current = at;
    if (at === -1) {
      current = place
        ? indexOfPlace(read, matches, place)
        : firstFrom(origin ?? topOfPane(read, root, top()), all);
    }
    // No match now keeps the place: an edit under way may bring it back.
    if (current !== -1) place = placeOf(read, matches, current);
    publish(
      {
        answered: query,
        matches,
        current,
        timedOut: found.timedOut,
        failed: false,
        capped: found.capped === true,
      },
      all.length === 0 && !ranges.marked
        ? NO_RANGES
        : { all, current: all[current] ?? null, marked: ranges.marked },
    );
    if (asked === "go" && current !== -1) goTo(current);
  };

  /** Takes the bar and its marks away, whatever else is under way. */
  const closeBar = (): void => {
    stop();
    // First, or the bar going would count as content that moved the match.
    host?.release?.();
    publish({ open: false, focusSeq: 0, ...NO_MATCHES }, NO_RANGES);
  };

  /**
   * Where to look for the match to keep though it comes after the ones found: the one the reveal
   * goes to, or the current one. From `start` of a block, up to the block `to`. Null with none.
   */
  const pastLimit = (
    going: Reveal<To> | null,
    read: readonly DisplayedBlock[],
    found: TextMatches,
    here: FindHost<To>,
  ): { from: number; to: number; start: number } | null => {
    const landing = going && here.locate(going.request.to, read, found);
    const item = going ? landing?.item : awaited ? null : place?.item;
    const first = read.findIndex((block) => block.item === item);
    const end = read.findLastIndex((block) => block.item === item) + 1;
    const at = landing?.match
      ? { from: landing.match.block, to: landing.match.block + 1, start: landing.match.start }
      : first === -1
        ? null
        : {
            from: first + (going ? 0 : (place?.blockInItem ?? 0)),
            to: end,
            start: going ? 0 : (place?.start ?? 0),
          };
    if (!at || at.from >= at.to) return null;
    const last = found.spans.findLastIndex((spans) => spans.length > 0);
    const isPast =
      at.from > last || (at.from === last && at.start >= found.spans[last]!.at(-1)!.end);
    return isPast ? at : null;
  };

  /** Carries out the reveal. `found` answers its spec, or is null without one or when that failed. */
  const land = (
    going: Reveal<To>,
    read: readonly DisplayedBlock[],
    found: TextMatches | null,
    here: FindHost<To>,
  ): void => {
    revealing = null;
    const {
      request: { to, spec },
      tx,
    } = going;
    const landing = here.locate(to, read, spec && found);
    const at = found && landing ? indexOfMatch(found, landing.match) : -1;
    const others = options.opensOnOthers && found?.spans.some((spans) => spans.length > 0);
    if (spec && found && landing && (at !== -1 || others)) {
      // The bar takes room at the pane's top: it has to be there before what is in view is measured.
      flushSync(() =>
        publish({ open: true, query: spec, timedOut: false, failed: false, destination: null }),
      );
      // Rendering it can replace the text: what was found in the old one has no place any more.
      if (!going.again && (host !== here || changesPending())) {
        revealing = { ...going, again: true };
        onDomChange();
        return;
      }
      awaited = at === -1 ? "stay" : "go";
      origin = landing.origin;
      show(spec, read, found, here, at);
    } else {
      publish({ destination: null });
      // An earlier result's bar is on other matches. Without a spec it is the reader's own.
      if (!snapshot.open) stop();
      else if (spec) closeBar();
      else matchOnFrame();
    }
    if (!landing) {
      endNav(tx, "failed");
      options.gone?.();
      return;
    }
    const range = at === -1 ? landing.around() : null;
    if (range) {
      uncollapse(range, here.root);
      here.reveal(range, landing.around);
      if (spec) mark(landing.item ?? landing.around);
    }
    endNav(tx, "landed");
  };

  const match = async (): Promise<void> => {
    run?.abort();
    const here = host;
    const going = revealHere();
    if (!here || !(snapshot.open || going)) return;
    const query = going ? (going.request.spec ?? plainQuery("")) : snapshot.query;
    if (query.text === "" && !going) {
      awaited = null;
      place = null;
      publish(NO_MATCHES, NO_RANGES);
      return;
    }
    if (changesPending()) blocks = null;
    blocks ??= options.blocks(here.root);
    const read = blocks;
    const mine = new AbortController();
    run = mine;
    try {
      const texts = read.map((block) => block.text);
      const { signal } = mine;
      let found = await matchTexts(query, texts, { signal, limit: MAX_FIND_MATCHES });
      const past = found.capped && !signal.aborted ? pastLimit(going, read, found, here) : null;
      if (past) {
        const { from, to, start } = past;
        const one = await matchTexts(query, texts.slice(from, to), { signal, limit: 1, start });
        found = withFirst(found, one, from);
      }
      if (mine.signal.aborted || (going && !isCurrent(going.tx))) return;
      // The DOM changed in the same task as the answer, before the observer was told.
      if (changesPending()) onDomChange();
      else if (going) land(going, read, found, here);
      else show(query, read, found, here);
    } catch (error) {
      if (mine.signal.aborted || (going && !isCurrent(going.tx))) return;
      if (!(error instanceof TextMatchError)) throw error;
      if (going) {
        land(going, read, null, here);
        return;
      }
      awaited = null;
      publish({ ...NO_MATCHES, failed: true }, NO_RANGES);
    }
  };

  /**
   * Clears `origin` when the reader scrolls, who is then not taken to an awaited match either. The
   * pane also scrolls itself (a reveal, a correction for content above), so a scroll is the
   * reader's only right after input that scrolls the pane. One is enough: the rest of the gesture
   * has nothing left to clear.
   */
  const watchReader = (scroller: HTMLElement): void => {
    listening = new AbortController();
    const { signal } = listening;
    const scrolls = (): void => {
      scrollInputAt = performance.now();
      cancelReveal();
    };
    onScrollInput(scroller, scrolls, signal);
    scroller.addEventListener(
      "scroll",
      () => {
        if (performance.now() - scrollInputAt > SCROLL_AFTER_INPUT_MS) return;
        origin = null;
        if (awaited) awaited = "stay";
      },
      { passive: true, signal },
    );
  };

  const start = (): void => {
    if (observer || !host || !(snapshot.open || revealHere())) return;
    observer = new MutationObserver((records) => {
      if (records.some(options.touches)) onDomChange();
    });
    observer.observe(host.root, {
      subtree: true,
      childList: true,
      characterData: true,
      attributes: true,
      attributeFilter: ["hidden", "aria-hidden"],
    });
    watchReader(host.scroller);
    // A pane just shown puts its place back in this commit: a reveal goes after that.
    if (revealHere()) matchOnFrame();
    else void match();
  };

  const stop = (): void => {
    run?.abort();
    cancelAnimationFrame(frame);
    frame = 0;
    observer?.disconnect();
    observer = null;
    listening?.abort();
    listening = null;
    scrollInputAt = Number.NEGATIVE_INFINITY;
    origin = null;
    awaited = null;
    place = null;
    blocks = null;
    matched = [];
  };

  const step = (by: 1 | -1): void => {
    const { length } = snapshot.matches;
    // Until a typed query is answered, the matches are the last one's.
    if (length === 0 || awaited) return;
    const index = (snapshot.current + by + length) % length;
    origin = ranges.all[index] ?? null;
    goTo(index);
  };

  const close = (): void => {
    if (!snapshot.open) return;
    cancelReveal();
    closeBar();
  };

  return {
    getSnapshot: () => snapshot,
    ranges: () => ranges,
    subscribe: (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    open: () => {
      cancelReveal();
      mark(null);
      publish({ open: true, focusSeq: snapshot.focusSeq + 1 });
      start();
    },
    typed: (query) => {
      cancelReveal();
      if (querySpecKey(query) === querySpecKey(snapshot.query)) return;
      awaited = "go";
      publish({ query, timedOut: false, failed: false });
      void match();
    },
    next: () => step(1),
    prev: () => step(-1),
    close,
    cancelReveal,
    leave: () => {
      cancelReveal();
      mark(null);
      close();
      // A place without a match is held with no bar open.
      host?.release?.();
    },
    reveal: (request) => {
      if (useUi.getState().pr?.locator !== request.locator) return;
      mark(null);
      // oxlint-disable-next-line purr/jump-discipline -- `jump()` lands in the diff and records it for Back; this only takes the one navigation's turn
      const tx = beginNav("jump", { record: false, departure: null });
      revealing = { request, tx };
      // Its matches are in content the reader is about to leave.
      if (snapshot.open && host && host.id !== request.id) closeBar();
      publish({ destination: request });
      void tx.done.then(() => {
        if (revealing?.tx === tx) cancelReveal();
      });
      if (observer) matchOnFrame();
      else start();
    },
    attach: (mine) => {
      if (host) stop();
      host = mine;
      start();
      return () => {
        if (host !== mine) return;
        stop();
        host = null;
        mark(null);
        if (snapshot.answered !== null) publish(NO_MATCHES, NO_RANGES);
        // Strict Mode attaches again in the same commit; a pane left takes its reveal with it.
        queueMicrotask(() => {
          if (!host && revealing?.request.id === mine.id) cancelReveal();
        });
      };
    },
  };
};

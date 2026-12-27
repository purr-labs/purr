// Find in the Conversation pane: matches in the text as displayed, across bold, links and
// inline code, within one block at a time. The code find (findController.ts) reads diff rows
// it holds as data; a rendered conversation has no such rows, so this one reads the DOM, and
// never writes to it: `MatchOverlay` draws the marks over the text.
//
// While the bar is closed nothing here watches, reads or listens.
import { plainQuery, querySpecKey, type MatchSpan, type SearchQuerySpec } from "@purr/search-query";

import { isPaneScrollKey } from "./readerPlace.ts";
import { matchTexts, TextMatchError, type TextMatches } from "./textMatch.ts";

/* ------------------------------------------------------------ displayed text */

export interface DisplayedBlock {
  /** The conversation item holding it: its `data-conversation-item`. */
  readonly item: string;
  readonly text: string;
  range(span: MatchSpan): Range;
}

const ITEM = "[data-conversation-item]";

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
const readItem = (root: Element, item: string, blocks: DisplayedBlock[]): void => {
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
    if (preformatted) {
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
      separate();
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

/** Displayed text blocks under `root`, in document order. No layout reads. */
export const displayedBlocks = (root: Element, item?: string): DisplayedBlock[] => {
  const blocks: DisplayedBlock[] = [];
  if (item !== undefined) {
    readItem(root, item, blocks);
    return blocks;
  }
  for (const element of root.querySelectorAll(ITEM)) {
    readItem(element, element.getAttribute("data-conversation-item") ?? "", blocks);
  }
  return blocks;
};

/* ---------------------------------------------------------------- controller */

export interface ConversationMatch {
  readonly item: string;
  /** Its block's position among the displayed blocks. */
  readonly block: number;
  readonly span: MatchSpan;
}

export interface MatchRanges {
  readonly all: readonly Range[];
  readonly current: Range | null;
}

export interface ConversationFindSnapshot {
  open: boolean;
  query: SearchQuerySpec;
  /** The query the matches answer; a regex can take a while to. Null with none answered. */
  answered: SearchQuerySpec | null;
  matches: readonly ConversationMatch[];
  /** The current match's position in `matches`; -1 with none. */
  current: number;
  timedOut: boolean;
  failed: boolean;
  /** Goes up each time the bar should take the focus. */
  focusSeq: number;
}

export interface ConversationFind {
  getSnapshot: () => ConversationFindSnapshot;
  /** Where the snapshot's matches are now, for `MatchOverlay`. */
  ranges: () => MatchRanges;
  subscribe: (listener: () => void) => () => void;
  open: () => void;
  typed: (query: SearchQuerySpec) => void;
  next: () => void;
  prev: () => void;
  close: () => void;
  /**
   * Searches `root`, a direct child of its scroller. `reveal` scrolls to a match.
   * Returns the detach.
   */
  attach: (root: Element, reveal: (range: Range) => void) => () => void;
}

const NO_RANGES: MatchRanges = { all: [], current: null };
const NO_MATCHES = {
  answered: null,
  matches: [],
  current: -1,
  timedOut: false,
  failed: false,
};

/** Which match is current, in terms that survive other items coming and going. */
interface MatchPlace {
  readonly index: number;
  readonly item: string;
  readonly blockInItem: number;
  readonly start: number;
  readonly nthInItem: number;
}

const blockInItem = (
  blocks: readonly DisplayedBlock[],
  { item, block }: ConversationMatch,
): number => {
  let first = block;
  while (first > 0 && blocks[first - 1]!.item === item) first--;
  return block - first;
};

const placeOf = (
  blocks: readonly DisplayedBlock[],
  matches: readonly ConversationMatch[],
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
  matches: readonly ConversationMatch[],
  place: MatchPlace,
): number => {
  const first = matches.findIndex((match) => match.item === place.item);
  if (first === -1) return Math.min(place.index, matches.length - 1);
  let end = first;
  while (end < matches.length && matches[end]!.item === place.item) end++;
  for (let index = first; index < end; index++) {
    const match = matches[index]!;
    if (match.span.start === place.start && blockInItem(blocks, match) === place.blockInItem) {
      return index;
    }
  }
  return Math.min(first + place.nthInItem, end - 1);
};

/** The first index below `length` that passes, where every later one does too; `length` with none. */
const firstPassing = (length: number, passes: (index: number) => boolean): number => {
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

/** The start of the block at the top of the pane, below its sticky header, or of the first with none there. */
const topOfPane = (blocks: readonly DisplayedBlock[], root: Element): Range | null => {
  const pane = root.parentElement ?? root;
  // The header holds the find bar, which covers the text under it.
  const header = pane.querySelector(":scope > [data-conversation-head]");
  const top = header ? header.getBoundingClientRect().bottom : pane.getBoundingClientRect().top;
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

/** Whether a mutation can change the searched text: inside an item, or of the items themselves. */
const touchesItems = ({ target, addedNodes, removedNodes }: MutationRecord): boolean => {
  const element = target instanceof Element ? target : target.parentElement;
  if (element?.closest(ITEM)) return true;
  return [...addedNodes, ...removedNodes].some(
    (node) => node instanceof Element && (node.matches(ITEM) || node.querySelector(ITEM) !== null),
  );
};

/** Opens whatever collapsed content holds `range`. */
const uncollapse = ({ startContainer }: Range, root: Element): void => {
  for (const details of closedDetailsAround(startContainer, root)) details.open = true;
  startContainer.parentElement
    ?.closest("[data-find-collapsed][hidden]")
    ?.dispatchEvent(new CustomEvent(FIND_EXPAND_EVENT, { bubbles: true }));
};

/** How soon after the reader's input a scroll of the pane is theirs: a few slow frames. */
const SCROLL_AFTER_INPUT_MS = 250;

export const createConversationFind = (): ConversationFind => {
  let snapshot: ConversationFindSnapshot = {
    open: false,
    query: plainQuery(""),
    focusSeq: 0,
    ...NO_MATCHES,
  };
  let ranges = NO_RANGES;
  const listeners = new Set<() => void>();

  let host: { readonly root: Element; readonly reveal: (range: Range) => void } | null = null;
  let observer: MutationObserver | null = null;
  /** The displayed text, kept until the DOM changes: a keystroke only matches again. */
  let blocks: readonly DisplayedBlock[] | null = null;
  /** The blocks the snapshot's matches are in. */
  let matched: readonly DisplayedBlock[] = [];
  let place: MatchPlace | null = null;
  let frame = 0;
  let run: AbortController | null = null;
  /** A query was typed and its answer hasn't taken the reader to a match yet. */
  let goToFirst = false;
  /**
   * Where typing searches from: the top of the pane when the search began, or the match last
   * stepped to. Null once the reader scrolls: the next search begins at what they see then.
   */
  let origin: Range | null = null;
  /** When the reader last gave input that scrolls the pane; a reveal since then takes it back. */
  let scrollInputAt = Number.NEGATIVE_INFINITY;
  let listening: AbortController | null = null;

  const publish = (patch: Partial<ConversationFindSnapshot>, nextRanges = ranges): void => {
    snapshot = { ...snapshot, ...patch };
    ranges = nextRanges;
    listeners.forEach((listener) => listener());
  };

  const onDomChange = (): void => {
    blocks = null;
    run?.abort();
    if (frame !== 0) return;
    frame = requestAnimationFrame(() => {
      frame = 0;
      void match();
    });
  };

  /** Takes the changes not yet reported; true if they can change the searched text. */
  const changesPending = (): boolean => observer?.takeRecords().some(touchesItems) ?? false;

  const goTo = (index: number): void => {
    const range = ranges.all[index];
    if (!range || !host) return;
    place = placeOf(matched, snapshot.matches, index);
    if (index !== snapshot.current) {
      publish({ current: index }, { all: ranges.all, current: range });
    }
    uncollapse(range, host.root);
    scrollInputAt = Number.NEGATIVE_INFINITY;
    host.reveal(range);
  };

  const show = (
    query: SearchQuerySpec,
    read: readonly DisplayedBlock[],
    found: TextMatches,
    root: Element,
  ): void => {
    const matches = found.spans.flatMap((spans, block) =>
      spans.map((span) => ({ item: read[block]!.item, block, span })),
    );
    const all = reuseRanges(
      ranges.all,
      matches.map(({ block, span }) => read[block]!.range(span)),
    );
    const going = goToFirst;
    goToFirst = false;
    matched = read;
    if (going) {
      place = null;
      if (!origin || !root.contains(origin.startContainer)) origin = topOfPane(read, root);
    }
    const current = place
      ? indexOfPlace(read, matches, place)
      : firstFrom(origin ?? topOfPane(read, root), all);
    // No match now keeps the place: an edit under way may bring it back.
    if (current !== -1) place = placeOf(read, matches, current);
    publish(
      { answered: query, matches, current, timedOut: found.timedOut, failed: false },
      all.length === 0 ? NO_RANGES : { all, current: all[current] ?? null },
    );
    if (going && current !== -1) goTo(current);
  };

  const match = async (): Promise<void> => {
    run?.abort();
    if (!snapshot.open || !host) return;
    const { root } = host;
    const { query } = snapshot;
    if (query.text === "") {
      goToFirst = false;
      place = null;
      publish(NO_MATCHES, NO_RANGES);
      return;
    }
    if (changesPending()) blocks = null;
    blocks ??= displayedBlocks(root);
    const read = blocks;
    const mine = new AbortController();
    run = mine;
    try {
      const found = await matchTexts(
        query,
        read.map((block) => block.text),
        { signal: mine.signal },
      );
      if (mine.signal.aborted) return;
      // The DOM changed in the same task as the answer, before the observer was told.
      if (changesPending()) onDomChange();
      else show(query, read, found, root);
    } catch (error) {
      if (mine.signal.aborted) return;
      if (!(error instanceof TextMatchError)) throw error;
      goToFirst = false;
      publish({ ...NO_MATCHES, failed: true }, NO_RANGES);
    }
  };

  /**
   * Clears `origin` when the reader scrolls. The pane also scrolls itself (a reveal, a
   * correction for content above), so a scroll is the reader's only right after input that
   * scrolls the pane. One is enough: the rest of the gesture has nothing left to clear.
   */
  const watchReader = (scroller: Element | null): void => {
    if (!(scroller instanceof HTMLElement)) return;
    listening = new AbortController();
    const options = { passive: true, signal: listening.signal };
    const scrolls = (): void => {
      scrollInputAt = performance.now();
    };
    scroller.addEventListener("wheel", ({ deltaY }) => deltaY !== 0 && scrolls(), options);
    scroller.addEventListener("touchmove", scrolls, options);
    // A press on the scroller itself can be on its scrollbar; one on the bar or the text can't.
    scroller.addEventListener(
      "pointerdown",
      ({ target }) => target === scroller && scrolls(),
      options,
    );
    scroller.addEventListener(
      "keydown",
      ({ key, target }) => {
        if (isPaneScrollKey(key, target instanceof HTMLElement ? target : null)) scrolls();
      },
      options,
    );
    scroller.addEventListener(
      "scroll",
      () => {
        if (performance.now() - scrollInputAt <= SCROLL_AFTER_INPUT_MS) origin = null;
      },
      options,
    );
  };

  const start = (): void => {
    if (!snapshot.open || !host) return;
    observer = new MutationObserver((records) => {
      if (records.some(touchesItems)) onDomChange();
    });
    observer.observe(host.root, {
      subtree: true,
      childList: true,
      characterData: true,
      attributes: true,
      attributeFilter: ["hidden", "aria-hidden"],
    });
    watchReader(host.root.parentElement);
    void match();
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
    goToFirst = false;
    place = null;
    blocks = null;
    matched = [];
  };

  const step = (by: 1 | -1): void => {
    const { length } = snapshot.matches;
    // Until a typed query is answered, the matches are the last one's.
    if (length === 0 || goToFirst) return;
    const index = (snapshot.current + by + length) % length;
    origin = ranges.all[index] ?? null;
    goTo(index);
  };

  return {
    getSnapshot: () => snapshot,
    ranges: () => ranges,
    subscribe: (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    open: () => {
      const wasOpen = snapshot.open;
      publish({ open: true, focusSeq: snapshot.focusSeq + 1 });
      if (!wasOpen) start();
    },
    typed: (query) => {
      if (querySpecKey(query) === querySpecKey(snapshot.query)) return;
      goToFirst = true;
      publish({ query, timedOut: false, failed: false });
      void match();
    },
    next: () => step(1),
    prev: () => step(-1),
    close: () => {
      if (!snapshot.open) return;
      stop();
      publish({ open: false, ...NO_MATCHES }, NO_RANGES);
    },
    attach: (root, reveal) => {
      if (host) stop();
      const mine = { root, reveal };
      host = mine;
      start();
      return () => {
        if (host !== mine) return;
        stop();
        host = null;
        if (snapshot.answered !== null) publish(NO_MATCHES, NO_RANGES);
      };
    },
  };
};

/** The Conversation pane's find: there is one pane. */
export const conversationFind: ConversationFind = createConversationFind();

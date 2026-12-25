// Find in the Conversation pane: `paneFind.ts` over its items, the texts marked
// `data-conversation-item`, and going to one of them.
import type { SearchQuerySpec } from "@purr/search-query";

import { toast } from "../store.ts";
import { createPaneFind, displayedBlocks, type DisplayedBlock, type PaneFind } from "./paneFind.ts";

const ITEM = "[data-conversation-item]";
const nameOf = (item: Element): string => item.getAttribute("data-conversation-item") ?? "";

/** The one content the pane shows. */
const CONVERSATION = "conversation";

/** The text blocks of every item under `root`, in document order. */
export const conversationBlocks = (root: Element): DisplayedBlock[] =>
  [...root.querySelectorAll(ITEM)].flatMap((item) => displayedBlocks(item, nameOf(item)));

/** Whether a mutation can change the searched text: inside an item, or of the items themselves. */
const touchesItems = ({ target, addedNodes, removedNodes }: MutationRecord): boolean => {
  const element = target instanceof Element ? target : target.parentElement;
  if (element?.closest(ITEM)) return true;
  return [...addedNodes, ...removedNodes].some(
    (node) => node instanceof Element && (node.matches(ITEM) || node.querySelector(ITEM) !== null),
  );
};

/** The pane's visible top: its header holds the find bar, which covers the text under it. */
const topOf = (pane: Element): number => {
  const header = pane.querySelector(":scope > [data-conversation-head]");
  return header ? header.getBoundingClientRect().bottom : pane.getBoundingClientRect().top;
};

export interface RevealItemRequest {
  /** The PR it was asked on. */
  readonly locator: string;
  /** Its `data-conversation-item`. */
  readonly item: string;
  /** What the bar opens with; null only scrolls to the item. */
  readonly spec: SearchQuerySpec | null;
}

export interface ConversationFind extends Omit<PaneFind<string>, "attach" | "reveal"> {
  /** Goes to an item's first match, or marks an item that shows none. */
  revealItem: (request: RevealItemRequest) => void;
  /**
   * Searches `root`, a direct child of its scroller. `reveal` scrolls to a match.
   * Returns the detach.
   */
  attach: (root: Element, reveal: (range: Range) => void) => () => void;
}

export const createConversationFind = (): ConversationFind => {
  const {
    attach,
    reveal: revealPlace,
    ...find
  } = createPaneFind<string>({
    blocks: conversationBlocks,
    touches: touchesItems,
    gone: () => toast("That text is no longer in the conversation"),
    opensOnOthers: false,
  });
  return {
    ...find,
    revealItem: ({ locator, item, spec }) =>
      revealPlace({ locator, id: CONVERSATION, to: item, spec }),
    attach: (root, reveal) => {
      const scroller = root.parentElement;
      if (!scroller) throw new Error("the conversation has no scroller");
      return attach({
        id: CONVERSATION,
        root,
        scroller,
        top: () => topOf(scroller),
        reveal: (range) => reveal(range),
        locate: (item, blocks, found) => {
          const element = [...root.querySelectorAll(ITEM)].find((held) => nameOf(held) === item);
          if (!element) return null;
          const first = blocks.findIndex(
            (block, i) => block.item === item && (found?.spans[i]?.length ?? 0) > 0,
          );
          const block = blocks[first];
          return {
            match: block ? { block: first, start: found!.spans[first]![0]!.start } : null,
            origin: block?.range({ start: 0, end: block.text.length }) ?? null,
            around: () => {
              const range = root.ownerDocument.createRange();
              range.selectNodeContents(element);
              return range;
            },
            item,
          };
        },
      });
    },
  };
};

/** The Conversation pane's find: there is one pane. */
export const conversationFind: ConversationFind = createConversationFind();

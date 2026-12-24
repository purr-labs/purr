import { useLayoutEffect, useRef, useState, useSyncExternalStore, type ReactNode } from "react";
import { Search } from "lucide-react";
import { css } from "styled-system/css";
import { IconButton, Tooltip } from "@/ui";
import { MAX_QUERY_LENGTH, plainQuery, queryProblem, querySpecKey } from "@purr/search-query";

import { conversationFind, type ConversationFindSnapshot } from "../lib/conversationFind.ts";
import { queryProblemText } from "../lib/searchSheet.ts";
import { FindControls } from "./FindControls.tsx";

const barClass = css({
  paddingBlock: "3",
  paddingInline: "5.5",
  borderBottomWidth: "1px",
  borderBottomStyle: "solid",
  borderBottomColor: "hairline",
  fontSize: "caption",
  color: "text",
});

const STEP_SHORTCUTS = { next: "findBar.next", prev: "findBar.prev" } as const;

const countText = (snapshot: ConversationFindSnapshot): string => {
  const { query, answered, matches, current, timedOut, failed } = snapshot;
  if (query.text === "") return "";
  if (failed) return "Search failed";
  if (matches.length > 0) {
    const count = `${current + 1} of ${matches.length}`;
    return timedOut ? `${count} · Timed out` : count;
  }
  if (timedOut) return "Timed out";
  // A regex still running has found nothing yet, which is not the same.
  return answered && querySpecKey(answered) === querySpecKey(query) ? "No matches" : "";
};

interface ConversationFindBarProps {
  onClose: () => void;
  /** The bar's height in the pane's header: called as it opens, and with 0 as it closes. */
  onHeight: (height: number) => void;
}

const OpenBar = ({ onClose, onHeight }: ConversationFindBarProps): ReactNode => {
  const snapshot = useSyncExternalStore(conversationFind.subscribe, conversationFind.getSnapshot);
  const { query, focusSeq } = snapshot;
  /** The input's text while an input method composes it: searched once it is finished. */
  const [composition, setComposition] = useState<string | null>(null);
  const composing = composition !== null;
  const barRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);

  useLayoutEffect(() => {
    // A search result opened it: the focus stays in the search.
    if (focusSeq === 0) return;
    // Its header is stuck to the pane's top: there is nothing to scroll to.
    inputRef.current?.focus({ preventScroll: true });
    inputRef.current?.select();
  }, [focusSeq]);

  useLayoutEffect(() => {
    onHeight(barRef.current?.offsetHeight ?? 0);
    return () => onHeight(0);
  }, [onHeight]);

  const problem = query.text === "" ? null : queryProblem(query);
  const problemText = problem && queryProblemText(problem, "Find");
  return (
    <div
      ref={barRef}
      role="search"
      aria-label="Find in conversation"
      data-conversation-find=""
      className={barClass}
      onKeyDown={(e) => {
        if (e.key !== "Escape" || e.nativeEvent.isComposing || composing) return;
        // This bar's alone: the document's Escape would close the code find bar too.
        e.preventDefault();
        e.stopPropagation();
        onClose();
      }}
    >
      <FindControls
        compact
        inputRef={inputRef}
        input={{
          "aria-label": "Find in conversation",
          "aria-invalid": problem !== null,
          maxLength: MAX_QUERY_LENGTH,
          value: composition ?? query.text,
          onChange: (e) =>
            composing
              ? setComposition(e.target.value)
              : conversationFind.typed(plainQuery(e.target.value)),
          onCompositionStart: (e) => setComposition(e.currentTarget.value),
          onCompositionEnd: (e) => {
            setComposition(null);
            conversationFind.typed(plainQuery(e.currentTarget.value));
          },
        }}
        composing={composing}
        count={problemText?.label ?? countText(snapshot)}
        countTitle={problemText?.sentence}
        stepShortcuts={STEP_SHORTCUTS}
        onNext={conversationFind.next}
        onPrev={conversationFind.prev}
        onClose={onClose}
      />
    </div>
  );
};

/** The Conversation pane's find bar, while it is open. It owns no find state. */
export const ConversationFindBar = (props: ConversationFindBarProps): ReactNode => {
  const open = useSyncExternalStore(
    conversationFind.subscribe,
    () => conversationFind.getSnapshot().open,
  );
  return open ? <OpenBar {...props} /> : null;
};

/** Opens the bar, or puts the focus back in it. */
export const ConversationFindButton = (): ReactNode => (
  <Tooltip content="Find in conversation">
    <IconButton
      variant="ghost"
      size="sm"
      icon={<Search size={16} aria-hidden="true" />}
      aria-label="Find in conversation"
      onClick={conversationFind.open}
    />
  </Tooltip>
);

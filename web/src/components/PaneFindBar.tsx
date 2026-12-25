import { useLayoutEffect, useRef, useState, useSyncExternalStore, type ReactNode } from "react";
import { css } from "styled-system/css";
import { plainQuery, queryProblem, querySpecKey } from "@purr/search-query";

import { MAX_FIND_MATCHES, type PaneFind, type PaneFindSnapshot } from "../lib/paneFind.ts";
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

const countText = (snapshot: PaneFindSnapshot): string => {
  const { query, answered, matches, current, timedOut, failed, capped } = snapshot;
  if (query.text === "") return "";
  if (failed) return "Search failed";
  if (matches.length > 0) {
    const most = `${MAX_FIND_MATCHES.toLocaleString("en-US")}+`;
    // Which one a match past the limit is isn't known.
    const at = current < MAX_FIND_MATCHES ? (current + 1).toLocaleString("en-US") : most;
    const count = capped ? `${at} of ${most}` : `${current + 1} of ${matches.length}`;
    return timedOut ? `${count} · Timed out` : count;
  }
  if (timedOut) return "Timed out";
  // A regex still running has found nothing yet, which is not the same.
  return answered && querySpecKey(answered) === querySpecKey(query) ? "No matches" : "";
};

interface PaneFindBarProps {
  /** The pane's find, which holds all of its state. */
  find: Pick<PaneFind<unknown>, "subscribe" | "getSnapshot" | "typed" | "next" | "prev">;
  /** Names the bar and its input: "Find in conversation". */
  label: string;
  onClose: () => void;
  /** The bar's height above the pane's text: called as it opens, and with 0 as it closes. */
  onHeight: (height: number) => void;
}

const OpenBar = ({ find, label, onClose, onHeight }: PaneFindBarProps): ReactNode => {
  const snapshot = useSyncExternalStore(find.subscribe, find.getSnapshot);
  const { query, focusSeq } = snapshot;
  /** The input's text while an input method composes it: searched once it is finished. */
  const [composition, setComposition] = useState<string | null>(null);
  const composing = composition !== null;
  const barRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);

  useLayoutEffect(() => {
    // A search result opened it: the focus stays in the search.
    if (focusSeq === 0) return;
    // It is always at the pane's top: there is nothing to scroll to.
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
      aria-label={label}
      data-pane-find=""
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
          "aria-label": label,
          "aria-invalid": problem !== null,
          value: composition ?? query.text,
          onChange: (e) =>
            composing ? setComposition(e.target.value) : find.typed(plainQuery(e.target.value)),
          onCompositionStart: (e) => setComposition(e.currentTarget.value),
          onCompositionEnd: (e) => {
            setComposition(null);
            find.typed(plainQuery(e.currentTarget.value));
          },
        }}
        composing={composing}
        count={problemText?.label ?? countText(snapshot)}
        countTitle={problemText?.sentence}
        stepShortcuts={STEP_SHORTCUTS}
        onNext={find.next}
        onPrev={find.prev}
        onClose={onClose}
      />
    </div>
  );
};

/** A pane's find bar, while it is open. It owns no find state. */
export const PaneFindBar = (props: PaneFindBarProps): ReactNode => {
  const { find } = props;
  const open = useSyncExternalStore(find.subscribe, () => find.getSnapshot().open);
  return open ? <OpenBar {...props} /> : null;
};

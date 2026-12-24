// @-mention autocomplete, wired once and shared by every comment textarea
// (the inline composer, replies, CommentEditor, ConversationReply, and the
// review bar's overall-comment box). `useMentionAutocomplete()` attaches
// native DOM listeners directly to the textarea — not React's synthetic
// `onKeyDown`/`onChange` — so it can fully own arrow/enter/tab/escape while
// the popup is open (via `stopPropagation`, which keeps the event from ever
// reaching the textarea's own React handlers or the app's global keymap)
// while staying completely invisible — zero risk of altering normal typing,
// Enter-to-newline, or ⌘↵ submit — the moment the popup is closed, since then
// this hook touches nothing at all.
//
// The hook owns its textarea's ref itself (`mention.ref`, a callback ref)
// rather than accepting one from the caller: a plain `useRef` object never
// changes identity, so an effect keyed on it cannot tell "the ref updated"
// from "nothing changed" — for a component that's mounted before its
// `open`/`visible` gate first flips true (e.g. the always-mounted review bar,
// which renders its textarea only once `drawerOpen` is true), that effect
// would run once against a null node and then never again, permanently
// dead. A callback ref (mirrored into `textareaRef` for callers that need
// `.value`/`.focus()`) instead flows the node through state, so the
// listener-attaching effect reruns exactly when the node actually mounts.
//
// Positioning anchors to the textarea's bottom-left edge via `position:
// fixed` (no popup-positioning dependency, per the layer's constraints);
// good enough for a small suggestion list that never needs to dodge the
// viewport edge in this app's layouts. The popup is portalled to
// `document.body`: a transformed ancestor becomes the containing block of a
// fixed element, and comment cards carry an identity transform (the WebKit
// selection fix in conversation.css), so rendered in place it would land
// offset by the card's position, off-screen. A scroll anywhere dismisses it
// rather than repositioning — cheap, and avoids a fixed popup floating stale
// over content that scrolled out from under it.

import { useCallback, useEffect, useMemo, useState, type ReactNode, type RefObject } from "react";
import { createPortal } from "react-dom";
import type { MentionableUser } from "@purr/api-types";
import { sva } from "styled-system/css";

import {
  dedupeMentionCandidates,
  filterMentionCandidates,
  findMentionTrigger,
  insertMention,
  type MentionTrigger,
} from "../lib/mentions.ts";
import { useDismissible } from "../lib/dismissStack.ts";
import { useDockCovered } from "../lib/dockCovered.ts";
import { useDebouncedValue } from "../lib/useDebounced.ts";
import { isEditableField } from "../lib/editableField.ts";
import { useMentionable } from "../queries.ts";

const REMOTE_SEARCH_DEBOUNCE_MS = 250;
/** Below this many local matches, a server-side search narrows further (large repos). */
const REMOTE_SEARCH_THRESHOLD = 5;

const mentionRecipe = sva({
  slots: ["popup", "option", "identity", "login", "name", "badge"],
  base: {
    popup: {
      position: "fixed",
      zIndex: "popoverLayer",
      listStyle: "none",
      padding: "2",
      minWidth: "[200px]",
      maxWidth: "[320px]",
      maxHeight: "[220px]",
      overflow: "auto",
      borderWidth: "1px",
      borderStyle: "solid",
      borderColor: "border",
      borderRadius: "control",
      background: "bg",
      // oxlint-disable-next-line @pandacss/prefer-token -- legacy 0 4px 16px rgba(0,0,0,0.2) drop shadow for mention popup
      boxShadow: "[0 4px 16px rgba(0, 0, 0, 0.2)]",
    },
    option: {
      display: "flex",
      alignItems: "baseline",
      gap: "4",
      paddingBlock: "2.5",
      paddingInline: "4",
      borderRadius: "smAlt",
      cursor: "pointer",
      whiteSpace: "nowrap",
      overflow: "hidden",
      '&[aria-selected="true"]': {
        background: "bg.sunken",
      },
    },
    identity: {
      display: "flex",
      alignItems: "baseline",
      gap: "4",
      flex: "[1 1 auto]",
      minWidth: "[0]",
      overflow: "hidden",
    },
    login: {
      fontFamily: "mono",
      flex: "none",
    },
    name: {
      color: "text.muted",
      overflow: "hidden",
      textOverflow: "ellipsis",
    },
    badge: {
      flexShrink: "0",
      paddingBlock: "px",
      paddingInline: "2.5",
      borderWidth: "1px",
      borderStyle: "solid",
      borderColor: "border",
      borderRadius: "xs",
      color: "text.muted",
      textTransform: "uppercase",
      fontSize: "2xs",
      letterSpacing: "[0.02em]",
    },
  },
});

const mentionClasses = mentionRecipe();

interface Position {
  top: number;
  left: number;
}

const popupPosition = (node: HTMLTextAreaElement): Position => {
  const rect = node.getBoundingClientRect();
  return { top: rect.bottom + 4, left: rect.left };
};

const MentionPopup = ({
  position,
  candidates,
  activeIndex,
  onPick,
}: {
  position: Position;
  candidates: MentionableUser[];
  activeIndex: number;
  onPick: (user: MentionableUser) => void;
}): ReactNode => {
  if (candidates.length === 0) return null;
  return (
    <ul
      className={mentionClasses.popup}
      role="listbox"
      aria-label="Mention a user"
      style={{ top: position.top, left: position.left }}
    >
      {candidates.map((user, index) => (
        <li
          key={user.login}
          role="option"
          aria-selected={index === activeIndex}
          className={mentionClasses.option}
          // mousedown, not click: keeps the textarea focused so the popup
          // never races its own blur-close against the pick (same pattern as
          // the PR selector's result rows).
          onMouseDown={(event) => {
            event.preventDefault();
            onPick(user);
          }}
        >
          <span className={mentionClasses.identity}>
            <span data-mention-login="" className={mentionClasses.login}>
              @{user.login}
            </span>
            {user.name && <span className={mentionClasses.name}>{user.name}</span>}
          </span>
          {user.kind === "bot" && (
            <span
              data-mention-badge=""
              className={mentionClasses.badge}
              // A native `title` rather than the app's own `<Tooltip>`:
              // cheap, and avoids a hover/focus-managed popup layered
              // inside a `role="option"` row whose own mousedown already
              // does the picking. `unconfirmed` (see MentionableUser's own
              // doc — every well-known-bots-list entry that ISN'T also a
              // real PR participant) means purr has no evidence this app
              // is even installed on this repo, only that it's a
              // well-known one worth offering regardless.
              title={
                user.unconfirmed ? "Well-known bot — may not be installed on this repo" : undefined
              }
            >
              {user.unconfirmed ? "bot?" : "bot"}
            </span>
          )}
        </li>
      ))}
    </ul>
  );
};

export interface UseMentionAutocompleteResult {
  /** Attach to the composer's textarea in place of a plain `useRef` callback. */
  ref: (node: HTMLTextAreaElement | null) => void;
  /** The same node, for callers that read `.value`/call `.focus()` on save/cancel. */
  textareaRef: RefObject<HTMLTextAreaElement | null>;
  /** Render this anywhere near the textarea — it's portalled to `document.body`, so placement in the tree doesn't matter. */
  popup: ReactNode;
}

/**
 * Wires @-autocomplete onto one textarea (via the returned `ref`). The
 * candidate pool (PR participants + repo mentionable users) is prefetched on
 * the first `@` typed in THIS composer — not eagerly on mount, which would
 * cost every composer a request even if never used — so the popup still
 * feels instant for the rest of that composer's life; a debounced
 * server-side search narrows further only when the locally-known pool comes
 * up short for the typed fragment (e.g. a large repo where the unfiltered
 * pool doesn't happen to include the person being typed).
 */
export const useMentionAutocomplete = (): UseMentionAutocompleteResult => {
  const [node, setNode] = useState<HTMLTextAreaElement | null>(null);
  const [trigger, setTrigger] = useState<MentionTrigger | null>(null);
  const [activeIndex, setActiveIndex] = useState(0);
  const [position, setPosition] = useState<Position | null>(null);
  // Sticky rather than `trigger !== null`: fetches on the first `@`, then
  // stays enabled (harmlessly cached by `staleTime`) so a quick backspace
  // over the `@` and retype doesn't toggle the query off and on. Editing or
  // cancelling a comment without ever typing `@` must cost zero requests.
  const [everTriggered, setEverTriggered] = useState(false);

  // A plain object (not a second piece of state) mirroring `node`: callers
  // read `.current` synchronously from their own event handlers (save,
  // cancel), never from a render, so it doesn't need to be reactive itself.
  const textareaRef = useMemo<RefObject<HTMLTextAreaElement | null>>(() => ({ current: null }), []);
  textareaRef.current = node;
  const ref = useCallback((el: HTMLTextAreaElement | null) => setNode(el), []);

  const pool = useMentionable("", everTriggered);
  const localCandidates = useMemo(
    () => (trigger ? filterMentionCandidates(pool.data?.users ?? [], trigger.query) : []),
    [pool.data, trigger],
  );
  const needsRemote = trigger !== null && localCandidates.length < REMOTE_SEARCH_THRESHOLD;
  const debouncedQuery = useDebouncedValue(trigger?.query ?? "", REMOTE_SEARCH_DEBOUNCE_MS);
  const remote = useMentionable(debouncedQuery, needsRemote && debouncedQuery.length > 0);

  const candidates = useMemo(() => {
    if (!trigger) return [];
    const merged = dedupeMentionCandidates([
      ...(pool.data?.users ?? []),
      ...(needsRemote ? (remote.data?.users ?? []) : []),
    ]);
    return filterMentionCandidates(merged, trigger.query);
  }, [trigger, pool.data, remote.data, needsRemote]);

  // The active row follows the candidates: clamp on shrink (e.g. a stale
  // remote page landing after the fragment changed again).
  const activeIndexClamped = Math.min(activeIndex, Math.max(candidates.length - 1, 0));

  const accept = useCallback(
    (user: MentionableUser): void => {
      if (!node || !trigger) return;
      // Read at acceptance: an editor locked since the popup opened takes nothing.
      if (!isEditableField(node)) {
        setTrigger(null);
        return;
      }
      const { value, caret } = insertMention(node.value, trigger, user.login);
      node.value = value;
      node.selectionStart = caret;
      node.selectionEnd = caret;
      node.focus();
      setTrigger(null);
    },
    [node, trigger],
  );

  useEffect(() => {
    if (!node) return undefined;

    const recompute = (): void => {
      // A read-only or disabled editor offers nobody: its text is not the reader's to change.
      const found = isEditableField(node)
        ? findMentionTrigger(node.value, node.selectionStart ?? node.value.length)
        : null;
      setTrigger(found);
      setActiveIndex(0);
      if (found) {
        setPosition(popupPosition(node));
        setEverTriggered(true);
      }
    };

    const onKeyDown = (event: KeyboardEvent): void => {
      // No active trigger, or one matching nobody (the popup renders
      // nothing — see `MentionPopup` above): touch nothing, so typing,
      // Enter-to-newline, ⌘↵ submit, Escape-closes-the-drawer, and the rest
      // of the global keymap all behave exactly as if this hook didn't
      // exist.
      if (!trigger || candidates.length === 0) return;
      if (event.key === "Escape") {
        event.preventDefault();
        event.stopPropagation();
        setTrigger(null);
        return;
      }
      if (event.key === "ArrowDown" || event.key === "ArrowUp") {
        event.preventDefault();
        event.stopPropagation();
        const delta = event.key === "ArrowDown" ? 1 : -1;
        setActiveIndex((current) => (current + delta + candidates.length) % candidates.length);
        return;
      }
      if ((event.key === "Enter" || event.key === "Tab") && !event.metaKey && !event.ctrlKey) {
        const chosen = candidates[activeIndexClamped];
        if (!chosen) return; // nothing to accept — fall through untouched
        event.preventDefault();
        event.stopPropagation();
        accept(chosen);
      }
    };

    // Caret moved without a value change (click, or arrow-key navigation
    // while no trigger is active to intercept it) — recompute so the popup
    // opens/closes/updates to match wherever the caret actually landed.
    const onClick = (): void => recompute();
    const onInput = (): void => recompute();
    const onBlur = (): void => setTrigger(null);
    // A fixed-position popup doesn't track its anchor on scroll; dismissing
    // is simpler and cheaper than repositioning, and just as correct — the
    // caret is still right where it was, so retyping `@` reopens it exactly.
    // Capture so a scroll on any nested scrollable ancestor is caught too
    // (plain `scroll` listeners on `window` only see window-level scrolling).
    const onScroll = (): void => setTrigger(null);

    node.addEventListener("keydown", onKeyDown);
    node.addEventListener("input", onInput);
    node.addEventListener("click", onClick);
    node.addEventListener("blur", onBlur);
    window.addEventListener("scroll", onScroll, true);
    return () => {
      node.removeEventListener("keydown", onKeyDown);
      node.removeEventListener("input", onInput);
      node.removeEventListener("click", onClick);
      node.removeEventListener("blur", onBlur);
      window.removeEventListener("scroll", onScroll, true);
    };
  }, [node, trigger, candidates, activeIndexClamped, accept]);

  const popupOpen = Boolean(trigger && position && candidates.length > 0);
  useDismissible(popupOpen, () => setTrigger(null));
  // The popup portals out of the dock occupant that is covered.
  const covered = useDockCovered();

  const popup =
    trigger && position && !covered
      ? createPortal(
          <MentionPopup
            position={position}
            candidates={candidates}
            activeIndex={activeIndexClamped}
            onPick={accept}
          />,
          document.body,
        )
      : null;

  return { ref, textareaRef, popup };
};

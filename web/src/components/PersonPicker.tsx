// A plain-text typeahead over the repo's mentionable users, for the
// reviewer/assignee popovers' "Add…" row. Deliberately NOT a re-use of
// `useMentionAutocomplete` (MentionAutocomplete.tsx): that hook attaches
// native listeners to a `<textarea>` and triggers on a typed `@` inside
// prose, neither of which applies to a plain "type a name, pick a person"
// input. What IS reused is the data layer underneath it — `useMentionable`
// (the same `/mentionable` query every composer already shares, so this adds
// no new `gh` call) and `mentions.ts`'s pure `filterMentionCandidates`/
// `dedupeMentionCandidates` helpers — so ranking/dedup logic has exactly one
// implementation, not two that could drift.
//
// The candidate list is PORTALED to `document.body` (same reasoning as
// `useMentionAutocomplete`'s own popup, `MentionAutocomplete.tsx`) rather
// than rendered as an absolutely-positioned child of this component, the way
// it used to be: this input lives inside `ReviewStatusPill`/`AssigneeStrip`'s
// own popover, whose row list (`.reviewer-popover-list`/`.assignee-popover-
// -list`) is `overflow-y: auto; max-height: 260px` so a long reviewer list
// scrolls instead of growing the popover unboundedly. `overflow: auto`
// establishes a clipping context for EVERY descendant, including an
// absolutely-positioned one whose containing block is further down the
// tree — the dropdown doesn't escape the popover's own scrollbar just
// because it's `position: absolute`, it renders INSIDE that scrolling box,
// below the fold, exactly the reported bug ("showing inside the popup, cut
// off, with a scrollbar"). `position: fixed` anchored off the input's own
// `getBoundingClientRect()` (`placeTooltip`, reused from `lib/useTooltip.ts`
// — the same viewport-clamping/flip-above logic every other fixed popup in
// the app uses) escapes that ancestor entirely.

import {
  useCallback,
  useContext,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react";
import { createPortal } from "react-dom";
import type { MentionableUser } from "@purr/api-types";

import { pushDismissible } from "../lib/dismissStack.ts";
import { dedupeMentionCandidates, filterMentionCandidates } from "../lib/mentions.ts";
import { TooltipPortalContext } from "../lib/tooltipNesting.ts";
import { placeTooltip, type TooltipPosition } from "../lib/useTooltip.ts";
import { useMentionable } from "../queries.ts";

export const PersonPicker = ({
  placeholder,
  exclude,
  onPick,
  pending,
}: {
  placeholder: string;
  /** Logins (any case) never offered — already a reviewer/assignee, etc. */
  exclude: ReadonlySet<string>;
  onPick: (login: string) => void;
  pending: boolean;
}): ReactNode => {
  const [query, setQuery] = useState("");
  const [open, setOpen] = useState(false);
  const [position, setPosition] = useState<TooltipPosition | null>(null);
  const inputRef = useRef<HTMLInputElement | null>(null);
  const listRef = useRef<HTMLUListElement | null>(null);
  // The ancestor popover's own `registerPortal` (see `lib/useTooltip.ts`'s
  // doc), provided by whichever of `ReviewStatusPill`/`AssigneeStrip` this
  // picker lives inside — `null` for a hypothetical future caller that
  // isn't itself a `useTooltip()`-driven popover (there is none today, but
  // nothing here requires one). Registering the portaled list (below) is
  // what makes a click on a candidate — physically in `document.body`, not
  // a DOM descendant of the ancestor's own tooltip node — still count as
  // "inside the widget" for that ancestor's dismissal checks (adversarial
  // review, C1/C2: unregistered, it didn't, and the popover closed out
  // from under the click before `pick()` ever ran).
  const registerPortal = useContext(TooltipPortalContext);
  const portalUnregister = useRef<(() => void) | null>(null);
  const setListRef = useCallback(
    (node: HTMLUListElement | null): void => {
      listRef.current = node;
      portalUnregister.current?.();
      portalUnregister.current = node && registerPortal ? registerPortal(node) : null;
    },
    [registerPortal],
  );
  // Fetches on first focus, same "don't pay for a popup nobody opens"
  // deferral `useMentionAutocomplete` uses — not on mount.
  const pool = useMentionable("", open);
  const candidates = useMemo(() => {
    const deduped = dedupeMentionCandidates(pool.data?.users ?? []).filter(
      (user) => !exclude.has(user.login.toLowerCase()),
    );
    return filterMentionCandidates(deduped, query);
  }, [pool.data, query, exclude]);

  // Which candidate Enter picks — moved by Arrow↑/↓, same convention as the
  // mention popup's own `activeIndex` (`MentionAutocomplete.tsx`). Clamped
  // (not reset outright) when the list shrinks out from under it (a fresh
  // keystroke narrowing the results): `Math.min` against the new length
  // keeps a mid-list selection from silently pointing past the end.
  const [activeIndex, setActiveIndex] = useState(0);
  const activeIndexClamped = Math.min(activeIndex, Math.max(candidates.length - 1, 0));

  const pick = (user: MentionableUser): void => {
    setQuery("");
    setOpen(false);
    onPick(user.login);
  };

  // Registers the candidate list itself with the shared dismiss stack while
  // it's open, rather than handling Escape locally: `dismissStack`'s own
  // listener sits on `document` at the CAPTURE phase, which runs before the
  // event ever reaches this input's (bubble-phase, React-delegated)
  // `onKeyDown` — a local `stopPropagation()` inside that handler is dead
  // code, since the event has already been fully handled (and
  // `stopPropagation`+`preventDefault`'d) by `dismissStack` before it gets
  // here. Registering here means Escape peels this list off FIRST (it opens
  // after, so it's pushed after, so it's topmost) and only a SECOND Escape
  // reaches the popover this input lives inside — same one-layer-at-a-time
  // contract every other nested dismissible in the app follows.
  // Gated on the SAME condition the dropdown itself renders under (open AND
  // at least one candidate) — registering while `open` is true but nothing
  // is actually visible would swallow an Escape meant for the popover this
  // input lives inside, requiring a phantom extra press.
  const listVisible = open && candidates.length > 0;
  useEffect(() => {
    if (!listVisible) return undefined;
    return pushDismissible(() => setOpen(false));
  }, [listVisible]);

  // Positions the portaled list against the INPUT (not the popover it lives
  // inside) — see the module doc on why this has to escape the popover's own
  // `overflow: auto` row list rather than being clipped by it. Runs in a
  // layout effect, before paint, same as `useTooltip`'s own placement — the
  // list is rendered `visibility: hidden` at `(0, 0)` on the very first pass
  // (below) purely so it has a real measurable size for this effect to read.
  useLayoutEffect(() => {
    if (!listVisible) {
      setPosition(null);
      return;
    }
    const input = inputRef.current;
    const list = listRef.current;
    if (!input || !list) return;
    setPosition(placeTooltip(input.getBoundingClientRect(), list.getBoundingClientRect()));
  }, [listVisible, candidates.length]);

  // Re-measures if the LIST's own rendered size changes without a fresh
  // open/candidates transition (e.g. a slower remote page landing after the
  // local pool already rendered a shorter list) — same tradeoff `useTooltip`
  // makes for its own tooltip node. ALSO observes the INPUT itself
  // (adversarial review, "plausible, cheap"): the popover this input lives
  // inside can reflow out from under it independently of anything this
  // component controls (an optimistic reviewer-row add/remove growing or
  // shrinking the list above the "Add reviewer…" row), which moves the
  // input without this component ever re-rendering on its own — the list's
  // own resize alone wouldn't catch that. jsdom has no ResizeObserver.
  useEffect(() => {
    if (!listVisible || typeof ResizeObserver === "undefined") return undefined;
    const input = inputRef.current;
    const list = listRef.current;
    if (!input || !list) return undefined;
    const remeasure = (): void => {
      const inputNode = inputRef.current;
      const listNode = listRef.current;
      if (!inputNode || !listNode) return;
      setPosition(
        placeTooltip(inputNode.getBoundingClientRect(), listNode.getBoundingClientRect()),
      );
    };
    const observer = new ResizeObserver(remeasure);
    observer.observe(input);
    observer.observe(list);
    return () => observer.disconnect();
  }, [listVisible]);

  // A fixed-position list doesn't track the popover's own row list scrolling
  // out from under it (or the page scrolling) — closing is simpler and just
  // as correct as repositioning, same tradeoff `useTooltip`/
  // `useMentionAutocomplete` make for their own fixed popups. A scroll
  // INSIDE the list itself (a long candidate pool is its own `overflow-y:
  // auto`) must not count, or the list would close the moment you tried to
  // scroll it.
  useEffect(() => {
    if (!listVisible) return undefined;
    const onScroll = (event: Event): void => {
      if (
        listRef.current &&
        event.target instanceof Node &&
        listRef.current.contains(event.target)
      ) {
        return;
      }
      setOpen(false);
    };
    window.addEventListener("scroll", onScroll, true);
    return () => window.removeEventListener("scroll", onScroll, true);
  }, [listVisible]);

  return (
    <div className="person-picker">
      <input
        ref={inputRef}
        type="text"
        className="person-picker-input"
        placeholder={placeholder}
        value={query}
        disabled={pending}
        aria-busy={pending || undefined}
        onFocus={() => setOpen(true)}
        onChange={(event) => {
          setQuery(event.target.value);
          setOpen(true);
          setActiveIndex(0);
        }}
        onKeyDown={(event) => {
          // Escape is NOT handled here — see the `pushDismissible` effect
          // above for why a local handler can never even run.
          if (event.key === "ArrowDown" || event.key === "ArrowUp") {
            if (candidates.length === 0) return;
            event.preventDefault();
            const delta = event.key === "ArrowDown" ? 1 : -1;
            setActiveIndex((current) => (current + delta + candidates.length) % candidates.length);
            return;
          }
          // Enter picks whichever candidate Arrow↑/↓ left active — index 0
          // ("first match wins") when the user never arrowed at all.
          if (event.key === "Enter") {
            const chosen = candidates[activeIndexClamped];
            if (chosen) {
              event.preventDefault();
              pick(chosen);
            }
          }
        }}
        // A blur that isn't the result of clicking an option closes the list;
        // options use onMouseDown+preventDefault (below) so a click on one
        // never blurs the input first and races this close.
        onBlur={() => setOpen(false)}
      />
      {listVisible &&
        createPortal(
          <ul
            ref={setListRef}
            className="person-picker-list"
            role="listbox"
            aria-label={placeholder}
            style={{
              position: "fixed",
              top: position?.top ?? 0,
              left: position?.left ?? 0,
              width: inputRef.current?.getBoundingClientRect().width,
              visibility: position ? "visible" : "hidden",
            }}
          >
            {candidates.map((user, index) => (
              <li key={user.login} role="option" aria-selected={index === activeIndexClamped}>
                <button
                  type="button"
                  className={
                    index === activeIndexClamped
                      ? "person-picker-option active"
                      : "person-picker-option"
                  }
                  onMouseDown={(event) => {
                    event.preventDefault();
                    pick(user);
                  }}
                >
                  <span className="person-picker-login">@{user.login}</span>
                  {user.name && <span className="person-picker-name">{user.name}</span>}
                </button>
              </li>
            ))}
          </ul>,
          document.body,
        )}
    </div>
  );
};

// A GitHub-style user hovercard: hovering (with a short intent delay) or
// focusing a trigger — the header's author, a thread/conversation comment's
// author, or an @mention link inside rendered markdown — shows the user's
// avatar, name, login, and bio-ish fields (bio/company/location), fetched
// once per login and cached for 10 minutes (`useUserProfile`, queries.ts).
//
// Two ways in:
//  - `UserHoverTrigger` wraps a plain React element (author names, the PR
//    header) and owns its own DOM node via a ref, exactly like the churn
//    widgets' `useChurnTooltip`. It also renders a small `Avatar` (see
//    `Avatar.tsx`) right before its children, so every byline that uses it
//    — the PR header's author, a comment's author, a timeline row's actor —
//    shows a picture inline, not just inside the popup on hover/focus.
//  - `useMentionHovercards` delegates hover/focus over a rendered-markdown
//    container's `a.mention-link` anchors — those anchors live inside
//    `dangerouslySetInnerHTML` and so can never carry a React handler
//    directly (see `markdown.ts`'s `linkifyMentions`).
// Both share `useHoverIntent` for open/close timing and Escape-dismissal, and
// render the same `<Hovercard>` popup, positioned `fixed` off the trigger's
// own bounding rect — the same positioning approach as the @-mention
// autocomplete popup (`MentionAutocomplete.tsx`).

import {
  useCallback,
  useEffect,
  useId,
  useRef,
  useState,
  type ReactNode,
  type RefCallback,
} from "react";

import { useUserProfile } from "../queries.ts";
import { pushDismissible } from "../lib/dismissStack.ts";
import { Avatar } from "./Avatar.tsx";
import { LoadingLine } from "./Spinner.tsx";

/** Delay before a hover opens the card — long enough that a pointer merely
 * passing over a name doesn't pop one up. */
export const HOVER_OPEN_DELAY_MS = 300;
/** Grace gap before a hover-away closes the card — bridges the dead zone
 * between the trigger and the (non-contiguous, `position: fixed`) card
 * itself, so moving the pointer from one to the other never flickers shut. */
export const HOVER_CLOSE_GRACE_MS = 200;

interface Position {
  top: number;
  left: number;
}

const positionBelow = (rect: DOMRect): Position => ({ top: rect.bottom, left: rect.left });

/** One hovercard's open/close state, shared by both trigger flavors below. */
interface HoverIntentState {
  open: boolean;
  login: string | null;
  position: Position | null;
}

export interface HoverIntent extends HoverIntentState {
  /** Opens (after the intent delay, or immediately for `immediate` — focus). */
  scheduleOpen: (login: string, position: Position, immediate?: boolean) => void;
  /** Closes after the grace gap — cancelled by a `cancelClose()` in between. */
  scheduleClose: () => void;
  /** Cancels a pending `scheduleClose` — call on entering the card itself. */
  cancelClose: () => void;
  /** Closes immediately, no grace gap — Escape. */
  closeNow: () => void;
}

/**
 * Shared open/dismiss timing for every hovercard trigger: a hover-intent
 * delay before opening, a small grace gap before closing (so the pointer's
 * trip from the trigger into the card never flickers it shut), and Escape
 * dismissal per WCAG 1.4.13 (content on hover/focus must be dismissible
 * without moving the pointer) — the same requirement `ChurnWidget.tsx`'s
 * `useChurnTooltip` satisfies for its own tooltips.
 */
export const useHoverIntent = (): HoverIntent => {
  const [state, setState] = useState<HoverIntentState>({
    open: false,
    login: null,
    position: null,
  });
  const openTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const closeTimer = useRef<ReturnType<typeof setTimeout> | null>(null);

  const clearOpenTimer = (): void => {
    if (openTimer.current === null) return;
    clearTimeout(openTimer.current);
    openTimer.current = null;
  };
  const clearCloseTimer = (): void => {
    if (closeTimer.current === null) return;
    clearTimeout(closeTimer.current);
    closeTimer.current = null;
  };

  const scheduleOpen = useCallback((login: string, position: Position, immediate = false) => {
    clearCloseTimer();
    clearOpenTimer();
    if (immediate) {
      setState({ open: true, login, position });
      return;
    }
    openTimer.current = setTimeout(() => {
      setState({ open: true, login, position });
    }, HOVER_OPEN_DELAY_MS);
  }, []);

  const scheduleClose = useCallback(() => {
    clearOpenTimer();
    closeTimer.current = setTimeout(() => {
      setState((current) => ({ ...current, open: false }));
    }, HOVER_CLOSE_GRACE_MS);
  }, []);

  const cancelClose = useCallback(() => {
    clearCloseTimer();
  }, []);

  const closeNow = useCallback(() => {
    clearOpenTimer();
    clearCloseTimer();
    setState({ open: false, login: null, position: null });
  }, []);

  useEffect(() => {
    if (!state.open) return undefined;
    // Registers with the shared dismiss stack (`lib/dismissStack.ts`)
    // rather than its own independent capture listener: N independent
    // `document` capture listeners for Escape all fire on a single
    // keypress regardless of any one of them calling `stopPropagation`
    // (that only stops propagation to OTHER nodes/phases, not sibling
    // listeners already on this same node/phase) — so a tooltip open over
    // an open hovercard used to close BOTH on one Escape instead of
    // peeling off the topmost only.
    return pushDismissible(closeNow);
  }, [state.open, closeNow]);

  // Timers must never fire past unmount (a trigger removed mid-hover, e.g. a
  // comment deleted while its card is pending open).
  useEffect(
    () => () => {
      clearOpenTimer();
      clearCloseTimer();
    },
    [],
  );

  return { ...state, scheduleOpen, scheduleClose, cancelClose, closeNow };
};

/** The card's content: loading/error states, then avatar, name, login, bio-ish fields. */
const HovercardBody = ({ login }: { login: string }): ReactNode => {
  const { data, isLoading, isError } = useUserProfile(login);
  // The trigger already knows `login` before this component ever mounts, and
  // `github.com/<login>.png` (see `Avatar.tsx`'s doc) needs no fetch to show
  // — so render it immediately in the loading/error states too, rather than
  // leaving the card faceless until the separate, `gh`-backed profile fetch
  // (name/bio/company/location, below) resolves.
  if (isLoading)
    return (
      <div className="hovercard-head">
        <Avatar login={login} size={40} className="hovercard-avatar" />
        <LoadingLine text="Loading…" size="sm" className="hovercard-status loading-line-inline" />
      </div>
    );
  if (isError || !data)
    return (
      <div className="hovercard-head">
        <Avatar login={login} size={40} className="hovercard-avatar" />
        <div className="hovercard-status">@{login}</div>
      </div>
    );
  return (
    <>
      <div className="hovercard-head">
        {/* `size=40` off `github.com/<login>.png` — see `Avatar.tsx`'s doc.
            No longer reads the profile's own `avatarUrl` field: that would
            leave the avatar blank until the (separate, `gh`-backed) profile
            fetch resolves, for a picture this needs no fetch to show. */}
        <Avatar login={data.login} size={40} className="hovercard-avatar" />
        <div className="hovercard-identity">
          {data.name && <div className="hovercard-name">{data.name}</div>}
          <a
            className="hovercard-login"
            href={`https://github.com/${data.login}`}
            target="_blank"
            rel="noreferrer"
          >
            @{data.login}
          </a>
        </div>
      </div>
      {data.bio && <div className="hovercard-bio">{data.bio}</div>}
      {(data.company || data.location) && (
        <div className="hovercard-meta">
          {data.company && <div className="hovercard-meta-row">{data.company}</div>}
          {data.location && <div className="hovercard-meta-row">{data.location}</div>}
        </div>
      )}
    </>
  );
};

export interface HovercardProps {
  id: string;
  login: string;
  position: Position;
  /** Kept open while the pointer is over the card itself, not just the trigger. */
  onMouseEnter: () => void;
  onMouseLeave: () => void;
  /** Kept open while focus is inside the card (its own @login link is tabbable). */
  onFocus: () => void;
  onBlur: () => void;
}

export const Hovercard = ({
  id,
  login,
  position,
  onMouseEnter,
  onMouseLeave,
  onFocus,
  onBlur,
}: HovercardProps): ReactNode => (
  <div
    id={id}
    role="tooltip"
    className="hovercard"
    style={{ position: "fixed", top: position.top, left: position.left }}
    onMouseEnter={onMouseEnter}
    onMouseLeave={onMouseLeave}
    onFocus={onFocus}
    onBlur={onBlur}
  >
    <HovercardBody login={login} />
  </div>
);

export interface UserHoverTriggerProps {
  login: string;
  children: ReactNode;
  className?: string;
}

/**
 * Wraps any inline element (an author's name, the PR header's author span) so
 * hovering or focusing it shows that login's hovercard. `tabIndex={0}` makes
 * a plain `<span>` author name keyboard-reachable, satisfying the "focus
 * shows it too" requirement for triggers that aren't already focusable.
 */
export const UserHoverTrigger = ({
  login,
  children,
  className,
}: UserHoverTriggerProps): ReactNode => {
  const ref = useRef<HTMLSpanElement | null>(null);
  const {
    open,
    login: openLogin,
    position,
    scheduleOpen,
    scheduleClose,
    cancelClose,
  } = useHoverIntent();
  const id = useId();

  const openHere = (immediate: boolean): void => {
    const node = ref.current;
    if (!node) return;
    scheduleOpen(login, positionBelow(node.getBoundingClientRect()), immediate);
  };

  return (
    <span
      ref={ref}
      className={className}
      tabIndex={0}
      aria-describedby={open ? id : undefined}
      onMouseEnter={() => openHere(false)}
      onMouseLeave={scheduleClose}
      onFocus={() => openHere(true)}
      onBlur={scheduleClose}
    >
      <Avatar login={login} size={16} />
      {children}
      {open && openLogin && position && (
        <Hovercard
          id={id}
          login={openLogin}
          position={position}
          onMouseEnter={cancelClose}
          onMouseLeave={scheduleClose}
          onFocus={cancelClose}
          onBlur={scheduleClose}
        />
      )}
    </span>
  );
};

/** Finds the mention anchor an event target belongs to, if any. */
const mentionAnchorOf = (target: EventTarget | null): HTMLAnchorElement | null =>
  target instanceof Element ? target.closest<HTMLAnchorElement>("a.mention-link") : null;

/** `@login` -> `login` off a mention anchor's own visible text. */
const loginOf = (anchor: HTMLAnchorElement): string | null => {
  const text = anchor.textContent ?? "";
  return text.startsWith("@") ? text.slice(1) : null;
};

export interface MentionHovercards {
  /** Attach to the markdown-rendered container (the `dangerouslySetInnerHTML` element). */
  containerRef: RefCallback<HTMLElement>;
  /** Render this as a sibling of the container — it's fixed-positioned, so placement doesn't matter. */
  hovercard: ReactNode;
}

/**
 * Delegated hover/focus for `a.mention-link` anchors inside a rendered
 * markdown container: those anchors are raw HTML from
 * `dangerouslySetInnerHTML` (see `markdown.ts`), so they can never carry a
 * React `onMouseEnter`/`onFocus` of their own — one pair of native listeners
 * on the container catches every mention inside it instead.
 */
export const useMentionHovercards = (): MentionHovercards => {
  const [node, setNode] = useState<HTMLElement | null>(null);
  const { open, login, position, scheduleOpen, scheduleClose, cancelClose } = useHoverIntent();
  const id = useId();
  const containerRef = useCallback<RefCallback<HTMLElement>>((el) => setNode(el), []);

  useEffect(() => {
    if (!node) return undefined;

    const onMouseOver = (event: MouseEvent): void => {
      const anchor = mentionAnchorOf(event.target);
      if (!anchor) return;
      const anchorLogin = loginOf(anchor);
      if (!anchorLogin) return;
      scheduleOpen(anchorLogin, positionBelow(anchor.getBoundingClientRect()));
    };
    const onMouseOut = (event: MouseEvent): void => {
      if (!mentionAnchorOf(event.target)) return;
      // Moving onto the card itself is handled by the card's own
      // onMouseEnter (cancelClose) below — this fires regardless.
      scheduleClose();
    };
    const onFocusIn = (event: FocusEvent): void => {
      const anchor = mentionAnchorOf(event.target);
      if (!anchor) return;
      const anchorLogin = loginOf(anchor);
      if (!anchorLogin) return;
      scheduleOpen(anchorLogin, positionBelow(anchor.getBoundingClientRect()), true);
    };
    const onFocusOut = (event: FocusEvent): void => {
      if (!mentionAnchorOf(event.target)) return;
      scheduleClose();
    };

    node.addEventListener("mouseover", onMouseOver);
    node.addEventListener("mouseout", onMouseOut);
    node.addEventListener("focusin", onFocusIn);
    node.addEventListener("focusout", onFocusOut);
    return () => {
      node.removeEventListener("mouseover", onMouseOver);
      node.removeEventListener("mouseout", onMouseOut);
      node.removeEventListener("focusin", onFocusIn);
      node.removeEventListener("focusout", onFocusOut);
    };
  }, [node, scheduleOpen, scheduleClose]);

  const hovercard =
    open && login && position ? (
      <Hovercard
        id={id}
        login={login}
        position={position}
        onMouseEnter={cancelClose}
        onMouseLeave={scheduleClose}
        onFocus={cancelClose}
        onBlur={scheduleClose}
      />
    ) : null;

  return { containerRef, hovercard };
};

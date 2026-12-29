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
  useLayoutEffect,
  useRef,
  useState,
  type ReactNode,
  type RefCallback,
} from "react";
import { createPortal } from "react-dom";
import { css, cva, cx } from "styled-system/css";

import { useUserProfile } from "../queries.ts";
import { useWebUrl } from "../queries/auth.ts";
import { useDismissible } from "../lib/dismissStack.ts";
import { useDockCovered } from "../lib/dockCovered.ts";
import { placeTooltip, VIEWPORT_MARGIN } from "../lib/useTooltip.ts";
import { Surface } from "@/ui";
import { Avatar } from "./Avatar.tsx";
import { LoadingLine } from "./Spinner.tsx";

export type HoverSurfaceVariant = "user" | "peek" | "selectionToolbar" | "symbol" | "dependency";

export const hoverSurfaceRecipe = cva({
  base: {
    zIndex: "hovercard",
    boxSizing: "border-box",
    display: "flex",
    flexDirection: "column",
    maxHeight: "[calc(100vh - 16px)]",
    overflowY: "auto",
    whiteSpace: "normal",
  },
  variants: {
    variant: {
      user: {
        minWidth: "[min(220px, calc(100vw - 16px))]",
        maxWidth: "[min(300px, calc(100vw - 16px))]",
        paddingBlock: "4.5",
        paddingInline: "5",
        gap: "4",
      },
      peek: {
        minWidth: "[min(420px, calc(100vw - 24px))]",
        maxWidth: "[min(680px, calc(100vw - 24px))]",
        maxHeight: "[calc(100vh - 24px)]",
        paddingBlock: "4.5",
        paddingInline: "5",
        gap: "3",
      },
      selectionToolbar: {
        minWidth: "[0]",
        maxWidth: "none",
        paddingBlock: "1",
        paddingInline: "1",
        gap: "0",
      },
      symbol: {
        minWidth: "[min(220px, calc(100vw - 16px))]",
        maxWidth: "[min(560px, calc(100vw - 16px))]",
        paddingBlock: "4.5",
        paddingInline: "5",
        gap: "2",
      },
      dependency: {
        minWidth: "[min(320px, calc(100vw - 16px))]",
        maxWidth: "[min(400px, calc(100vw - 16px))]",
        paddingBlock: "4.5",
        paddingInline: "5",
        gap: "4",
      },
    },
  },
  defaultVariants: {
    variant: "user",
  },
});

const hovercardStatusClass = css({
  color: "text.muted",
});

const hovercardHeadClass = css({
  display: "flex",
  alignItems: "center",
  gap: "4.5",
});

const hovercardAvatarClass = css({
  width: "[40px]",
  height: "[40px]",
});

const hovercardIdentityClass = css({
  display: "flex",
  flexDirection: "column",
  gap: "1",
  minWidth: "[0]",
  overflow: "hidden",
});

const hovercardNameClass = css({
  fontWeight: "semibold",
  overflow: "hidden",
  textOverflow: "ellipsis",
});

const hovercardLoginClass = css({
  fontFamily: "mono",
  color: "text.muted",
  overflow: "hidden",
  textOverflow: "ellipsis",
});

const hovercardAppLabelClass = css({
  fontWeight: "semibold",
  color: "text.muted",
  textTransform: "uppercase",
  fontSize: "small",
  letterSpacing: "[0.02em]",
});

const hovercardBioClass = css({
  color: "text",
});

const hovercardMetaClass = css({
  display: "flex",
  flexDirection: "column",
  gap: "1",
  color: "text.muted",
  fontSize: "caption",
});

const hoverTriggerClass = css({
  display: "inline-flex",
  alignItems: "center",
  gap: "2",
  cursor: "default",
  borderBottomWidth: "1px",
  borderBottomStyle: "dotted",
  borderBottomColor: "transparent",
  "&:hover, &:focus-visible": {
    borderBottomColor: "text.muted",
  },
});

/** Delay before a hover opens the card — long enough that a pointer merely
 * passing over a name doesn't pop one up. */
export const HOVER_OPEN_DELAY_MS = 300;
/** Grace gap before a hover-away closes the card — bridges the dead zone
 * between the trigger and the (non-contiguous, `position: fixed`) card
 * itself, so moving the pointer from one to the other never flickers shut. */
export const HOVER_CLOSE_GRACE_MS = 200;

export const HOVER_GAP = 4;

/**
 * A hover/focus target's identity. Plain `{ login }` (the common case) means
 * "fetch `useUserProfile(login)` as before" — `kind: "bot"` means purr
 * already knows this is a `Bot` (a GitHub App), from the SAME `__typename`
 * data threaded through `ReviewCommentPayload`/`ConversationCommentPayload`/
 * `TimelineReviewEvent` (server.ts) that feeds the @-mention popup's badge —
 * and `url` is where its card should link, since `useUserProfile`'s
 * `user(login:)` GraphQL query can only ever resolve a `User`, never a
 * `Bot`: calling it for a bot would either 404 or — worse, the same
 * mislabeling bug one layer over — return a real but UNRELATED account that
 * happens to share the bot's login (`claude`, `dependabot`, `codecov`, and
 * `copilot-pull-request-reviewer` all exist as distinct real accounts
 * today, verified live).
 */
export interface HoverSubject {
  login: string;
  kind?: "bot";
  /** Only meaningful (and only ever read) when `kind === "bot"`. */
  url?: string;
}

export interface HoverIntent<T> {
  open: { subject: T; trigger: HTMLElement } | null;
  /** Opens (after the intent delay, or immediately for `immediate` — focus). */
  scheduleOpen: (subject: T, trigger: HTMLElement, immediate?: boolean) => void;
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
export function useHoverIntent<T>(): HoverIntent<T> {
  const [open, setOpen] = useState<{ subject: T; trigger: HTMLElement } | null>(null);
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

  const scheduleOpen = useCallback((subject: T, trigger: HTMLElement, immediate = false) => {
    clearCloseTimer();
    clearOpenTimer();
    if (immediate) {
      setOpen({ subject, trigger });
      return;
    }
    openTimer.current = setTimeout(() => {
      if (!trigger.isConnected) return;
      setOpen({ subject, trigger });
    }, HOVER_OPEN_DELAY_MS);
  }, []);

  const scheduleClose = useCallback(() => {
    clearOpenTimer();
    closeTimer.current = setTimeout(() => {
      setOpen(null);
    }, HOVER_CLOSE_GRACE_MS);
  }, []);

  const cancelClose = useCallback(() => {
    clearCloseTimer();
  }, []);

  const closeNow = useCallback(() => {
    clearOpenTimer();
    clearCloseTimer();
    setOpen(null);
  }, []);

  // Registers with the shared dismiss stack (`lib/dismissStack.ts`)
  // rather than its own independent capture listener: N independent
  // `document` capture listeners for Escape all fire on a single
  // keypress regardless of any one of them calling `stopPropagation`
  // (that only stops propagation to OTHER nodes/phases, not sibling
  // listeners already on this same node/phase) — so a tooltip open over
  // an open hovercard used to close BOTH on one Escape instead of
  // peeling off the topmost only.
  useDismissible(open !== null, closeNow);

  // Covered, it closes rather than coming back when it shows again.
  const covered = useDockCovered();
  if (covered && open !== null) setOpen(null);

  // Timers must never fire past unmount (a trigger removed mid-hover, e.g. a
  // comment deleted while its card is pending open).
  useEffect(
    () => () => {
      clearOpenTimer();
      clearCloseTimer();
    },
    [],
  );

  return { open, scheduleOpen, scheduleClose, cancelClose, closeNow };
}

/**
 * The portal + fixed position + `Surface kind="hovercard"` frame; `children` is
 * the card body, which must not draw a frame of its own (the surface is the
 * card). `variant` selects the surface sizing and padding preset.
 */
export const HoverSurface = ({
  trigger,
  position,
  id,
  role = "tooltip",
  "aria-label": ariaLabel,
  variant = "user",
  onPointerEnter,
  onPointerLeave,
  children,
}: {
  trigger?: HTMLElement;
  position?: { top?: number; bottom?: number; left: number; maxHeight?: number };
  id?: string;
  role?: string;
  "aria-label"?: string;
  variant?: HoverSurfaceVariant;
  onPointerEnter: () => void;
  onPointerLeave: () => void;
  children: ReactNode;
}): ReactNode => {
  // The card portals out of the dock occupant that is covered.
  const covered = useDockCovered();
  const surfaceRef = useRef<HTMLElement | null>(null);
  const triggerRef = useRef(trigger);
  triggerRef.current = trigger;

  const applyPlacement = useCallback((): void => {
    const card = surfaceRef.current;
    const anchor = triggerRef.current;
    if (!card || !anchor || !anchor.isConnected) return;

    const viewportWidth = typeof window !== "undefined" ? window.innerWidth : 1024;
    const viewportHeight = typeof window !== "undefined" ? window.innerHeight : 768;

    let cardRect = card.getBoundingClientRect();
    if (
      Number.parseFloat(card.style.left) > VIEWPORT_MARGIN &&
      cardRect.right >= viewportWidth - 1
    ) {
      card.style.left = "0px";
      cardRect = card.getBoundingClientRect();
    }

    const placed = placeTooltip(
      anchor.getBoundingClientRect(),
      { width: cardRect.width, height: cardRect.height },
      { width: viewportWidth, height: viewportHeight },
      { gap: HOVER_GAP, clampVertical: true },
    );
    card.style.top = `${placed.top}px`;
    card.style.left = `${placed.left}px`;
  }, []);

  useLayoutEffect(() => {
    applyPlacement();
  });

  useEffect(() => {
    const card = surfaceRef.current;
    if (!card || !triggerRef.current || typeof ResizeObserver === "undefined") return undefined;
    const observer = new ResizeObserver(applyPlacement);
    observer.observe(card);
    return () => observer.disconnect();
  }, [applyPlacement]);

  if (covered) return null;

  return createPortal(
    <Surface
      ref={surfaceRef}
      kind="hovercard"
      tone="card"
      data-variant={variant}
      id={id}
      role={role}
      aria-label={ariaLabel}
      className={hoverSurfaceRecipe({ variant })}
      style={
        position
          ? {
              position: "fixed",
              ...(position.bottom !== undefined
                ? { bottom: position.bottom }
                : { top: position.top }),
              left: position.left,
              ...(position.maxHeight !== undefined ? { maxHeight: position.maxHeight } : {}),
            }
          : { position: "fixed", top: 0, left: 0 }
      }
      onPointerEnter={onPointerEnter}
      onPointerLeave={onPointerLeave}
      onMouseEnter={onPointerEnter}
      onMouseLeave={onPointerLeave}
      onFocus={onPointerEnter}
      onBlur={onPointerLeave}
    >
      {children}
    </Surface>,
    document.body,
  );
};

/** The card's content: loading/error states, then avatar, name, login, bio-ish fields. */
/**
 * A confirmed `Bot`'s card: login, avatar, "GitHub App", and a link to its
 * real profile — NEVER `useUserProfile`. That route's `user(login:)` GraphQL
 * query can only ever resolve a `User`; calling it for a bot would 404 or,
 * worse, silently return a real but UNRELATED account sharing the bot's
 * login (`claude`, `dependabot`, `codecov`, `copilot-pull-request-reviewer`
 * all exist as distinct real accounts today, verified live) — the exact
 * mislabeling bug this component exists to avoid, one layer over the
 * @-mention popup's own fix for it. Its `<Avatar bot>` does ask the profile
 * route, but always for the `[bot]` login, which the server resolves through
 * REST as the bot itself.
 */
const BotHovercardBody = ({ subject }: { subject: HoverSubject }): ReactNode => {
  const webUrl = useWebUrl();
  // The URL GitHub supplied first; built on the host's origin otherwise; none while unknown.
  const href = subject.url ?? webUrl?.(`/apps/${encodeURIComponent(subject.login)}`);
  return (
    <div className={hovercardHeadClass}>
      <Avatar login={subject.login} bot size={40} className={hovercardAvatarClass} />
      <div className={hovercardIdentityClass}>
        <div data-hovercard-app-label="" className={hovercardAppLabelClass}>
          GitHub App
        </div>
        <a
          data-hovercard-login=""
          className={hovercardLoginClass}
          href={href}
          target="_blank"
          rel="noreferrer"
        >
          @{subject.login}
        </a>
      </div>
    </div>
  );
};

export const HovercardBody = ({ subject }: { subject: HoverSubject }): ReactNode => {
  const isBot = subject.kind === "bot";
  const webUrl = useWebUrl();
  // `null` (never the bot's login) keeps `useUserProfile`'s own `enabled`
  // gate off for a confirmed bot — the hook is still CALLED (React's rules
  // require that), but its query never fires, so hovering a bot's byline or
  // mention never hits the profile route.
  const { data, isLoading, isError } = useUserProfile(isBot ? null : subject.login);
  if (isBot) return <BotHovercardBody subject={subject} />;
  const login = subject.login;
  // The trigger already knows `login` before this component ever mounts, and
  // `<host>/<login>.png` (see `Avatar.tsx`'s doc) needs no fetch to show
  // — so render it immediately in the loading/error states too, rather than
  // leaving the card faceless until the separate, `gh`-backed profile fetch
  // (name/bio/company/location, below) resolves.
  if (isLoading)
    return (
      <div className={hovercardHeadClass}>
        <Avatar login={login} size={40} className={hovercardAvatarClass} />
        <LoadingLine text="Loading…" size="sm" inline />
      </div>
    );
  if (isError || !data)
    return (
      <div className={hovercardHeadClass}>
        <Avatar login={login} size={40} className={hovercardAvatarClass} />
        <div className={hovercardStatusClass}>@{login}</div>
      </div>
    );
  return (
    <>
      <div className={hovercardHeadClass}>
        {/* `size=40` off `<host>/<login>.png` — see `Avatar.tsx`'s doc.
            No longer reads the profile's own `avatarUrl` field: that would
            leave the avatar blank until the (separate, `gh`-backed) profile
            fetch resolves, for a picture this needs no fetch to show. */}
        <Avatar login={data.login} size={40} className={hovercardAvatarClass} />
        <div className={hovercardIdentityClass}>
          {data.name && <div className={hovercardNameClass}>{data.name}</div>}
          <a
            data-hovercard-login=""
            className={hovercardLoginClass}
            href={webUrl?.(`/${encodeURIComponent(data.login)}`)}
            target="_blank"
            rel="noreferrer"
          >
            @{data.login}
          </a>
        </div>
      </div>
      {data.bio && <div className={hovercardBioClass}>{data.bio}</div>}
      {(data.company || data.location) && (
        <div className={hovercardMetaClass}>
          {data.company && <div>{data.company}</div>}
          {data.location && <div>{data.location}</div>}
        </div>
      )}
    </>
  );
};

export interface HovercardProps {
  id: string;
  subject: HoverSubject;
  trigger: HTMLElement;
  /** Kept open while the pointer is over the card itself, not just the trigger. */
  onMouseEnter: () => void;
  onMouseLeave: () => void;
  /** Kept open while focus is inside the card (its own @login link is tabbable). */
  onFocus?: () => void;
  onBlur?: () => void;
}

export const Hovercard = ({
  id,
  subject,
  trigger,
  onMouseEnter,
  onMouseLeave,
}: HovercardProps): ReactNode => (
  <HoverSurface
    id={id}
    trigger={trigger}
    onPointerEnter={onMouseEnter}
    onPointerLeave={onMouseLeave}
  >
    <HovercardBody subject={subject} />
  </HoverSurface>
);

export interface UserHoverTriggerProps {
  login: string;
  /** Set when this byline is already known to be a `Bot` (GitHub App) — see `HoverSubject`'s own doc. */
  kind?: "bot";
  /** The bot's real profile — only meaningful (and only ever read) alongside `kind: "bot"`. */
  url?: string;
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
  kind,
  url,
  children,
  className,
}: UserHoverTriggerProps): ReactNode => {
  const ref = useRef<HTMLSpanElement | null>(null);
  const hover = useHoverIntent<HoverSubject>();
  const id = useId();

  const openHere = (immediate: boolean): void => {
    const node = ref.current;
    if (!node) return;
    hover.scheduleOpen({ login, kind, url }, node, immediate);
  };

  return (
    <span
      ref={ref}
      className={cx(hoverTriggerClass, className)}
      data-hover-user={login}
      tabIndex={0}
      aria-describedby={hover.open ? id : undefined}
      onMouseEnter={() => openHere(false)}
      onMouseLeave={hover.scheduleClose}
      onFocus={() => openHere(true)}
      onBlur={hover.scheduleClose}
    >
      <Avatar login={login} bot={kind === "bot"} size={16} />
      {children}
      {hover.open && (
        <HoverSurface
          id={id}
          trigger={hover.open.trigger}
          onPointerEnter={hover.cancelClose}
          onPointerLeave={hover.scheduleClose}
        >
          <HovercardBody subject={hover.open.subject} />
        </HoverSurface>
      )}
    </span>
  );
};

/** Finds the mention anchor an event target belongs to, if any. */
const mentionAnchorOf = (target: EventTarget | null): HTMLAnchorElement | null => {
  const anchor = target instanceof Element ? target.closest("a") : null;
  return anchor?.classList.contains("mention-link") ? anchor : null;
};

/** `@login` -> `login` off a mention anchor's own visible text. */
const loginOf = (anchor: HTMLAnchorElement): string | null => {
  const text = anchor.textContent ?? "";
  return text.startsWith("@") ? text.slice(1) : null;
};

/**
 * A mention anchor's `HoverSubject`, entirely from attributes ALREADY on the
 * anchor — no separate lookup needed. `markdown.ts`'s `linkifyMentions`
 * resolves every mention's `href` via `resolveMentionUrl`/`resolveUrl`
 * (this PR's own confirmed participant data first, the well-known-bots
 * list otherwise — see `lib/mentionLinks.ts`), and a `Bot`'s `href` there
 * is ALWAYS `https://<server>/apps/<slug>` (GitHub's own `Bot.url`
 * convention for every GitHub App, on github.com and Enterprise servers
 * alike) — never true for a plain `User`'s `https://<server>/<login>`. Reusing that already-correct href
 * as the bot signal keeps this in lockstep with the linkifier by
 * construction, rather than re-deriving "is this a bot" a second way that
 * could drift from it.
 */
const isAppUrl = (href: string): boolean => {
  try {
    const url = new URL(href);
    return url.protocol === "https:" && /^\/apps\/[^/]+\/?$/.test(url.pathname);
  } catch {
    return false;
  }
};

const subjectOf = (anchor: HTMLAnchorElement): HoverSubject | null => {
  const login = loginOf(anchor);
  if (!login) return null;
  const href = anchor.getAttribute("href") ?? "";
  if (isAppUrl(href)) return { login, kind: "bot", url: href };
  return { login };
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
  const { open, scheduleOpen, scheduleClose, cancelClose } = useHoverIntent<HoverSubject>();
  const id = useId();
  const containerRef = useCallback<RefCallback<HTMLElement>>((el) => setNode(el), []);

  useEffect(() => {
    if (!node) return undefined;

    const onMouseOver = (event: MouseEvent): void => {
      const anchor = mentionAnchorOf(event.target);
      if (!anchor) return;
      const anchorSubject = subjectOf(anchor);
      if (!anchorSubject) return;
      scheduleOpen(anchorSubject, anchor);
    };
    const onMouseOut = (event: MouseEvent): void => {
      if (!mentionAnchorOf(event.target)) return;
      scheduleClose();
    };
    const onFocusIn = (event: FocusEvent): void => {
      const anchor = mentionAnchorOf(event.target);
      if (!anchor) return;
      const anchorSubject = subjectOf(anchor);
      if (!anchorSubject) return;
      scheduleOpen(anchorSubject, anchor, true);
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

  const hovercard = open ? (
    <HoverSurface
      id={id}
      trigger={open.trigger}
      onPointerEnter={cancelClose}
      onPointerLeave={scheduleClose}
    >
      <HovercardBody subject={open.subject} />
    </HoverSurface>
  ) : null;

  return { containerRef, hovercard };
};

// The repo-level tab strip: one tab per open PR. Deliberately a plain tab
// bar, not Dockview — PR tabs never split or float, and a fixed strip is the
// clearer UX; Dockview earns its keep at the PR level (see PrDock). Clicking
// a tab re-activates that PR with the exact UI state it was left in; closing
// one drops its state (openTab/closeTab in the store).
//
// The tab indicator (#4 of the indicators design) rides on top of this same
// strip: `useActivity` polls every open tab's activity feed (not just the
// active one — that's what lets an INACTIVE tab earn a dot at all), and a
// tab's dot/tooltip are pure derivations of that feed against the store's
// per-tab watermark (`lib/activity.ts`, `store.lastSeen`).
//
// Tabs are REORDERABLE, by pointer drag (mouse, touch or pen — one set of
// pointer handlers, no dnd library and deliberately not Dockview's dnd, which
// is about docking panels into groups, not permuting a fixed strip) or from
// the keyboard with ⌥⇧←/→. Both funnel into the store's `moveTab`, and
// nothing is committed until the drop — see `TabDrag` below.

import {
  memo,
  useCallback,
  useEffect,
  useRef,
  useState,
  type KeyboardEvent,
  type PointerEvent as ReactPointerEvent,
  type ReactNode,
} from "react";
import type { PrActivityPayload, PrRefPayload } from "@purr/api-types";

import { openPr } from "../actions.ts";
import { tabActivity, eventLine, type DotKind, type LastSeenMark } from "../lib/activity.ts";
import { samePrRef } from "../lib/hash.ts";
import { isTrackedActivity } from "../lib/tabCard.ts";
import { identityAddsNothing, identityFromActivity } from "../lib/tabIdentity.ts";
import {
  autoscrollDirection,
  AUTOSCROLL_INTERVAL_MS,
  AUTOSCROLL_STEP_PX,
  dropIndexAt,
  DRAG_THRESHOLD_PX,
  shiftExtents,
  type TabExtent,
} from "../lib/tabReorder.ts";
import { useFocusGrace } from "../lib/useFocusGrace.ts";
import {
  useActivity,
  useSessionIdentities,
  useStripViewerLogin,
  useTabIdentities,
} from "../queries.ts";
import {
  closeTab,
  markSeen,
  moveTab,
  openExclusiveModal,
  prTabKey,
  showLanding,
  toast,
  upsertTabIdentity,
  useUi,
} from "../store.ts";
import { TabCard } from "./TabCard.tsx";
import { Tooltip } from "./Tooltip.tsx";

const label = ({ repo, number }: PrRefPayload): string => `${repo}#${number}`;

const title = ({ owner, repo, number }: PrRefPayload): string => `${owner}/${repo}#${number}`;

/** How long the window must stay focused before an active tab's poll-driven
 * advance resumes — design §4.3's "coming back to the window" guard. */
const FOCUS_GRACE_MS = 5000;

/** Default hover-intent delay for a tab's card (matches the browser-`title`
 * convention `useTooltip` itself defaults to) — and what the "warm window"
 * (see `useWarmHoverDelay` below) falls back to once nothing is open/just
 * closed. */
const DEFAULT_HOVER_DELAY_MS = 400;

/** How long after a tab's card closes an adjacent one still gets the
 * instant-open treatment — design §3's "sliding along the strip should feel
 * like one tooltip following the pointer, not five intent timers". */
const WARM_WINDOW_MS = 300;

/**
 * The tab strip's shared hover-intent delay: 0ms while any tab's card is
 * open, or for `WARM_WINDOW_MS` after the last one closed; the ordinary
 * `DEFAULT_HOVER_DELAY_MS` otherwise. Driven by `Tooltip`'s `onOpenChange`
 * (purely an observability hook, no effect on dismissal) rather than by
 * hovering the tab DOM nodes directly — `Tooltip` already owns the
 * open/close decision, and duplicating it here off raw mouse events would
 * drift the moment either one's timing changed.
 */
const useWarmHoverDelay = (): {
  hoverDelayMs: number;
  onCardOpenChange: (key: string, open: boolean) => void;
} => {
  const [hoverDelayMs, setHoverDelayMs] = useState(DEFAULT_HOVER_DELAY_MS);
  const openCards = useRef<Set<string>>(new Set());
  const cooldown = useRef<ReturnType<typeof setTimeout> | null>(null);

  const scheduleCooldown = (): void => {
    if (cooldown.current) clearTimeout(cooldown.current);
    cooldown.current = setTimeout(() => setHoverDelayMs(DEFAULT_HOVER_DELAY_MS), WARM_WINDOW_MS);
  };

  // `useCallback([])`, and it has to be: this is a prop on every memoized
  // `PrTab`, so a fresh closure per render would invalidate all of them on
  // every single `pointermove` and quietly undo the memoization. Safe with no
  // deps — it only touches refs and a setter, all of which are stable.
  const onCardOpenChange = useCallback((key: string, open: boolean): void => {
    if (cooldown.current) {
      clearTimeout(cooldown.current);
      cooldown.current = null;
    }
    if (open) {
      openCards.current.add(key);
      setHoverDelayMs(0);
      return;
    }
    openCards.current.delete(key);
    if (openCards.current.size > 0) return;
    scheduleCooldown();
  }, []);

  // A belt-and-suspenders prune keyed on `tabs` used to live here, for a
  // tab removed from the strip while its card was open. Removed: it was an
  // unkillable mutation survivor because `Tooltip`'s own unmount effect
  // (see its doc) already calls `onCardOpenChange(key, false)` for that
  // EXACT case — every path that can ever add a key to `openCards` (a
  // real open) is paired with a path that removes it (a real close OR an
  // unmount while open), both owned by `Tooltip` itself, so a second,
  // independent removal keyed on the tab LIST here never had a scenario of
  // its own to prove it did anything. If `Tooltip`'s unmount effect ever
  // stops covering this, the regression test below
  // ("warm window recovers after a tab is CLOSED …") will fail without it.

  useEffect(
    () => () => {
      if (cooldown.current) clearTimeout(cooldown.current);
    },
    [],
  );

  return { hoverDelayMs, onCardOpenChange };
};

/**
 * One in-progress reorder gesture. Held as BOTH a ref (the live truth the
 * window-level pointer listeners read and write, so they never close over a
 * stale copy) and a state mirror (what the strip renders) — see
 * `PrTabs`'s `setGesture`.
 *
 * Nothing is committed to the store until the drop: `moveTab` is called once,
 * from `pointerup`, which is what makes every cancel — Escape,
 * `pointercancel`, the strip's composition changing, an unmount — a cancel with
 * no undo to perform. Abandoning the gesture IS restoring the order.
 */
interface TabDrag {
  /** Strip index of the tab under the pointer when the press began. */
  from: number;
  /** The one pointer this gesture belongs to; a second finger is ignored. */
  pointerId: number;
  /** `clientX` at `pointerdown` — the origin both the threshold and the
   * dragged tab's transform are measured from. Walked BACK by every
   * autoscroll tick (see `scrollBy`), so `dx` keeps naming the offset that
   * holds the tab under the pointer as the strip slides beneath it. */
  startX: number;
  /** Horizontal travel since `startX`, for that transform. */
  dx: number;
  /** Where a drop right now would land the tab, in `moveTab`'s splice terms
   * (`lib/tabReorder.ts#dropIndexAt`). Equal to `from` until the pointer
   * leaves the source tab. */
  to: number;
  /** False until the pointer has travelled `DRAG_THRESHOLD_PX`: below that
   * this is still a CLICK, and must activate the tab as it always did. */
  dragging: boolean;
  /** The pointer's last known `clientX`. Autoscroll re-derives `to` from it on
   * every tick — the strip moves under a pointer that isn't itself moving, so
   * there is no `pointermove` to recompute from. */
  clientX: number;
  /** Which way autoscroll should currently be scrolling, or 0 for "nothing to
   * do at all" — see `autoscrollFor`. Carried on the gesture rather than
   * recomputed inside the interval, so the interval is only ARMED while it has
   * real work: a drag across the middle of the strip, or any drag on a strip
   * that does not overflow, schedules nothing and measures nothing. */
  autoscroll: -1 | 0 | 1;
}

/** The dot itself — colored by `kind` (the highest-priority unseen event's
 * bucket, see `lib/activity.ts#dotKind`), theme colors applied in CSS. */
const TabIndicator = ({ kind }: { kind: DotKind }): ReactNode => (
  <span className={`pr-tab-dot pr-tab-dot-${kind}`} aria-hidden="true" />
);

/** What one `PrTab` needs. Every field is either a primitive or a reference
 * that is stable across a `pointermove` — see `PrTab`'s own doc. */
interface PrTabProps {
  tab: PrRefPayload;
  /** Strip position, for `onTabPointerDown`'s `from`. */
  index: number;
  /** `prTabKey(tab)`, computed once by the parent rather than twice. */
  tabKey: string;
  active: boolean;
  /** Whether this tab is the strip's single roving tab stop. */
  roving: boolean;
  payload: PrActivityPayload | undefined;
  mark: LastSeenMark | undefined;
  viewerLogin: string | null;
  /** The persisted snapshot's title, if any — the live one wins when present. */
  identityTitle: string | undefined;
  hoverDelayMs: number;
  suppressed: boolean;
  dragged: boolean;
  /** Horizontal offset for the dragged tab's transform; 0 for every other tab,
   * so a move does not invalidate them. */
  dx: number;
  dropSide: "" | " drop-before" | " drop-after";
  onCardOpenChange: (key: string, open: boolean) => void;
  onTabPointerDown: (event: ReactPointerEvent<HTMLElement>, from: number, tabKey: string) => void;
  onActivate: (tab: PrRefPayload) => void;
  /** `keyboard` distinguishes Enter/Space on the × from a real mouse click. */
  onClose: (tab: PrRefPayload, keyboard: boolean) => void;
}

/**
 * One tab of the strip, MEMOIZED — and that is the point of it being its own
 * component rather than an inline block in the map.
 *
 * A drag sets React state on every `pointermove` (the gesture's `dx` and its
 * target), so the strip re-rendered its whole subtree ~60 times a second: two
 * `Tooltip`s per tab plus the "+"/Browse pair, 2N+2 components per move, for a
 * gesture where at most three tabs actually look any different. With `memo` and
 * the prop split in the map below (`dx` zero for everyone but the dragged tab,
 * `dropSide` empty for everyone but the indicator's target), a move re-renders
 * the dragged tab, the tab gaining the line, and the tab losing it — nothing else.
 *
 * Every callback prop is a stable `useCallback` in the parent; passing inline
 * closures here would defeat `memo` completely and silently.
 */
const PrTab = memo(
  ({
    tab,
    index,
    tabKey,
    active,
    roving,
    payload,
    mark,
    viewerLogin,
    identityTitle,
    hoverDelayMs,
    suppressed,
    dragged,
    dx,
    dropSide,
    onCardOpenChange,
    onTabPointerDown,
    onActivate,
    onClose,
  }: PrTabProps): ReactNode => {
    // ONE decision drives the dot's color AND its aria-label suffix — see
    // `tabActivity`'s own doc for the "dot lit, tooltip empty" inconsistency
    // this replaces. The card (below) derives its OWN unseen-lines block from
    // the same payload/mark/viewerLogin, just capped lower (`buildTabCard`'s
    // `CARD_MAX_UNSEEN_LINES`) — there is no second tooltip, so this is only
    // ever asked for `kind`/`unseenCount`.
    const { kind, unseenCount, showDot } = tabActivity(payload, mark, viewerLogin);
    // The label's title: the LIVE one when the poller is tracking this tab,
    // else the persisted snapshot's. Deliberately never the cached session's
    // directly — a session landing writes the snapshot (`useSessionIdentities`),
    // so the label only ever changes when the title actually changed upstream.
    // No swap, no jump.
    const tabTitle = (isTrackedActivity(payload) ? payload?.title : undefined) ?? identityTitle;
    // Ref FIRST, so the announced name is stable across the title arriving;
    // then the title; then the dot's suffix, exactly as before.
    const named = tabTitle ? `${title(tab)} — ${tabTitle}` : title(tab);
    const ariaLabel = !showDot
      ? named
      : unseenCount > 0
        ? `${named} · ${unseenCount} new`
        : `${named} · new`;
    return (
      <Tooltip
        content={
          <TabCard
            tab={tab}
            activity={payload}
            mark={mark}
            viewerLogin={viewerLogin}
            active={active}
          />
        }
        className="tooltip-wide"
        hoverDelayMs={hoverDelayMs}
        // A drag crosses every tab between grab and drop; without this, each
        // one pops its 360px card open over the strip the user is aiming at
        // (instantly, thanks to the warm window).
        suppressed={suppressed}
        onOpenChange={(open) => onCardOpenChange(tabKey, open)}
      >
        <div
          role="tab"
          aria-selected={active}
          aria-label={ariaLabel}
          data-tab-key={tabKey}
          tabIndex={roving ? 0 : -1}
          className={`pr-tab${active ? " active" : ""}${dragged ? " dragging" : ""}${dropSide}`}
          // The dragged tab follows the pointer horizontally — chosen over
          // reflowing the strip live because it keeps the drop geometry
          // (`dragExtentsRef`) fixed for the whole gesture, so the target
          // can't oscillate under a stationary pointer.
          style={dragged ? { transform: `translateX(${dx}px)` } : undefined}
          onPointerDown={(event) => onTabPointerDown(event, index, tabKey)}
          onClick={() => onActivate(tab)}
          onAuxClick={(event) => {
            if (event.button === 1) onClose(tab, false);
          }}
          onKeyDown={(event) => {
            // Guard against a KEYDOWN BUBBLED UP from the nested `×` button (a
            // real DOM child, not just visually nested): pressing Enter on a
            // focused button also triggers the browser's own synthesized click
            // as ITS default action, dispatched only after every keydown
            // listener up the tree has run — so without this guard,
            // `preventDefault` here cancelled that click (silently swallowing
            // `closeTab`) and activated the PR instead of closing the tab the
            // user was actually focused on.
            if (event.target !== event.currentTarget) return;
            if (event.key === "Enter" || event.key === " ") {
              event.preventDefault();
              onActivate(tab);
            }
          }}
        >
          {kind && <TabIndicator kind={kind} />}
          {/* Two spans: the mono `repo#N` — the part that never changes width,
              and what multi-repo strips need — then the title, CSS-truncated
              (never measured; the full text is one hover away on the card and
              in the `aria-label`). */}
          <span className="pr-tab-label">
            <span className="pr-tab-ref">{label(tab)}</span>
            {tabTitle && <span className="pr-tab-title">{tabTitle}</span>}
          </span>
          {/* Suppressed mid-drag for the same reason as the card above: the
              pointer sweeps straight over other tabs' × buttons. */}
          <Tooltip content={`Close ${title(tab)}`} suppressed={suppressed}>
            <button
              type="button"
              className="pr-tab-close"
              aria-label={`Close ${title(tab)}`}
              onClick={(event) => {
                event.stopPropagation();
                // Enter/Space on a focused button reports `detail: 0`; a real
                // pointer click reports >= 1. See `onClose` in the parent for
                // why only the keyboard case refocuses a neighbour.
                onClose(tab, event.detail === 0);
              }}
            >
              ×
            </button>
          </Tooltip>
        </div>
      </Tooltip>
    );
  },
);
PrTab.displayName = "PrTab";

export const PrTabs = (): ReactNode => {
  const tabs = useUi((state) => state.tabs);
  const pr = useUi((state) => state.pr);
  const lastSeen = useUi((state) => state.lastSeen);
  const identities = useUi((state) => state.identities);
  // The strip's ONE identity spend: a single batched call for every tab this
  // page session has not asked about yet, plus one retry when GitHub comes
  // back. Never a request per tab, never a request on hover, and never a
  // session build — see `useTabIdentities`.
  useTabIdentities(tabs);
  // Free: every tab whose session is already in the cache writes its own
  // snapshot, so the richest source purr has wins the label and the card.
  useSessionIdentities(tabs);
  const activityQuery = useActivity(tabs);
  const activity = activityQuery.data;
  // The fetch time of the CURRENTLY DISPLAYED `activity` (react-query's own
  // bookkeeping) — ms epoch, 0 until the first successful fetch lands.
  const activityFetchedAt = activityQuery.dataUpdatedAt;
  const settled = useFocusGrace(FOCUS_GRACE_MS);
  const activeKey = pr ? prTabKey(pr) : null;
  // The card's (and the dot's) viewer-relative wording needs a login for
  // an INACTIVE tab too — see `useStripViewerLogin`'s own doc for why this
  // replaces the old active-tab-only read.
  const viewerLogin = useStripViewerLogin(tabs, activeKey);
  const { hoverDelayMs, onCardOpenChange } = useWarmHoverDelay();
  const navRef = useRef<HTMLElement | null>(null);
  // Set true by the × button's own `onClick` just before `closeTab` — the
  // effect below (keyed on `tabs`, so it fires once the strip has actually
  // re-rendered without the closed tab) then focuses whichever tab is now
  // roving (`tabIndex={0}`), so a keyboard user closing a tab lands back on
  // an adjacent tab rather than losing focus to `document.body`.
  const focusRovingAfterCloseRef = useRef(false);
  // The in-flight reorder gesture, twice over — see `TabDrag`'s own doc for
  // why the ref is the truth and the state is only what gets painted.
  const dragRef = useRef<TabDrag | null>(null);
  const [drag, setDrag] = useState<TabDrag | null>(null);
  // The tab rects, snapshotted at `pointerdown` and thereafter only SHIFTED —
  // never re-measured — by however far autoscroll has scrolled the strip
  // (`shiftExtents`; see `lib/tabReorder.ts` for why re-measuring is not an
  // option once a tab carries a transform).
  const dragExtentsRef = useRef<readonly TabExtent[]>([]);
  /**
   * Which tabs' next synthesised click must be swallowed, by `prTabKey`. A SET
   * KEYED BY TAB, and it has to be: this was one boolean, and two pointers can
   * be producing clicks at the same time — a second finger pressing another tab
   * while a drag runs. One flag meant whichever click arrived first consumed it
   * and the other tab activated, so a single gesture could both reorder the
   * strip AND switch PRs; and if the live gesture happened to end where it
   * began it cleared the flag outright, letting the ignored finger's tab
   * activate.
   *
   * Keyed by tab rather than by `pointerId` because a `click` does not reliably
   * carry one: jsdom's is a plain `MouseEvent`, and a synthesised
   * `element.click()` (some assistive tech) has no pointer at all — whereas the
   * tab a click lands on is always known. Entries are added by the three things
   * that mean "this tab's click is not an activation" (an ignored press, a drop
   * that moved, a cancel) and consumed by that tab's own click.
   *
   * Cannot go stale into a genuine activation: a press that starts a FRESH
   * gesture clears the whole set, and a press always precedes the click it
   * would otherwise eat.
   */
  const suppressedClicksRef = useRef<Set<string>>(new Set());
  // `prTabKey` of a tab a keyboard move must re-focus once the strip has
  // re-rendered in the new order. React reorders the existing DOM nodes (the
  // keys are stable) rather than recreating them, but an `insertBefore` of a
  // FOCUSED node is a remove-then-insert per spec, and real browsers do drop
  // focus on it — that is precisely why the DOM added `moveBefore()` (a
  // state-preserving atomic move) as a separate API. jsdom does NOT model the
  // blur, so removing this line leaves the keyboard-move test below green:
  // an acknowledged mutation survivor, kept because the behaviour it protects
  // is a real-browser one the test environment cannot reproduce.
  const refocusTabKeyRef = useRef<string | null>(null);
  // The strip's one live region: a reorder is a change a sighted user reads
  // off the strip itself, and nobody else would otherwise be told about.
  // Written in TWO commits per move — see `announceMove`.
  const [announcement, setAnnouncement] = useState("");
  // The text the effect below is about to put in the live region, and the
  // counter that wakes it. See `announceMove` for why one `setState` is not
  // enough.
  const pendingAnnouncementRef = useRef<string | null>(null);
  const [announceTick, setAnnounceTick] = useState(0);

  useEffect(() => {
    if (!focusRovingAfterCloseRef.current) return;
    focusRovingAfterCloseRef.current = false;
    const roving = navRef.current?.querySelector<HTMLElement>('[role="tab"][tabindex="0"]');
    roving?.focus();
  }, [tabs]);

  useEffect(() => {
    const key = refocusTabKeyRef.current;
    if (!key) return;
    refocusTabKeyRef.current = null;
    // Keyed on `data-tab-key`, not on the roving `tabindex="0"`: a moved tab
    // keeps focus whether or not it is the ACTIVE one, and only the active
    // one (or the first tab, on the landing) is ever the roving stop.
    navRef.current?.querySelector<HTMLElement>(`[role="tab"][data-tab-key="${key}"]`)?.focus();
  }, [tabs]);

  /** Both writers of the gesture at once — the ref the window listeners
   * read, and the state the strip paints. */
  const setGesture = useCallback((next: TabDrag | null): void => {
    dragRef.current = next;
    setDrag(next);
  }, []);

  /**
   * Ends the gesture without committing anything — Escape, `pointercancel`,
   * the strip's composition changing under it, or unmount. A drag that got
   * past the threshold still suppresses its synthesised click: the user asked
   * to abandon the gesture, not to activate the tab they happened to press on.
   *
   * Component-scoped rather than defined inside the pointer effect, because
   * the Escape effect (a separate one now, so Escape is only intercepted once
   * a drag is REAL) needs the same function.
   */
  const cancelGesture = (): void => {
    const current = dragRef.current;
    if (!current) return;
    // The GESTURE'S OWN tab, never a blanket suppression. A cancel is often
    // triggered by something else entirely — a second finger tapping another
    // tab's `×` changes `tabs`, which cancels through the pointer effect's
    // cleanup — and a global flag then ate the next genuine click anywhere on
    // the strip. `tabs` is the strip as it was when this closure was made,
    // which is the strip `from` indexes.
    if (current.dragging) {
      const dragged = tabs[current.from];
      if (dragged) suppressedClicksRef.current.add(prTabKey(dragged));
    }
    setGesture(null);
  };

  /**
   * Announces a completed move — polite, once per move, and only for a move
   * that really changed the order (a drop back where it started says nothing).
   * Positional rather than "moved right": a drag can cross several tabs at
   * once, and the position is what tells a keyboard user whether to press
   * again. Named, so the announcement identifies WHICH tab moved on a strip
   * where several look alike.
   *
   * CLEARED FIRST, then filled from the effect below — two commits, not one,
   * and that is the whole point. A polite live region whose text is rewritten
   * to the value it already holds mutates no DOM node at all, so screen
   * readers announce NOTHING. Naming the tab makes that collision rarer but
   * NOT impossible: closing and reopening a tab shifts positions without
   * announcing anything, so the same tab really can land on the same position
   * twice in a row with no announcement between (e.g. move A to position 2 of
   * 3, close a tab, open one, move A to position 2 of 3 again). Emptying the
   * region and refilling it guarantees a mutation for EVERY move regardless
   * of what the text says, which is the only version of "once per move" that
   * does not depend on the text happening to differ.
   */
  const announceMove = (ref: PrRefPayload, to: number, total: number): void => {
    pendingAnnouncementRef.current = `${title(ref)} moved to position ${to + 1} of ${total}`;
    setAnnouncement("");
    setAnnounceTick((tick) => tick + 1);
  };

  // The second half of `announceMove`: refills the (just-emptied) region.
  // Keyed on the tick rather than on the text, so two identical
  // announcements in a row still land as two separate DOM mutations.
  useEffect(() => {
    const text = pendingAnnouncementRef.current;
    if (text === null) return;
    pendingAnnouncementRef.current = null;
    setAnnouncement(text);
  }, [announceTick]);

  /** Commits a move and announces it — the one path both the drop and the
   * keyboard chord go through, so neither can grow a behaviour the other
   * lacks. `moveTab` itself is a no-op for an unchanged order, but the
   * announcement must be skipped too, hence the checks here. */
  const commitMove = (from: number, to: number): void => {
    if (from === to) return;
    if (to < 0 || to >= tabs.length) return;
    const moved = tabs[from];
    if (!moved) return;
    moveTab(from, to);
    announceMove(moved, to, tabs.length);
  };

  /**
   * Starts a reorder gesture — ARMED, not yet dragging: below
   * `DRAG_THRESHOLD_PX` of travel this is still a click, and the tab
   * activates exactly as it always did.
   *
   * Never from the `×` (a real button nested inside the tab, so its
   * pointerdown bubbles through here) and never from a non-primary button —
   * middle click already closes the tab (`onAuxClick`), and the secondary
   * button belongs to the context menu. Touch and pen need no separate path:
   * both report `button === 0` on a primary press.
   */
  // Stable for `PrTab`'s `memo` (see `onCardOpenChange` above); reads refs and
  // `setGesture` only, so it needs no deps.
  const onTabPointerDown = useCallback(
    (event: ReactPointerEvent<HTMLElement>, from: number, tabKey: string): void => {
      // A gesture is already live — a second finger landing on another tab, or a
      // mouse button pressed during a touch drag. Ignore this press outright
      // rather than letting it REPLACE the gesture, which is what used to happen:
      // the first drag's drop was silently lost, and the second pointer's release
      // click-activated whichever tab it had landed on. THIS tab's click is
      // swallowed too — independently of whatever the live gesture goes on to
      // do — so an ignored press is ignored end to end.
      if (dragRef.current) {
        suppressedClicksRef.current.add(tabKey);
        return;
      }
      // Cleared here, not only where a click consumes it: a drag that ends
      // outside the strip synthesises no click at all, and an entry left behind
      // would go on to swallow the next REAL activation of that tab. Safe to
      // clear wholesale — no gesture is live, so no pending suppression can
      // still be owed to anyone.
      suppressedClicksRef.current.clear();
      if (event.button !== 0) return;
      if (event.target instanceof Element && event.target.closest(".pr-tab-close")) return;
      const nav = navRef.current;
      if (!nav) return;
      dragExtentsRef.current = Array.from(nav.querySelectorAll<HTMLElement>('[role="tab"]')).map(
        (element) => {
          const rect = element.getBoundingClientRect();
          return { left: rect.left, right: rect.right };
        },
      );
      setGesture({
        from,
        pointerId: event.pointerId,
        startX: event.clientX,
        dx: 0,
        to: from,
        dragging: false,
        clientX: event.clientX,
        // Nothing is a drag yet, so nothing can be autoscrolling yet.
        autoscroll: 0,
      });
    },
    [setGesture],
  );

  /**
   * Activating a tab from a click or Enter/Space. Swallows the click the browser
   * synthesises after a drag that MOVED this tab, after a cancel, or for a press
   * that was ignored because another gesture was already live — see
   * `suppressedClicksRef`. `Set.delete` is the consume and the test at once: it
   * reports whether the entry was there, and removes it either way.
   */
  const onActivate = useCallback((tab: PrRefPayload): void => {
    if (suppressedClicksRef.current.delete(prTabKey(tab))) return;
    openPr(tab);
  }, []);

  /**
   * Closing a tab, from the × or a middle click. `keyboard` (Enter/Space on the
   * focused ×) additionally refocuses whichever tab is now roving, so a keyboard
   * user lands on an adjacent tab instead of `document.body`. A POINTER close
   * deliberately does not: `useTooltip`'s focus path opens a card with NO delay
   * and skips its own pointer-geometry backstop while
   * `document.activeElement === trigger`, so refocusing unconditionally popped
   * the neighbour's 360px card open and parked it there after an ordinary mouse
   * click, until the pointer happened to cross that tab.
   */
  const onClose = useCallback((tab: PrRefPayload, keyboard: boolean): void => {
    if (keyboard) focusRovingAfterCloseRef.current = true;
    closeTab(tab);
  }, []);

  /**
   * Whether — and which way — a drag whose pointer is at `clientX` should be
   * autoscrolling the strip right now. `0` for every case with nothing to do:
   * the pointer is across the middle, the strip does not overflow at all, or it
   * is already scrolled hard against the end the pointer is asking for.
   *
   * Evaluated on each `pointermove` and after each tick that really scrolled,
   * NOT inside the interval. That is what keeps a drag across the middle of the
   * strip — the common case — from arming a 16ms timer that would force a
   * layout (`getBoundingClientRect`) and attempt a `scrollLeft` write sixty
   * times a second to conclude there was nothing to do.
   */
  const autoscrollFor = (clientX: number): -1 | 0 | 1 => {
    const nav = navRef.current;
    if (!nav) return 0;
    const maxScroll = nav.scrollWidth - nav.clientWidth;
    if (maxScroll <= 0) return 0;
    const rect = nav.getBoundingClientRect();
    const direction = autoscrollDirection(clientX, { left: rect.left, right: rect.right });
    if (direction === -1 && nav.scrollLeft <= 0) return 0;
    if (direction === 1 && nav.scrollLeft >= maxScroll) return 0;
    return direction;
  };

  /**
   * Applies one autoscroll tick's worth of scrolling to the strip and folds
   * the consequences back into the gesture: the snapshot shifts by however far
   * the strip ACTUALLY scrolled (the DOM clamps `scrollLeft`, so asking for
   * more than there is scrolls less), `startX` walks back by the same amount
   * so the dragged tab stays under the pointer, and `to` is re-derived — the
   * strip moved under a stationary pointer, so no `pointermove` will do it.
   */
  const scrollBy = (direction: -1 | 1): void => {
    const nav = navRef.current;
    const current = dragRef.current;
    if (!nav || !current) return;
    const before = nav.scrollLeft;
    nav.scrollLeft = before + direction * AUTOSCROLL_STEP_PX;
    const delta = nav.scrollLeft - before;
    if (delta === 0) return;
    dragExtentsRef.current = shiftExtents(dragExtentsRef.current, delta);
    const startX = current.startX - delta;
    const target = dropIndexAt(current.clientX, dragExtentsRef.current);
    setGesture({
      ...current,
      startX,
      dx: current.clientX - startX,
      to: target === -1 ? current.from : target,
      // Re-asked now that `scrollLeft` has moved: reaching the far end returns
      // 0 and disarms the interval, rather than leaving it ticking against a
      // clamp for as long as the pointer stays in the zone.
      autoscroll: autoscrollFor(current.clientX),
    });
  };

  const dragActive = drag !== null;
  // Only a gesture PAST the threshold cancels on Escape, autoscrolls, paints,
  // and silences the cards — an armed-but-still-a-click press must look and
  // behave like nothing happened at all.
  const dragging = drag !== null && drag.dragging;
  /**
   * The gesture's pointer listeners, on `window` rather than via
   * `setPointerCapture`: the pointer routinely leaves the tab (and the strip)
   * mid-drag, and a capture that the browser implicitly releases — a
   * long-press context menu, a touch the browser reclaims for a pan — would
   * strand the gesture with no `pointerup` to end it. Registered only while a
   * gesture is armed, and keyed on the BOOLEAN so a re-register doesn't
   * happen on every single `pointermove`; the handlers read `dragRef` for the
   * live values.
   *
   * `tabs` IS a dependency, and the cleanup cancels the whole gesture rather
   * than only nulling the ref. Both halves of that matter. A tab opening or
   * closing mid-drag is entirely reachable — `useSessionErrorEscape` closing a
   * sibling tab whose session failed, a middle click, `openPrBackground` from
   * the dashboard — and `from`/`to` are INDICES: a change anywhere at or
   * before `from` silently re-points it at a different tab, so re-snapshotting
   * the geometry would fix the rects and still commit the wrong move. Cancel
   * is the only answer that cannot move a tab the user never grabbed.
   *
   * Nulling the ref alone (what the cleanup used to do) was worse than either:
   * `drag` STATE stayed set, so every handler bailed on the null ref while the
   * strip kept rendering a tab translated and `.dragging`, kept `suppressed`
   * true so no hover card could open, and — the real damage — kept a window
   * CAPTURE keydown listener alive that `stopPropagation`'d every Escape in
   * the app, leaving open modals un-dismissable until the next pointerdown.
   */
  useEffect(() => {
    if (!dragActive) return undefined;
    const onMove = (event: PointerEvent): void => {
      const current = dragRef.current;
      if (!current || event.pointerId !== current.pointerId) return;
      const dx = event.clientX - current.startX;
      const isDrag = current.dragging || Math.abs(dx) >= DRAG_THRESHOLD_PX;
      const target = isDrag ? dropIndexAt(event.clientX, dragExtentsRef.current) : current.from;
      setGesture({
        ...current,
        dx,
        dragging: isDrag,
        to: target === -1 ? current.from : target,
        clientX: event.clientX,
        autoscroll: isDrag ? autoscrollFor(event.clientX) : 0,
      });
    };
    const onUp = (event: PointerEvent): void => {
      const current = dragRef.current;
      if (!current || event.pointerId !== current.pointerId) return;
      setGesture(null);
      if (!current.dragging) return;
      // `pointerup` carries its OWN coordinate, and it is the one that counts:
      // for touch and pen it routinely differs from the last `pointermove`'s
      // (a finger rolls as it lifts, a stylus drifts on the way up), so
      // committing the last MOVE's target would drop the tab somewhere the
      // user had already left.
      const target = dropIndexAt(event.clientX, dragExtentsRef.current);
      const to = target === -1 ? current.from : target;
      // Only a move that actually happened swallows THIS tab's click. A drag
      // that wandered more than the threshold and came back to the SAME tab has
      // changed nothing, and the user still pressed and released on that tab —
      // on a one-tab strip EVERY drag ends that way, and suppressing there made
      // the only tab unactivatable by a slightly wiggly click. Note it can only
      // ADD, never clear: another pointer's ignored press may be owed a swallow
      // of its own, and clearing was how a wiggle-and-back let that finger's tab
      // activate.
      if (to !== current.from) {
        const moved = tabs[current.from];
        if (moved) suppressedClicksRef.current.add(prTabKey(moved));
        // Restore the focus the browser gave this tab on pointerdown and
        // React's reorder then took away (see `refocusTabKeyRef`) — but only
        // if it really had it, so a drop never GRANTS focus (and with it an
        // instantly-opening hover card) to a tab that never had any.
        //
        // The RESTORE half is an acknowledged mutation survivor, exactly like
        // the keyboard path's: jsdom does not blur a node moved by
        // `insertBefore`, so deleting the assignment below leaves "keeps focus
        // on a dropped tab that HAD it" green. The GUARD half is pinned ("does
        // not GRANT focus on a drop when the strip had none").
        if (moved && navRef.current?.contains(document.activeElement)) {
          const active = document.activeElement?.closest<HTMLElement>('[role="tab"]');
          if (active?.dataset.tabKey === prTabKey(moved)) {
            refocusTabKeyRef.current = prTabKey(moved);
          }
        }
      }
      commitMove(current.from, to);
    };
    const onCancelEvent = (event: PointerEvent): void => {
      if (dragRef.current?.pointerId !== event.pointerId) return;
      cancelGesture();
    };
    window.addEventListener("pointermove", onMove);
    window.addEventListener("pointerup", onUp);
    window.addEventListener("pointercancel", onCancelEvent);
    return () => {
      window.removeEventListener("pointermove", onMove);
      window.removeEventListener("pointerup", onUp);
      window.removeEventListener("pointercancel", onCancelEvent);
      cancelGesture();
    };
    // oxlint-disable-next-line react-hooks/exhaustive-deps -- keyed on the
    // BOOLEAN, not on `drag` (which would re-register on every pointermove);
    // `commitMove`/`cancelGesture` are re-created every render but only ever
    // read `tabs`, which IS a dependency — and a change to it cancels the
    // gesture outright, so neither can be called with a stale strip.
  }, [dragActive, tabs]);

  /**
   * Escape cancels a drag — its own effect, gated on `dragging` rather than on
   * "a gesture is armed", because this listener is at window CAPTURE and stops
   * propagation. While merely armed (pressed, zero travel) there is nothing to
   * cancel, and swallowing Escape there would eat it for the shared dismiss
   * stack (`lib/dismissStack.ts`, a DOCUMENT capture listener — window capture
   * runs first) for as long as a button is held down. Once a drag is REAL it is
   * the topmost interaction on screen and Escape is rightly its own.
   */
  useEffect(() => {
    if (!dragging) return undefined;
    const onKeyDown = (event: globalThis.KeyboardEvent): void => {
      if (event.key !== "Escape") return;
      event.preventDefault();
      event.stopPropagation();
      cancelGesture();
    };
    window.addEventListener("keydown", onKeyDown, true);
    return () => window.removeEventListener("keydown", onKeyDown, true);
    // oxlint-disable-next-line react-hooks/exhaustive-deps -- `cancelGesture`
    // is a fresh closure each render but reads only refs; re-registering a
    // capture listener per render would be pure churn.
  }, [dragging]);

  /**
   * Autoscroll: while a drag sits in either edge zone of an overflowing strip,
   * scroll the strip under it (see `lib/tabReorder.ts#autoscrollDirection` for
   * why an `overflow-x: auto` strip needs this at all). An interval rather than
   * a `pointermove`-driven nudge — the pointer parks in the zone and stops
   * moving, which is exactly when the scrolling has to keep going.
   *
   * Keyed on the DIRECTION, so the timer exists only while there is scrolling
   * to do: `autoscrollFor` has already decided, on the last `pointermove` (or
   * the last tick that moved), that the strip overflows and is not yet against
   * the end being asked for. A drag across the middle of the strip, and any
   * drag at all on a strip that fits, schedule nothing.
   */
  const autoscroll = drag?.autoscroll ?? 0;
  useEffect(() => {
    if (!dragging || autoscroll === 0) return undefined;
    const timer = setInterval(() => scrollBy(autoscroll), AUTOSCROLL_INTERVAL_MS);
    return () => clearInterval(timer);
    // oxlint-disable-next-line react-hooks/exhaustive-deps -- same as the
    // Escape effect: `scrollBy` reads only refs, and re-arming the interval on
    // every render would reset its phase continuously.
  }, [dragging, autoscroll]);

  /**
   * ←/→ on the strip moves DOM focus among the (roving-`tabIndex`) tab
   * elements — Tab itself only ever lands on the ACTIVE tab (the only one
   * with `tabIndex={0}`), so arrows are what let a keyboard user walk the
   * whole strip and see each card instantly (a focused trigger opens with
   * no delay, per `useTooltip`).
   *
   * ⌥⇧←/→ (Alt+Shift) MOVES the focused tab instead, keeping focus on it.
   * Why that chord, of the plausible ones: ⌘⇧[ / ⌘⇧] is Chrome's own
   * previous/next-browser-tab on macOS and Firefox's on every platform, so it
   * never reaches the page; plain ⌥←/→ and ⌘⌥←/→ are macOS word-nav and
   * Chrome/Safari tab-switching respectively; Alt+← is Back on
   * Windows/Linux. Alt+Shift+arrow is unclaimed by all of them, and by this
   * app: `App.tsx`'s global single-key map bails out on `event.altKey`
   * before it looks at any binding, and the strip's own ←/→ focus walk (just
   * below) is now gated on the chord NOT being held.
   */
  const onStripKeyDown = (event: KeyboardEvent<HTMLElement>): void => {
    if (event.key !== "ArrowRight" && event.key !== "ArrowLeft") return;
    if (!(event.target instanceof HTMLElement)) return;
    const nav = navRef.current;
    if (!nav) return;
    const tabEls = Array.from(nav.querySelectorAll<HTMLElement>('[role="tab"]'));
    const index = tabEls.indexOf(event.target);
    if (index === -1) return;
    event.preventDefault();
    const delta = event.key === "ArrowRight" ? 1 : -1;
    if (event.altKey && event.shiftKey) {
      // No wrap, unlike the focus walk: a move is a position, and wrapping
      // the first tab around to last on one keypress is a reorder nobody
      // reading the strip asked for. `commitMove` ignores the out-of-range
      // end, so the edge is simply inert.
      const to = index + delta;
      if (to < 0 || to >= tabs.length) return;
      const moved = tabs[index];
      if (moved) refocusTabKeyRef.current = prTabKey(moved);
      commitMove(index, to);
      return;
    }
    tabEls[(index + delta + tabEls.length) % tabEls.length]?.focus();
  };

  /**
   * Advances a tab's watermark with `seenAt` stamped from the payload the
   * client actually DISPLAYED (its fetch time), never wall-clock "now":
   * `activity` can be up to 30s stale (`useActivity`'s poll interval), so
   * stamping at click/poll-observation time would mark events that landed
   * between the last successful fetch and this moment as seen even though
   * they were never rendered — then the fallback (`hasUnseenActivity`'s
   * updatedAt/headOid check) re-lights the dot for them anyway, but now with
   * no tooltip content, since they're not "unseen" by the `seenAt` compare.
   * Stamping from the fetch time instead means `seenAt` can never be newer
   * than what was actually on screen.
   */
  const markSeenFromPayload = (
    key: string,
    payload: { updatedAt: string; headOid: string },
  ): void => {
    markSeen(key, {
      seenAt: new Date(activityFetchedAt).toISOString(),
      updatedAt: payload.updatedAt,
      headOid: payload.headOid,
    });
  };

  // Tab activation (click, ⌘K open, hash route all funnel through
  // `openTab`, which is what actually moves `pr`) advances the newly-active
  // tab's watermark using whatever the aggregated feed already has for it —
  // almost always fresh, since `useActivity` polls every open tab
  // continuously, not just the active one.
  // oxlint-disable-next-line react-hooks/exhaustive-deps -- deliberately keyed on activeKey alone: this fires on ACTIVATION, not on every activity poll (see the settled-poll effect below for that)
  useEffect(() => {
    if (!activeKey) return;
    const payload = activity?.[activeKey];
    if (payload) markSeenFromPayload(activeKey, payload);
  }, [activeKey]);

  // While the active tab is focused past the grace, every fresh activity
  // poll advances its watermark too — "looking at it" clears the dot as it
  // happens, not just on the next click away and back.
  useEffect(() => {
    if (!activeKey || !activity || !settled) return;
    const payload = activity[activeKey];
    if (payload) markSeenFromPayload(activeKey, payload);
    // `activityFetchedAt` is its own dependency, not just `activity`: a poll
    // response that happens to be structurally identical to the last one
    // (react-query's structural sharing then keeps the SAME `data`
    // reference) still bumps `dataUpdatedAt` — and that's a real poll this
    // effect must still advance the mark for, even though `activity` itself
    // didn't change identity.
  }, [activeKey, activity, settled, activityFetchedAt]);

  // A TRACKED tab's poll is the live source for its title/state/draftness, so
  // a rename, merge or close upstream reaches the label and the card within one
  // poll interval — and re-persists the snapshot, but ONLY when something
  // actually differs: `identityAddsNothing` is what stops an identical poll
  // every 30 seconds from bumping `asOf` and PUTting the whole map with it.
  useEffect(() => {
    if (!activity) return;
    for (const tab of tabs) {
      const key = prTabKey(tab);
      const next = identityFromActivity(activity[key], activityFetchedAt);
      if (!next) continue;
      if (identityAddsNothing(useUi.getState().identities[key], next)) continue;
      upsertTabIdentity(tab, next);
    }
  }, [tabs, activity, activityFetchedAt]);

  // Typed events on the ACTIVE PR additionally toast once each — a dot on
  // the tab you're already looking at is easy to miss (extends the
  // `notifiedDrift` idea in Header.tsx: dedupe by an id derived from the
  // event, never repeat). The cursor is seeded with THIS payload's newest
  // event `at` — or, when the ring is empty (a fresh reseed after Refresh,
  // or a just-opened tab), the fetch time itself — rather than left
  // unseeded: leaving it unseeded until the ring holds something meant the
  // very FIRST toast-worthy event after an empty ring hit this same
  // "seed, don't toast" branch again and was silently swallowed.
  const toastCursor = useRef<Map<string, string>>(new Map());
  useEffect(() => {
    if (!activeKey || !activity) return;
    const payload = activity[activeKey];
    if (!payload) return;
    const cursor = toastCursor.current.get(activeKey);
    const newest = payload.events[0]?.at ?? new Date(activityFetchedAt).toISOString();
    if (cursor === undefined) {
      toastCursor.current.set(activeKey, newest);
      return;
    }
    const fresh = payload.events.filter((event) => event.at > cursor && event.type !== "activity");
    for (const event of fresh.toReversed()) toast(eventLine(event));
    toastCursor.current.set(activeKey, newest);
  }, [activeKey, activity, activityFetchedAt]);

  if (tabs.length === 0) return null;
  // Roving tabIndex needs EXACTLY one tab at 0 at all times, even on the
  // landing (`showLanding` keeps `tabs` with `pr: null` — no tab is
  // "active" there, and without a fallback every tab fell to -1, making
  // the whole strip keyboard-unreachable): the active tab if there is one,
  // else the first tab in strip order.
  const rovingKey = activeKey ?? prTabKey(tabs[0]!);
  return (
    <nav
      className="pr-tabs"
      aria-label="Open pull requests"
      ref={navRef}
      onKeyDown={onStripKeyDown}
    >
      {/* `role="tablist"` wraps ONLY the `role="tab"` children — the "+"
          (open another PR) and "Browse" buttons are ordinary buttons, not
          tabs, and a tablist with non-tab children is invalid ARIA (an
          assistive-tech "tab 2 of 5" announcement would count them). This
          wrapper is `display: contents` (styles.css) so it costs nothing
          layout-wise — the tabs stay direct flex children of `.pr-tabs`,
          exactly as before the split. */}
      <div role="tablist" aria-label="Open pull requests" className="pr-tabs-list">
        {tabs.map((tab, index) => {
          const key = prTabKey(tab);
          // The drag-derived props, and the ONLY ones that change on a
          // `pointermove`: `dx` for the tab being dragged, `dropSide` for the
          // tab gaining the indicator and the one losing it. Everything else a
          // `PrTab` takes is stable across a move, which is what lets `memo`
          // hold the re-render count at three tabs instead of all of them.
          //
          // `moveTab` splices, so a rightward move lands the tab AFTER its
          // target and a leftward one BEFORE it (see that function's doc);
          // `to === from` is a drop that changes nothing, and draws no line.
          const isDragged = dragging && drag.from === index;
          const dropSide =
            dragging && drag.to === index && drag.to !== drag.from
              ? drag.to > drag.from
                ? " drop-after"
                : " drop-before"
              : "";
          return (
            <PrTab
              key={key}
              tab={tab}
              index={index}
              tabKey={key}
              active={samePrRef(tab, pr)}
              roving={key === rovingKey}
              payload={activity?.[key]}
              mark={lastSeen[key]}
              viewerLogin={viewerLogin}
              identityTitle={identities[key]?.title}
              hoverDelayMs={hoverDelayMs}
              suppressed={dragging}
              dragged={isDragged}
              dx={isDragged ? drag.dx : 0}
              dropSide={dropSide}
              onCardOpenChange={onCardOpenChange}
              onTabPointerDown={onTabPointerDown}
              onActivate={onActivate}
              onClose={onClose}
            />
          );
        })}
      </div>
      {/* Outside the tablist (which may contain only `role="tab"` children)
          and rendered unconditionally, empty text and all: a live region has
          to already exist in the DOM before its content changes, or the first
          announcement is silently dropped. */}
      <div className="visually-hidden" role="status" aria-live="polite">
        {announcement}
      </div>
      {/* Suppressed mid-drag like the tabs themselves: dragging the last tab
          rightwards puts the pointer straight over these two, and a drag is no
          time to pop a tip up in the landing zone. */}
      <Tooltip content="Open another PR (⌘K)" suppressed={dragging}>
        <button
          type="button"
          className="pr-tab-add"
          aria-label="Open another PR"
          // `openExclusiveModal`: same reasoning as `PrBrowser.tsx`'s search
          // button and `HeaderSettingsSlot.tsx`'s cogwheel — closes
          // Settings/Help first so this can't stack the finder on top.
          onClick={() => openExclusiveModal("selector")}
        >
          +
        </button>
      </Tooltip>
      {/* The dashboard is one click away without closing any tab — design
          §3.1's "Browse" affordance, the existing landing hash (`#/`). */}
      <Tooltip content="Browse pull requests" suppressed={dragging}>
        <button type="button" className="pr-tab-browse" aria-label="Browse" onClick={showLanding}>
          Browse
        </button>
      </Tooltip>
    </nav>
  );
};

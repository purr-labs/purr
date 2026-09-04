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
  useEffect,
  useRef,
  useState,
  type KeyboardEvent,
  type PointerEvent as ReactPointerEvent,
  type ReactNode,
} from "react";
import type { PrRefPayload } from "@purr/api-types";

import { openPr } from "../actions.ts";
import { tabActivity, eventLine, type DotKind } from "../lib/activity.ts";
import { samePrRef } from "../lib/hash.ts";
import { isTrackedActivity } from "../lib/tabCard.ts";
import { identityAddsNothing, identityFromActivity } from "../lib/tabIdentity.ts";
import { dropIndexAt, DRAG_THRESHOLD_PX, type TabExtent } from "../lib/tabReorder.ts";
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

  const onCardOpenChange = (key: string, open: boolean): void => {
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
  };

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
 * from `pointerup`, which is what makes Escape (and `pointercancel`, and an
 * unmount) a cancel with no undo to perform — abandoning the gesture IS
 * restoring the order.
 */
interface TabDrag {
  /** Strip index of the tab under the pointer when the press began. */
  from: number;
  /** The one pointer this gesture belongs to; a second finger is ignored. */
  pointerId: number;
  /** `clientX` at `pointerdown` — the origin both the threshold and the
   * dragged tab's transform are measured from. */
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
}

/** The dot itself — colored by `kind` (the highest-priority unseen event's
 * bucket, see `lib/activity.ts#dotKind`), theme colors applied in CSS. */
const TabIndicator = ({ kind }: { kind: DotKind }): ReactNode => (
  <span className={`pr-tab-dot pr-tab-dot-${kind}`} aria-hidden="true" />
);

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
  // The tab rects as they were at `pointerdown` (see `lib/tabReorder.ts` for
  // why they are snapshotted rather than re-measured mid-drag).
  const dragExtentsRef = useRef<readonly TabExtent[]>([]);
  // Set at the end of a REAL drag so the click the browser synthesises next
  // doesn't ALSO activate the tab that was just dropped.
  const suppressClickRef = useRef(false);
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
  const [announcement, setAnnouncement] = useState("");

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
  const setGesture = (next: TabDrag | null): void => {
    dragRef.current = next;
    setDrag(next);
  };

  /**
   * Announces a completed move — polite, once, and only for a move that
   * really changed the order (a drop back where it started says nothing).
   * Positional rather than "moved right": a drag can cross several tabs at
   * once, and the position is what tells a keyboard user whether to press
   * again.
   *
   * NAMED, and that is load-bearing, not decoration. A polite live region
   * whose text is set to the value it already holds mutates no DOM node, so
   * screen readers announce NOTHING — and "Moved to position 2 of 3" alone
   * repeats immediately in practice (verified live: dragging tab 1 to the
   * middle, then moving tab 3 left, both land on position 2). Prefixing the
   * moved tab's own ref makes a consecutive duplicate impossible instead of
   * merely unlikely: two announcements are identical only if the SAME tab
   * landed on the SAME position twice in a row, and the second of those is a
   * no-op (`from === to`) that never announces at all.
   */
  const announceMove = (ref: PrRefPayload, to: number, total: number): void => {
    setAnnouncement(`${title(ref)} moved to position ${to + 1} of ${total}`);
  };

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
  const onTabPointerDown = (event: ReactPointerEvent<HTMLElement>, from: number): void => {
    // Cleared here, not only where a click consumes it: a drag that ends
    // outside the strip synthesises no click at all, and a flag left set
    // would go on to swallow the next REAL activation instead.
    suppressClickRef.current = false;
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
    });
  };

  const dragActive = drag !== null;
  /**
   * The gesture's listeners, on `window` rather than via
   * `setPointerCapture`: the pointer routinely leaves the tab (and the strip)
   * mid-drag, and a capture that the browser implicitly releases — a
   * long-press context menu, a touch the browser reclaims for a pan — would
   * strand the gesture with no `pointerup` to end it. Registered only while a
   * gesture is armed, and keyed on the BOOLEAN so a re-register doesn't
   * happen on every single `pointermove`; the handlers read `dragRef` for the
   * live values.
   */
  useEffect(() => {
    if (!dragActive) return undefined;
    /** Ends the gesture without committing anything — Escape, `pointercancel`,
     * or unmount. A drag that got past the threshold still suppresses its
     * synthesised click: the user asked to abandon the gesture, not to
     * activate the tab they happened to press on. */
    const cancel = (): void => {
      const current = dragRef.current;
      if (!current) return;
      if (current.dragging) suppressClickRef.current = true;
      setGesture(null);
    };
    const onMove = (event: PointerEvent): void => {
      const current = dragRef.current;
      if (!current || event.pointerId !== current.pointerId) return;
      const dx = event.clientX - current.startX;
      const dragging = current.dragging || Math.abs(dx) >= DRAG_THRESHOLD_PX;
      const target = dragging ? dropIndexAt(event.clientX, dragExtentsRef.current) : current.from;
      setGesture({ ...current, dx, dragging, to: target === -1 ? current.from : target });
    };
    const onUp = (event: PointerEvent): void => {
      const current = dragRef.current;
      if (!current || event.pointerId !== current.pointerId) return;
      setGesture(null);
      if (!current.dragging) return;
      suppressClickRef.current = true;
      commitMove(current.from, current.to);
    };
    const onCancelEvent = (event: PointerEvent): void => {
      if (dragRef.current?.pointerId !== event.pointerId) return;
      cancel();
    };
    const onKeyDown = (event: globalThis.KeyboardEvent): void => {
      if (event.key !== "Escape") return;
      event.preventDefault();
      // Capture phase, and stopped here: a drag is the topmost interaction on
      // screen while it runs, so its Escape must not also reach the shared
      // dismiss stack (`lib/dismissStack.ts`, a DOCUMENT capture listener —
      // window capture runs first) and peel off whatever is under it.
      event.stopPropagation();
      cancel();
    };
    window.addEventListener("pointermove", onMove);
    window.addEventListener("pointerup", onUp);
    window.addEventListener("pointercancel", onCancelEvent);
    window.addEventListener("keydown", onKeyDown, true);
    return () => {
      window.removeEventListener("pointermove", onMove);
      window.removeEventListener("pointerup", onUp);
      window.removeEventListener("pointercancel", onCancelEvent);
      window.removeEventListener("keydown", onKeyDown, true);
      // A strip unmounting (or losing its last tab) mid-drag leaves the
      // gesture ref set, which would make a later `pointerup` — with no
      // listener left to read it — the only thing holding a stale drag.
      dragRef.current = null;
    };
    // oxlint-disable-next-line react-hooks/exhaustive-deps -- keyed on the
    // BOOLEAN deliberately (see the doc above): depending on `drag` itself
    // would tear down and re-register all four listeners on every pointermove.
  }, [dragActive, tabs.length]);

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
  // Only a gesture PAST the threshold paints (and silences the cards) — an
  // armed-but-still-a-click press must look like nothing happened.
  const dragging = drag !== null && drag.dragging;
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
          const payload = activity?.[key];
          const mark = lastSeen[key];
          const active = samePrRef(tab, pr);
          // ONE decision drives the dot's color AND its aria-label suffix —
          // see `tabActivity`'s own doc for the "dot lit, tooltip empty"
          // inconsistency this replaces. The card (below) derives its OWN
          // unseen-lines block from the same payload/mark/viewerLogin, just
          // capped lower (`buildTabCard`'s `CARD_MAX_UNSEEN_LINES`) — there is
          // no second tooltip, so this is only ever asked for `kind`/`unseenCount`.
          const { kind, unseenCount, showDot } = tabActivity(payload, mark, viewerLogin);
          // The label's title: the LIVE one when the poller is tracking this
          // tab, else the persisted snapshot's. Deliberately never the cached
          // session's directly — a session landing writes the snapshot
          // (`useSessionIdentities`), so the label only ever changes when the
          // title actually changed upstream. No swap, no jump.
          const tabTitle =
            (isTrackedActivity(payload) ? payload?.title : undefined) ?? identities[key]?.title;
          // Ref FIRST, so the announced name is stable across the title
          // arriving; then the title; then the dot's suffix, exactly as before.
          const named = tabTitle ? `${title(tab)} — ${tabTitle}` : title(tab);
          const ariaLabel = !showDot
            ? named
            : unseenCount > 0
              ? `${named} · ${unseenCount} new`
              : `${named} · new`;
          // The tab being dragged (it follows the pointer), and — on the tab
          // the drop would land NEXT TO — which side the indicator line goes.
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
            <Tooltip
              key={key}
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
              // A drag crosses every tab between grab and drop; without this,
              // each one pops its 360px card open over the strip the user is
              // aiming at (instantly, thanks to the warm window).
              suppressed={dragging}
              onOpenChange={(open) => onCardOpenChange(key, open)}
            >
              <div
                role="tab"
                aria-selected={active}
                aria-label={ariaLabel}
                data-tab-key={key}
                tabIndex={key === rovingKey ? 0 : -1}
                className={`pr-tab${active ? " active" : ""}${isDragged ? " dragging" : ""}${dropSide}`}
                // The dragged tab follows the pointer horizontally — chosen
                // over reflowing the strip live because it keeps the drop
                // geometry (`dragExtentsRef`) fixed for the whole gesture, so
                // the target can't oscillate under a stationary pointer.
                style={isDragged ? { transform: `translateX(${drag.dx}px)` } : undefined}
                onPointerDown={(event) => onTabPointerDown(event, index)}
                onClick={() => {
                  // A completed drag synthesises a click on the tab it started
                  // from; activating on it would make every reorder also switch
                  // PRs (see `suppressClickRef`).
                  if (suppressClickRef.current) {
                    suppressClickRef.current = false;
                    return;
                  }
                  openPr(tab);
                }}
                onAuxClick={(event) => {
                  if (event.button === 1) closeTab(tab);
                }}
                onKeyDown={(event) => {
                  // Guard against a KEYDOWN BUBBLED UP from the nested `×`
                  // button (a real DOM child, not just visually nested):
                  // pressing Enter on a focused button also triggers the
                  // browser's own synthesized click as ITS default action,
                  // dispatched only after every keydown listener up the tree
                  // has run — so without this guard, `preventDefault` here
                  // cancelled that click (silently swallowing `closeTab`) and
                  // activated the PR instead of closing the tab the user was
                  // actually focused on.
                  if (event.target !== event.currentTarget) return;
                  if (event.key === "Enter" || event.key === " ") {
                    event.preventDefault();
                    openPr(tab);
                  }
                }}
              >
                {kind && <TabIndicator kind={kind} />}
                {/* Two spans: the mono `repo#N` — the part that never changes
                    width, and what multi-repo strips need — then the title,
                    CSS-truncated (never measured; the full text is one hover
                    away on the card and in the `aria-label`). */}
                <span className="pr-tab-label">
                  <span className="pr-tab-ref">{label(tab)}</span>
                  {tabTitle && <span className="pr-tab-title">{tabTitle}</span>}
                </span>
                {/* Suppressed mid-drag for the same reason as the card above:
                    the pointer sweeps straight over other tabs' × buttons. */}
                <Tooltip content={`Close ${title(tab)}`} suppressed={dragging}>
                  <button
                    type="button"
                    className="pr-tab-close"
                    aria-label={`Close ${title(tab)}`}
                    onClick={(event) => {
                      event.stopPropagation();
                      // Refocus the neighbour ONLY for a keyboard-initiated
                      // close (Enter/Space on a focused button reports
                      // `detail: 0`; a real pointer click reports >= 1) —
                      // `useTooltip`'s focus path opens a card with NO delay
                      // and skips its own pointer-geometry backstop while
                      // `document.activeElement === trigger`, so refocusing
                      // unconditionally popped the NEIGHBOUR's 360px card
                      // open and parked it there after an ordinary mouse
                      // click, until the pointer happened to cross that tab.
                      if (event.detail === 0) focusRovingAfterCloseRef.current = true;
                      closeTab(tab);
                    }}
                  >
                    ×
                  </button>
                </Tooltip>
              </div>
            </Tooltip>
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
      <Tooltip content="Open another PR (⌘K)">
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
      <Tooltip content="Browse pull requests">
        <button type="button" className="pr-tab-browse" aria-label="Browse" onClick={showLanding}>
          Browse
        </button>
      </Tooltip>
    </nav>
  );
};

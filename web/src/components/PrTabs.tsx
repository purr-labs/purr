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

import { useEffect, useRef, useState, type KeyboardEvent, type ReactNode } from "react";
import type { PrRefPayload } from "@purr/api-types";

import { openPr } from "../actions.ts";
import { tabActivity, eventLine, type DotKind } from "../lib/activity.ts";
import { samePrRef } from "../lib/hash.ts";
import { useFocusGrace } from "../lib/useFocusGrace.ts";
import { useActivity, useStripViewerLogin } from "../queries.ts";
import { closeTab, markSeen, prTabKey, showLanding, toast, useUi } from "../store.ts";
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
const useWarmHoverDelay = (
  tabs: readonly PrRefPayload[],
): {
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

  // Belt-and-suspenders: `Tooltip`'s own unmount effect already calls this
  // with `open: false` for a tab closed while its card is open (see
  // `Tooltip.tsx`'s doc), but a key for a tab no longer in the strip must
  // never be left sitting in `openCards` regardless of how that happens —
  // that latched `hoverDelayMs` at 0 for the rest of the page session once
  // (the exact bug this prunes defensively against).
  useEffect(() => {
    const valid = new Set(tabs.map(prTabKey));
    let pruned = false;
    for (const key of openCards.current) {
      if (!valid.has(key)) {
        openCards.current.delete(key);
        pruned = true;
      }
    }
    if (pruned && openCards.current.size === 0) scheduleCooldown();
  }, [tabs]);

  useEffect(
    () => () => {
      if (cooldown.current) clearTimeout(cooldown.current);
    },
    [],
  );

  return { hoverDelayMs, onCardOpenChange };
};

/** The dot itself — colored by `kind` (the highest-priority unseen event's
 * bucket, see `lib/activity.ts#dotKind`), theme colors applied in CSS. */
const TabIndicator = ({ kind }: { kind: DotKind }): ReactNode => (
  <span className={`pr-tab-dot pr-tab-dot-${kind}`} aria-hidden="true" />
);

export const PrTabs = (): ReactNode => {
  const tabs = useUi((state) => state.tabs);
  const pr = useUi((state) => state.pr);
  const lastSeen = useUi((state) => state.lastSeen);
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
  const { hoverDelayMs, onCardOpenChange } = useWarmHoverDelay(tabs);
  const navRef = useRef<HTMLElement | null>(null);
  // Set true by the × button's own `onClick` just before `closeTab` — the
  // effect below (keyed on `tabs`, so it fires once the strip has actually
  // re-rendered without the closed tab) then focuses whichever tab is now
  // roving (`tabIndex={0}`), so a keyboard user closing a tab lands back on
  // an adjacent tab rather than losing focus to `document.body`.
  const focusRovingAfterCloseRef = useRef(false);

  useEffect(() => {
    if (!focusRovingAfterCloseRef.current) return;
    focusRovingAfterCloseRef.current = false;
    const roving = navRef.current?.querySelector<HTMLElement>('[role="tab"][tabindex="0"]');
    roving?.focus();
  }, [tabs]);

  /** ←/→ on the strip moves DOM focus among the (roving-`tabIndex`) tab
   * elements — Tab itself only ever lands on the ACTIVE tab (the only one
   * with `tabIndex={0}`), so arrows are what let a keyboard user walk the
   * whole strip and see each card instantly (a focused trigger opens with
   * no delay, per `useTooltip`). */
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
      role="tablist"
      aria-label="Open pull requests"
      ref={navRef}
      onKeyDown={onStripKeyDown}
    >
      {tabs.map((tab) => {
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
        const ariaLabel = !showDot
          ? title(tab)
          : unseenCount > 0
            ? `${title(tab)} · ${unseenCount} new`
            : `${title(tab)} · new`;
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
            onOpenChange={(open) => onCardOpenChange(key, open)}
          >
            <div
              role="tab"
              aria-selected={active}
              aria-label={ariaLabel}
              tabIndex={key === rovingKey ? 0 : -1}
              className={`pr-tab${active ? " active" : ""}`}
              onClick={() => openPr(tab)}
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
              <span className="pr-tab-label">{label(tab)}</span>
              <Tooltip content={`Close ${title(tab)}`}>
                <button
                  type="button"
                  className="pr-tab-close"
                  aria-label={`Close ${title(tab)}`}
                  onClick={(event) => {
                    event.stopPropagation();
                    focusRovingAfterCloseRef.current = true;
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
      <Tooltip content="Open another PR (⌘K)">
        <button
          type="button"
          className="pr-tab-add"
          aria-label="Open another PR"
          onClick={() => useUi.setState({ selectorOpen: true })}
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

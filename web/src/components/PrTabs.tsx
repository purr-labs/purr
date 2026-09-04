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

import { useEffect, useRef, type ReactNode } from "react";
import type { PrRefPayload } from "@purr/api-types";

import { openPr } from "../actions.ts";
import { eventLine, tabActivity, type DotKind } from "../lib/activity.ts";
import { samePrRef } from "../lib/hash.ts";
import { useFocusGrace } from "../lib/useFocusGrace.ts";
import { useActivity, useSession } from "../queries.ts";
import { closeTab, markSeen, prTabKey, showLanding, toast, useUi } from "../store.ts";
import { Tooltip } from "./Tooltip.tsx";

const label = ({ repo, number }: PrRefPayload): string => `${repo}#${number}`;

const title = ({ owner, repo, number }: PrRefPayload): string => `${owner}/${repo}#${number}`;

/** How long the window must stay focused before an active tab's poll-driven
 * advance resumes — design §4.3's "coming back to the window" guard. */
const FOCUS_GRACE_MS = 5000;

/** The tab strip is mounted for as long as ANY PR tab is open — matches
 * `PrTabs`'s own early return, so this hook never runs with zero tabs. */
const TabTooltipContent = ({
  tab,
  lines,
  more,
}: {
  tab: PrRefPayload;
  lines: string[];
  more: number;
}): ReactNode => (
  <span className="pr-tab-tooltip">
    <span className="pr-tab-tooltip-title">{title(tab)}</span>
    {lines.map((line, index) => (
      // Lines are a fixed, ordered snapshot of this render's unseen events —
      // no stable id exists (or is needed) for a tooltip line.
      // oxlint-disable-next-line no-array-index-key -- see above
      <span key={index} className="pr-tab-tooltip-line">
        {line}
      </span>
    ))}
    {more > 0 && <span className="pr-tab-tooltip-more">+{more} more</span>}
  </span>
);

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
  const session = useSession().data;
  const settled = useFocusGrace(FOCUS_GRACE_MS);
  const activeKey = pr ? prTabKey(pr) : null;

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
  return (
    <nav className="pr-tabs" aria-label="Open pull requests">
      {tabs.map((tab) => {
        const key = prTabKey(tab);
        const payload = activity?.[key];
        const mark = lastSeen[key];
        const active = samePrRef(tab, pr);
        const viewerLogin = active ? (session?.viewerLogin ?? null) : null;
        // ONE decision drives the dot's color AND its tooltip — see
        // `tabActivity`'s own doc for the "dot lit, tooltip empty"
        // inconsistency this replaces.
        const { showDot, kind, tooltipLines, tooltipMore, unseenCount } = tabActivity(
          payload,
          mark,
          viewerLogin,
        );
        const ariaLabel = !showDot
          ? title(tab)
          : unseenCount > 0
            ? `${title(tab)} · ${unseenCount} new`
            : `${title(tab)} · new`;
        return (
          <Tooltip
            key={key}
            content={
              tooltipLines.length > 0 ? (
                <TabTooltipContent tab={tab} lines={tooltipLines} more={tooltipMore} />
              ) : (
                title(tab)
              )
            }
          >
            <div
              role="tab"
              aria-selected={active}
              aria-label={ariaLabel}
              className={`pr-tab${active ? " active" : ""}`}
              onClick={() => openPr(tab)}
              onAuxClick={(event) => {
                if (event.button === 1) closeTab(tab);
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

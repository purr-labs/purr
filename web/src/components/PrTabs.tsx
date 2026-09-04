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
import {
  dotKind,
  eventLine,
  hasUnseenActivity,
  tabTooltip,
  unseenEvents,
  type DotKind,
} from "../lib/activity.ts";
import { samePrRef } from "../lib/hash.ts";
import { useFocusGrace } from "../lib/useFocusGrace.ts";
import { useActivity, useSession } from "../queries.ts";
import { closeTab, markSeen, prTabKey, toast, useUi } from "../store.ts";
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
  const activity = useActivity(tabs).data;
  const session = useSession().data;
  const settled = useFocusGrace(FOCUS_GRACE_MS);
  const activeKey = pr ? prTabKey(pr) : null;

  // Tab activation (click, ⌘K open, hash route all funnel through
  // `openTab`, which is what actually moves `pr`) advances the newly-active
  // tab's watermark using whatever the aggregated feed already has for it —
  // almost always fresh, since `useActivity` polls every open tab
  // continuously, not just the active one.
  // oxlint-disable-next-line react-hooks/exhaustive-deps -- deliberately keyed on activeKey alone: this fires on ACTIVATION, not on every activity poll (see the settled-poll effect below for that)
  useEffect(() => {
    if (!activeKey) return;
    const payload = activity?.[activeKey];
    if (payload) markSeen(activeKey, { updatedAt: payload.updatedAt, headOid: payload.headOid });
  }, [activeKey]);

  // While the active tab is focused past the grace, every fresh activity
  // poll advances its watermark too — "looking at it" clears the dot as it
  // happens, not just on the next click away and back.
  useEffect(() => {
    if (!activeKey || !activity || !settled) return;
    const payload = activity[activeKey];
    if (payload) markSeen(activeKey, { updatedAt: payload.updatedAt, headOid: payload.headOid });
  }, [activeKey, activity, settled]);

  // Typed events on the ACTIVE PR additionally toast once each — a dot on
  // the tab you're already looking at is easy to miss (extends the
  // `notifiedDrift` idea in Header.tsx: dedupe by an id derived from the
  // event, never repeat). The FIRST payload seen for a given key only seeds
  // the cursor — it must never dump that PR's whole history as toasts.
  const toastCursor = useRef<Map<string, string>>(new Map());
  useEffect(() => {
    if (!activeKey || !activity) return;
    const payload = activity[activeKey];
    if (!payload) return;
    const cursor = toastCursor.current.get(activeKey);
    const newest = payload.events[0]?.at;
    if (cursor === undefined) {
      if (newest) toastCursor.current.set(activeKey, newest);
      return;
    }
    const fresh = payload.events.filter((event) => event.at > cursor && event.type !== "activity");
    for (const event of fresh.toReversed()) toast(eventLine(event));
    if (newest) toastCursor.current.set(activeKey, newest);
  }, [activeKey, activity]);

  if (tabs.length === 0) return null;
  return (
    <nav className="pr-tabs" aria-label="Open pull requests">
      {tabs.map((tab) => {
        const key = prTabKey(tab);
        const payload = activity?.[key];
        const mark = lastSeen[key];
        const active = samePrRef(tab, pr);
        const viewerLogin = active ? (session?.viewerLogin ?? null) : null;
        const unseen = payload ? unseenEvents(payload, mark) : [];
        const showDot = payload ? hasUnseenActivity(payload, mark) : false;
        // Prefer the strictly-unseen events for the dot's color; a
        // fallback-triggered dot (a restarted server whose ring is empty, or
        // whose unseen slice is otherwise empty despite the drift check
        // firing) still needs SOME color, so it degrades to the whole
        // ring, and finally to the generic "activity" bucket if even that
        // is empty — never a lit dot with no color at all.
        const kind =
          showDot && payload
            ? (dotKind(unseen.length > 0 ? unseen : payload.events, viewerLogin) ?? "activity")
            : null;
        const { lines, more } = payload ? tabTooltip(payload, mark) : { lines: [], more: 0 };
        const ariaLabel = !showDot
          ? title(tab)
          : unseen.length > 0
            ? `${title(tab)} · ${unseen.length} new`
            : `${title(tab)} · new`;
        return (
          <Tooltip
            key={key}
            content={
              lines.length > 0 ? (
                <TabTooltipContent tab={tab} lines={lines} more={more} />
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
    </nav>
  );
};

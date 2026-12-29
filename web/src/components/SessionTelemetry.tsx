import { useEffect, useRef, type ReactNode } from "react";
import { useQueryClient } from "@tanstack/react-query";
import type { PrActivityEvent } from "@purr/api-types";

import { eventLine } from "../lib/activity.ts";
import { identityAddsNothing, identityFromActivity } from "../lib/tabIdentity.ts";
import { useFocusGrace } from "../lib/useFocusGrace.ts";
import { identityPrefix, keyPr, prKey } from "../queries/keys.ts";
import {
  useActivity,
  useSessionIdentities,
  useStripViewerLogin,
  useTabIdentities,
} from "../queries.ts";
import { adoptPrDetails, markSeen, toast, upsertTabIdentity, useUi } from "../store.ts";

/** How long the window must stay focused before an active tab's poll-driven
 * advance resumes — design §4.3's "coming back to the window" guard. */
export const FOCUS_GRACE_MS = 5000;

/** Event types the active PR never toasts from here: `activity` is untyped
 * noise, and `commits`/`retarget` are the Toolbar's drift toast. */
const UNTOASTED_EVENTS: ReadonlySet<PrActivityEvent["type"]> = new Set([
  "activity",
  "commits",
  "retarget",
]);

export const SessionTelemetry = (): ReactNode => {
  const client = useQueryClient();
  const tabs = useUi((state) => state.tabs);
  const pr = useUi((state) => state.pr);

  useTabIdentities(tabs);
  useSessionIdentities(tabs);
  const activityQuery = useActivity(tabs);
  const activity = activityQuery.data;
  const activityFetchedAt = activityQuery.dataUpdatedAt;
  // What stands in until the accounts' new answer comes says no time it was read at.
  const isStandIn = activityQuery.isPlaceholderData;
  const settled = useFocusGrace(FOCUS_GRACE_MS);
  const activeKey = pr ? pr.locator : null;
  useStripViewerLogin(tabs, activeKey);

  // Activity-ring events use class-filtered invalidate. A `stack` event invalidates identity.
  const activityEventCursor = useRef<Map<string, string>>(new Map());
  useEffect(() => {
    if (!activity) return;
    const tabKeys = new Set(tabs.map((ref) => ref.locator));
    for (const key of activityEventCursor.current.keys()) {
      if (!tabKeys.has(key)) activityEventCursor.current.delete(key);
    }
    for (const tab of tabs) {
      const key = tab.locator;
      const payload = activity[key];
      if (!payload) continue;
      const seen = activityEventCursor.current.get(key);
      const newest = payload.events[0]?.at ?? "";
      if (seen === undefined) {
        activityEventCursor.current.set(key, newest);
        continue;
      }
      const fresh = payload.events.filter((event) => event.at > seen);
      if (fresh.length > 0) {
        activityEventCursor.current.set(key, newest);
        void client.invalidateQueries({
          predicate: (query) =>
            keyPr(query.queryKey) === prKey(tab) &&
            (query.meta?.class === "live" || query.meta?.class === "on-demand"),
        });
        if (fresh.some((e) => e.type === "stack")) {
          void client.invalidateQueries({ queryKey: identityPrefix() });
        }
      }
    }
  }, [activity, tabs, client]);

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
    if (!activeKey || isStandIn) return;
    const payload = activity?.[activeKey];
    if (payload) markSeenFromPayload(activeKey, payload);
  }, [activeKey]);

  // While the active tab is focused past the grace, every fresh activity
  // poll advances its watermark too — "looking at it" clears the dot as it
  // happens, not just on the next click away and back.
  useEffect(() => {
    if (!activeKey || !activity || !settled || isStandIn) return;
    const payload = activity[activeKey];
    if (payload) markSeenFromPayload(activeKey, payload);
  }, [activeKey, activity, settled, activityFetchedAt, isStandIn]);

  // A TRACKED tab's poll is the live source for its title/state/draftness, so
  // a rename, merge or close upstream reaches the label and the card within one
  // poll interval — and re-persists the snapshot, but ONLY when something
  // actually differs: `identityAddsNothing` is what stops an identical poll
  // every 30 seconds from bumping `asOf` and PUTting the whole map with it.
  useEffect(() => {
    if (!activity) return;
    for (const tab of tabs) {
      const key = tab.locator;
      const payload = activity[key];
      if (payload?.ref) adoptPrDetails(payload.ref);
      const next = identityFromActivity(payload, activityFetchedAt);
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
    const tabKeys = new Set(tabs.map((ref) => ref.locator));
    for (const key of toastCursor.current.keys()) {
      if (!tabKeys.has(key)) toastCursor.current.delete(key);
    }
    const payload = activity[activeKey];
    if (!payload) return;
    const cursor = toastCursor.current.get(activeKey);
    const newest = payload.events[0]?.at ?? "";
    if (cursor === undefined) {
      toastCursor.current.set(activeKey, newest);
      return;
    }
    // New commits and a retarget are the Toolbar's drift toast ("… — refresh"),
    // raised off the same status as the Refresh dot; one toast slot, one owner.
    const fresh = payload.events.filter(
      (event) => event.at > cursor && !UNTOASTED_EVENTS.has(event.type),
    );
    for (const event of fresh.toReversed()) toast(eventLine(event).text);
    toastCursor.current.set(activeKey, newest);
  }, [activeKey, activity, tabs]);

  return null;
};

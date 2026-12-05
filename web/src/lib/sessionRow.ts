import type {
  BrowsePrRow,
  PrActivityEvent,
  PrActivityPayload,
  PrChecksPayload,
  PrIdentity,
  PrRefPayload,
} from "@purr/api-types";

import { moveTabs } from "../store.ts";
import {
  dotKind,
  tabActivity,
  unseenEvents,
  type DotKind,
  type LastSeenMark,
  type TabActivity,
} from "./activity.ts";
import { summarizeDiffSize, type DiffSizeStats } from "./diffSize.ts";
import { isTrackedActivity } from "./tabCard.ts";

/** A tab row's ref text, `repo#n`: the repo's own name as the server sends it. */
export const sessionLabel = ({ repoName, number }: PrRefPayload): string => `${repoName}#${number}`;

export const sessionTitle = ({ repoPath, number }: PrRefPayload): string => `${repoPath}#${number}`;

const STATE_ARIA_SUFFIX: Partial<Record<SessionRowState, string>> = {
  ready: "ready to merge",
  queued: "queued",
  "auto-merge": "auto-merge",
  conflicts: "merge conflicts",
};

export const sessionAriaLabel = (
  ref: PrRefPayload,
  title: string | undefined,
  activity: Pick<TabActivity, "showDot" | "unseenCount">,
  state?: SessionRowState | null,
  /** The login the tab acts as, with two or more identities. */
  actingLogin?: string | null,
  size?: DiffSizeStats,
): string => {
  const named = title ? `${sessionTitle(ref)} — ${title}` : sessionTitle(ref);
  const stateLabel = state ? STATE_ARIA_SUFFIX[state] : undefined;
  const withState = stateLabel ? `${named} · ${stateLabel}` : named;
  const withLogin = actingLogin ? `${withState} · as @${actingLogin}` : withState;
  const sizeSummary = size ? summarizeDiffSize(size) : null;
  const withSize = sizeSummary ? `${withLogin} · ${sizeSummary.ariaLabel}` : withLogin;
  if (!activity.showDot) return withSize;
  return activity.unseenCount > 0
    ? `${withSize} · ${activity.unseenCount} new`
    : `${withSize} · new`;
};

/** How many tabs show a dot. Takes no "you": whether a dot is lit does not depend on who you are, only its colour does. */
export const unseenSessionCount = (
  tabs: readonly PrRefPayload[],
  activity: Record<string, PrActivityPayload> | undefined | null,
  lastSeen: Record<string, LastSeenMark | undefined> | undefined | null,
): number => {
  let count = 0;
  for (const tab of tabs) {
    const key = tab.locator;
    const payload = activity?.[key];
    const mark = lastSeen?.[key];
    const act = tabActivity(payload, mark);
    if (act.showDot) {
      count++;
    }
  }
  return count;
};

/**
 * The Open sessions row's "since you last looked" line: the single most
 * important unseen change, in a few words, plus how many more there are.
 * Built on `tabActivity`'s own unseen decision (same events, same priority
 * as the tab dot), so the row and the dot can never disagree; the full
 * list stays in `tabActivity(...).tooltipLines` for the row's tooltip.
 * Null when nothing is unseen.
 */
export interface SessionSince {
  kind: DotKind;
  text: string;
  /** Unseen events beyond the one `text` names. */
  more: number;
}

const stateText = (from: string, to: string): string => {
  if (to === "MERGED") return "merged";
  if (to === "CLOSED") return "closed";
  if (from === "CLOSED" && to === "OPEN") return "reopened";
  if (to === "ready") return "ready for review";
  if (to === "draft") return "back to draft";
  return "state changed";
};

const eventText = (event: PrActivityEvent, sameKind: number): string => {
  switch (event.type) {
    case "state":
      return stateText(event.from, event.to);
    case "review": {
      const actor = event.login ?? "someone";
      if (event.state === "CHANGES_REQUESTED") return `${actor} requested changes`;
      if (event.state === "APPROVED") return `${actor} approved`;
      if (event.state === "COMMENTED") return `${actor} commented`;
      return "review dismissed";
    }
    case "review_requested":
      return "review requested";
    case "checks":
      switch (event.to) {
        case "success":
          return "checks passing";
        case "failure":
          return "checks failing";
        case "running":
          return "checks running";
        case "none":
          return "no checks";
      }
    case "commits":
      return sameKind > 1 ? `${sameKind} pushes` : "new commits";
    default:
      return "updated";
  }
};

export const sessionSince = (
  payload: PrActivityPayload | undefined,
  mark: LastSeenMark | undefined,
  /** The logins that count as you (`youOf`), as the tab dot reads them. */
  you: readonly string[],
): SessionSince | null => {
  const act = tabActivity(payload, mark, you);
  if (!act.showDot || act.kind === null || payload === undefined) return null;
  const unseen = unseenEvents(payload, mark);
  // The fallback (dot lit with no logged events, e.g. after a server restart)
  // has nothing more specific to say than that.
  if (unseen.length === 0) return { kind: act.kind, text: "updated", more: 0 };
  const lead = unseen.find((event) => dotKind([event], you) === act.kind);
  if (lead === undefined) return { kind: act.kind, text: "updated", more: unseen.length - 1 };
  const sameKind =
    lead.type === "commits" ? unseen.filter((event) => event.type === "commits").length : 1;
  return { kind: act.kind, text: eventText(lead, sameKind), more: unseen.length - sameKind };
};

export type SessionRowState =
  | "merged"
  | "closed"
  | "draft"
  | "ready"
  | "queued"
  | "auto-merge"
  | "conflicts";

/**
 * Mutually-exclusive row state badge across `<SessionLedger>` and `PrBrowser`.
 * Reads only server-derived answers; never re-computes mergeability on the client.
 */
export const sessionRowState = (
  identity: PrIdentity | undefined,
  payload: PrActivityPayload | undefined,
  checks?: Pick<PrChecksPayload, "headOid" | "readyToMerge" | "mergeable">,
): SessionRowState | null => {
  const tracked = isTrackedActivity(payload) ? payload : undefined;
  const state = tracked?.prState ?? identity?.state;
  if (state === "MERGED") return "merged";
  if (state === "CLOSED") return "closed";
  if (tracked?.isDraft ?? identity?.isDraft) return "draft";
  const checksCurrent =
    !tracked || !checks?.headOid || !tracked.headOid || checks.headOid === tracked.headOid;
  const ready = tracked
    ? tracked.readyToMerge === true
    : checksCurrent && checks?.readyToMerge === true;
  if (ready) return "ready";
  if (checksCurrent && checks?.mergeable === "CONFLICTING") return "conflicts";
  return null;
};

/** Maps a `BrowsePrRow` (already overlaid with any fresher live activity) to the
 * shared `SessionRowState` badge precedence. */
export const browseRowState = (pr: BrowsePrRow): SessionRowState | null => {
  if (pr.state === "MERGED") return "merged";
  if (pr.state === "CLOSED") return "closed";
  if (pr.isDraft) return "draft";
  if (pr.readyToMerge === true) return "ready";
  if (pr.inMergeQueue === true) return "queued";
  if (pr.autoMergeEnabled === true) return "auto-merge";
  if (pr.mergeable === "CONFLICTING") return "conflicts";
  return null;
};

/**
 * Display-space → store-space reorder for grouped session lists (`SessionLedger`).
 * `keys` is the contiguous display block being moved (one tab, or every member
 * of a custom/stack group) and `at` is where its first row lands in `displayTabs`
 * once `keys` itself is removed.
 *
 * Because `groupTabs` anchors each group at the FIRST `tabs[]` slot occupied by
 * any of its members, splicing `keys` just before the first store slot held by
 * any trailing display tab guarantees the rendered group order matches `at`
 * even when stack members were previously scattered across `tabs[]`.
 *
 * Returns the new 0-based display index of `moved` when a move occurred, or
 * `null` if the block was already at `at`.
 */
export const commitSessionDisplayMove = ({
  keys,
  at,
  moved,
  displayTabs,
  tabs,
}: {
  keys: readonly string[];
  at: number;
  moved?: PrRefPayload;
  displayTabs: readonly PrRefPayload[];
  tabs: readonly PrRefPayload[];
}): number | null => {
  const keySet = new Set(keys);
  const blockAt = displayTabs.findIndex((tab) => keySet.has(tab.locator));
  if (blockAt === -1) return null;
  const remainingDisplay = displayTabs.filter((tab) => !keySet.has(tab.locator));
  const clamped = Math.max(0, Math.min(at, remainingDisplay.length));
  if (clamped === blockAt) return null;
  const trailing = new Set(remainingDisplay.slice(clamped).map((ref) => ref.locator));
  const remainingStore = tabs.filter((tab) => !keySet.has(tab.locator));
  const firstTrailing = remainingStore.findIndex((tab) => trailing.has(tab.locator));
  moveTabs(keys, firstTrailing === -1 ? remainingStore.length : firstTrailing);
  if (!moved) return clamped;
  const offset = Math.max(0, keys.indexOf(moved.locator));
  return clamped + offset;
};

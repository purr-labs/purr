// Pure derivations behind the PR tab indicator (#4 of the indicators
// design): whether a tab has unseen upstream activity, which single dot
// color that activity earns, and the tooltip text listing it — all off the
// `useActivity` poll's `PrActivityPayload` plus the store's per-tab
// watermark (`lastSeen`, see `store.ts`). Nothing here touches the DOM or
// the store directly, so it's unit-testable without React.

import type { PrActivityEvent, PrActivityPayload } from "@purr/api-types";

import { relativeTime } from "./time.ts";

/**
 * The watermark for one PR tab: when it was last looked at, and what the
 * activity feed showed at that moment — `updatedAt`/`headOid` back the
 * restarted-server fallback (`hasUnseenActivity`'s second clause) for when
 * the event ring itself is empty. Mirrors `purr.lastSeen` in localStorage
 * (see `store.ts`) until the server-side UI-state persistence layer lands.
 */
export interface LastSeenMark {
  seenAt: string;
  updatedAt: string;
  headOid: string;
}

/**
 * Every event in `payload.events` (newest first) with `at` strictly after
 * `mark.seenAt` — the tooltip's content and the dot's priority pick both
 * read off this, never off the raw payload. No mark (a tab never activated)
 * always means no unseen events — first open is not "new".
 */
export const unseenEvents = (
  payload: PrActivityPayload,
  mark: LastSeenMark | undefined,
): PrActivityEvent[] => (mark ? payload.events.filter((event) => event.at > mark.seenAt) : []);

/**
 * Whether a tab's dot should show at all: any logged event since `seenAt`,
 * OR — the fallback for a server restart (or idle-eviction) that wiped the
 * ring — `updatedAt`/`headOid` have moved past what was last seen. A tab
 * with no mark yet (never activated) never shows a dot.
 */
export const hasUnseenActivity = (
  payload: PrActivityPayload,
  mark: LastSeenMark | undefined,
): boolean => {
  if (!mark) return false;
  if (payload.events.some((event) => event.at > mark.seenAt)) return true;
  return payload.updatedAt > mark.updatedAt || payload.headOid !== mark.headOid;
};

/** The dot's possible colors, in the design's own priority order (index 0 = highest). */
export type DotKind =
  | "state"
  | "changes-requested"
  | "approved"
  | "review-requested"
  | "checks-failure"
  | "commits"
  | "checks-success"
  | "commented"
  | "activity";

const DOT_PRIORITY: readonly DotKind[] = [
  "state",
  "changes-requested",
  "approved",
  "review-requested",
  "checks-failure",
  "commits",
  "checks-success",
  "commented",
  "activity",
];

/**
 * One event's dot kind. A `review_requested` only earns its own color when
 * it names the viewer (`viewerLogin`) — otherwise, and for a `DISMISSED`
 * review (no dedicated color in the design), it reads as the generic
 * `activity` bucket, still enough to keep the dot lit just at the lowest
 * priority.
 */
const kindOf = (event: PrActivityEvent, viewerLogin: string | null): DotKind => {
  switch (event.type) {
    case "state":
      return "state";
    case "review":
      if (event.state === "CHANGES_REQUESTED") return "changes-requested";
      if (event.state === "APPROVED") return "approved";
      if (event.state === "COMMENTED") return "commented";
      return "activity"; // DISMISSED
    case "review_requested":
      return viewerLogin !== null && event.login === viewerLogin ? "review-requested" : "activity";
    case "checks":
      if (event.to === "failure") return "checks-failure";
      if (event.to === "success") return "checks-success";
      return "activity"; // running/none
    case "commits":
      return "commits";
    case "activity":
      return "activity";
    default:
      return "activity";
  }
};

/**
 * The dot's color: the highest-priority kind among `events` (see
 * `DOT_PRIORITY`). Null for no events — callers should already be gating on
 * `hasUnseenActivity`/a non-empty `events` before asking.
 */
export const dotKind = (
  events: readonly PrActivityEvent[],
  viewerLogin: string | null = null,
): DotKind | null => {
  let best: DotKind | null = null;
  let bestRank = DOT_PRIORITY.length;
  for (const event of events) {
    const kind = kindOf(event, viewerLogin);
    const rank = DOT_PRIORITY.indexOf(kind);
    if (rank < bestRank) {
      bestRank = rank;
      best = kind;
    }
  }
  return best;
};

const shortOid = (oid: string): string => oid.slice(0, 7);

/** "merged" / "closed" / "reopened" / "ready for review" / "back to draft",
 * falling back to the raw values for anything the design doesn't name. */
const stateLine = (from: string, to: string): string => {
  if (to === "MERGED") return "merged";
  if (to === "CLOSED") return "closed";
  if (from === "CLOSED" && to === "OPEN") return "reopened";
  if (to === "ready") return "ready for review";
  if (to === "draft") return "back to draft";
  return `${from} → ${to}`;
};

/** One tooltip line for a single event, GitHub-glyph-prefixed per the design's mock. */
export const eventLine = (event: PrActivityEvent, now: number = Date.now()): string => {
  const time = relativeTime(event.at, now);
  switch (event.type) {
    case "commits":
      return `↑ new commits ${shortOid(event.from)} → ${shortOid(event.to)} · ${time}`;
    case "review":
      if (event.state === "CHANGES_REQUESTED")
        return `✗ ${event.login} requested changes · ${time}`;
      if (event.state === "APPROVED") return `✓ ${event.login} approved · ${time}`;
      if (event.state === "COMMENTED") return `💬 ${event.login} commented · ${time}`;
      return `– ${event.login}'s review dismissed · ${time}`;
    case "review_requested":
      return `review requested from ${event.login} · ${time}`;
    case "checks":
      if (event.to === "failure") return `● checks failing · ${time}`;
      if (event.to === "success") return `● checks passing · ${time}`;
      return `● checks ${event.to} · ${time}`;
    case "state":
      return `${stateLine(event.from, event.to)} · ${time}`;
    case "activity":
      return `· updated (comments or edits) · ${time}`;
    default:
      return `· updated (comments or edits) · ${time}`;
  }
};

/** How many unseen events the tooltip lists before folding the rest into "+N more". */
export const MAX_TOOLTIP_EVENTS = 5;

export interface TabTooltip {
  lines: string[];
  more: number;
}

/**
 * The tab's tooltip content: up to `MAX_TOOLTIP_EVENTS` unseen events,
 * newest first, plus how many more didn't fit. Callers prepend the tab's
 * own title line (`owner/repo#N`) — this only covers the activity part.
 */
export const tabTooltip = (
  payload: PrActivityPayload,
  mark: LastSeenMark | undefined,
  now: number = Date.now(),
): TabTooltip => {
  const events = unseenEvents(payload, mark);
  const shown = events.slice(0, MAX_TOOLTIP_EVENTS);
  return { lines: shown.map((event) => eventLine(event, now)), more: events.length - shown.length };
};

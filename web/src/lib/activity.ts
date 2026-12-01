// Pure derivations behind the PR tab indicator (#4 of the indicators
// design): whether a tab has unseen upstream activity, which single dot
// color that activity earns, and the tooltip text listing it — all off the
// `useActivity` poll's `PrActivityPayload` plus the store's per-tab
// watermark (`lastSeen`, see `store.ts`). Nothing here touches the DOM or
// the store directly, so it's unit-testable without React.

import type { PrActivityEvent, PrActivityPayload, PrQueueSummary } from "@purr/api-types";

import type { StatusLine } from "./statusMark.ts";
import { relativeTime } from "./time.ts";
import { isYou, NO_ONE, youOf } from "./you.ts";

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
  // An empty `headOid` means the poller has never observed this PR at all —
  // a fresh server restart (the ring is gone AND the poller hasn't re-tracked
  // it yet), or a restored tab whose PR-scoped routes haven't fired since —
  // see `Poller.activity`'s own empty-shape doc in src/poller.ts. That's "no
  // information yet", not a head move: treating it as changed lit a phantom
  // "· new" dot on every restored inactive tab, for every mark that ever
  // carried a real headOid, until the tab was visited once (which finally
  // re-tracks it via its own session request). `updatedAt` doesn't need the
  // same guard: an empty string always sorts BEFORE any real ISO timestamp,
  // so `payload.updatedAt > mark.updatedAt` is already false in this case.
  if (payload.headOid === "") return false;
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
 * it names one of your logins (`you`, compared without case as every login
 * is) — otherwise, and for a `DISMISSED` review (no dedicated color in the
 * design), it reads as the generic `activity` bucket, still enough to keep
 * the dot lit just at the lowest priority.
 */
const kindOf = (event: PrActivityEvent, you: readonly string[]): DotKind => {
  switch (event.type) {
    case "state":
      return "state";
    case "review":
      if (event.state === "CHANGES_REQUESTED") return "changes-requested";
      if (event.state === "APPROVED") return "approved";
      if (event.state === "COMMENTED") return "commented";
      return "activity"; // DISMISSED
    case "review_requested":
      return isYou(event.login, you) ? "review-requested" : "activity";
    case "checks":
      if (event.to === "failure") return "checks-failure";
      if (event.to === "success") return "checks-success";
      return "activity"; // running/none
    case "commits":
      return "commits";
    case "retarget":
      return "activity"; // no dedicated dot color in the design — surfaced via the refresh tooltip/toast (Task 204) instead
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
  /**
   * The logins that count as you (`youOf`); one login stands for the set of it. The one-login form
   * stays only for the frozen single-identity guard (`listsSingleIdentity.test.tsx`), which must
   * pass unchanged; every production caller passes the set.
   */
  you: readonly string[] | string | null = NO_ONE,
): DotKind | null => {
  const set = typeof you === "string" || you === null ? youOf(undefined, you) : you;
  let best: DotKind | null = null;
  let bestRank = DOT_PRIORITY.length;
  for (const event of events) {
    const kind = kindOf(event, set);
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

/** What changed in the merge queue or auto-merge, in the order a reader cares (§3.10). */
const queueLine = (from: PrQueueSummary, to: PrQueueSummary): StatusLine => {
  if (!from.queued && to.queued) return { mark: "queue_in", text: "added to the merge queue" };
  if (from.queued && !to.queued) return { mark: "queue_out", text: "left the merge queue" };
  if (from.autoMerge !== to.autoMerge)
    return { mark: null, text: to.autoMerge ? "auto-merge enabled" : "auto-merge disabled" };
  if (from.entryId !== to.entryId) return { mark: "queue_in", text: "re-added to the merge queue" };
  if (from.state !== to.state && to.state !== null) {
    return {
      mark: "queue_in",
      text: `merge queue: ${to.state.toLowerCase().replaceAll("_", " ")}`,
    };
  }
  return to.position === null
    ? { mark: null, text: "merge queue updated" }
    : { mark: "queue_in", text: `merge queue position ${to.position}` };
};

const withTime = (line: StatusLine, time: string): StatusLine => ({
  mark: line.mark,
  text: `${line.text} · ${time}`,
});

/** One tooltip line for a single event: its status mark (an icon, per the
 * design's GitHub-style mock) and its words, which name the event in full. */
export const eventLine = (event: PrActivityEvent, now: number = Date.now()): StatusLine => {
  const time = relativeTime(event.at, now);
  switch (event.type) {
    case "commits":
      return {
        mark: "commits",
        text: `new commits ${shortOid(event.from)} → ${shortOid(event.to)} · ${time}`,
      };
    case "review": {
      const actor = event.login ?? "someone";
      if (event.state === "CHANGES_REQUESTED") {
        return { mark: "changes_requested", text: `${actor} requested changes · ${time}` };
      }
      if (event.state === "APPROVED")
        return { mark: "approved", text: `${actor} approved · ${time}` };
      if (event.state === "COMMENTED") {
        return { mark: "commented", text: `${actor} commented · ${time}` };
      }
      return {
        mark: "dismissed",
        text: `${event.login ? `${event.login}'s` : "someone's"} review dismissed · ${time}`,
      };
    }
    case "review_requested":
      return { mark: "requested", text: `review requested from ${event.login} · ${time}` };
    case "checks":
      if (event.to === "failure")
        return { mark: "checks_failure", text: `checks failing · ${time}` };
      if (event.to === "success")
        return { mark: "checks_success", text: `checks passing · ${time}` };
      return { mark: "checks_running", text: `checks ${event.to} · ${time}` };
    case "state":
      return { mark: null, text: `${stateLine(event.from, event.to)} · ${time}` };
    case "retarget":
      return { mark: null, text: `retargeted ${event.from} → ${event.to} · ${time}` };
    case "queue":
      return withTime(queueLine(event.from, event.to), time);
    case "activity":
      return { mark: "updated", text: `updated (comments or edits) · ${time}` };
    default:
      return { mark: "updated", text: `updated (comments or edits) · ${time}` };
  }
};

/** How many unseen events the tooltip lists before folding the rest into "+N more". */
export const MAX_TOOLTIP_EVENTS = 5;

export interface TabTooltip {
  lines: StatusLine[];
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

/** The tab indicator's WHOLE derived state — dot color, tooltip content, and
 * the unseen count the aria-label suffix reads — from ONE decision, so the
 * dot and its tooltip can never disagree (see `tabActivity`'s own doc). */
export interface TabActivity {
  showDot: boolean;
  /** Null iff `showDot` is false — never a lit dot with no color. */
  kind: DotKind | null;
  tooltipLines: StatusLine[];
  tooltipMore: number;
  /** How many LOGGED events are unseen — what the "· N new" aria-label
   * suffix counts; 0 in the fallback case (below), where there's nothing to
   * count but the dot is still honestly lit. */
  unseenCount: number;
}

const NO_ACTIVITY: TabActivity = {
  showDot: false,
  kind: null,
  tooltipLines: [],
  tooltipMore: 0,
  unseenCount: 0,
};

/**
 * The tab indicator's dot color and its tooltip, derived from the SAME
 * unseen-events decision — `dotKind` used to fall back to the whole ring
 * when `unseenEvents` came back empty (the `updatedAt`/`headOid` fallback in
 * `hasUnseenActivity`, e.g. after a server restart wiped the ring), while
 * the tooltip kept calling `unseenEvents` fresh and got nothing: a lit,
 * colored dot with an EMPTY tooltip. Here both branches share one
 * `unseen`/`showDot` computation: real unseen events color the dot AND fill
 * the tooltip; the fallback (showDot true, no logged events to show) still
 * lights the dot — generically, as `activity` — with an honest tooltip line
 * rather than a blank popover or a borrowed color/list that doesn't match.
 */
export const tabActivity = (
  payload: PrActivityPayload | undefined,
  mark: LastSeenMark | undefined,
  /** The logins that count as you (`youOf`): a review request to any of them colours the dot. */
  you: readonly string[] = NO_ONE,
  now: number = Date.now(),
  /** How many unseen lines to keep before folding the rest into `more` —
   * defaults to `MAX_TOOLTIP_EVENTS` (the tab dot's own tooltip, absorbed
   * into the tab card now); the card itself asks for a lower cap (3) since
   * it already carries the state those events led to. */
  maxLines: number = MAX_TOOLTIP_EVENTS,
): TabActivity => {
  if (!payload) return NO_ACTIVITY;
  const unseen = unseenEvents(payload, mark);
  if (!hasUnseenActivity(payload, mark)) return NO_ACTIVITY;
  if (unseen.length > 0) {
    const shown = unseen.slice(0, maxLines);
    return {
      showDot: true,
      kind: dotKind(unseen, you) ?? "activity",
      tooltipLines: shown.map((event) => eventLine(event, now)),
      tooltipMore: unseen.length - shown.length,
      unseenCount: unseen.length,
    };
  }
  // The fallback path: `updatedAt`/`headOid` drifted past the mark (a
  // restarted server, or a ring evicted/expired past the 24h TTL) but the
  // event ring itself has nothing left to show for it. Still honest: light
  // the dot, but don't invent events or borrow the whole ring's color.
  return {
    showDot: true,
    kind: "activity",
    tooltipLines: [{ mark: "updated", text: "updated since you last looked" }],
    tooltipMore: 0,
    unseenCount: 0,
  };
};

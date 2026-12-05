import type {
  ChecksOverallState,
  PrActivityEvent,
  PrGithubState,
  PrStackSummaryRead,
  ReviewerState,
} from "@purr/api-types";
import { SUBMITTED_REVIEW_STATES, type PrStatus } from "./types.ts";

export interface EventBaseline {
  seq: number;
  headOid: string;
  baseRefName?: string;
  prState?: PrGithubState;
  isDraft?: boolean;
  stack?: PrStackSummaryRead | null;
  updatedAt: string;
}

export interface SharedObservationFields {
  headOid: string;
  baseRefName?: string;
  prState?: PrGithubState;
  isDraft?: boolean;
  stack?: PrStackSummaryRead | null;
  updatedAt?: string;
}

export const toStackSummary = (
  stack: PrStackSummaryRead | null | undefined,
): PrStackSummaryRead | null | undefined => {
  if (stack === undefined) return undefined;
  if (stack === null) return null;
  return {
    number: stack.number,
    size: stack.size,
    position: stack.position,
    baseRefName: stack.baseRefName,
  };
};

export const stackDiffers = (
  a: PrStackSummaryRead | null,
  b: PrStackSummaryRead | null,
): boolean => {
  if (a === null && b === null) return false;
  if (a === null || b === null) return true;
  return (
    a.number !== b.number ||
    a.size !== b.size ||
    a.position !== b.position ||
    a.baseRefName !== b.baseRefName
  );
};

export const diffSharedFields = (
  prev: SharedObservationFields,
  next: SharedObservationFields,
  at: string,
): PrActivityEvent[] => {
  const events: PrActivityEvent[] = [];

  if (next.headOid !== prev.headOid) {
    events.push({ type: "commits", at, from: prev.headOid, to: next.headOid });
  }

  if (
    prev.baseRefName !== undefined &&
    next.baseRefName !== undefined &&
    next.baseRefName !== prev.baseRefName
  ) {
    events.push({ type: "retarget", at, from: prev.baseRefName, to: next.baseRefName });
  }

  if (next.prState !== undefined && next.prState !== prev.prState) {
    events.push({ type: "state", at, from: prev.prState ?? "OPEN", to: next.prState });
  }
  if (next.isDraft !== undefined && next.isDraft !== prev.isDraft) {
    events.push({
      type: "state",
      at,
      from: (prev.isDraft ?? false) ? "draft" : "ready",
      to: next.isDraft ? "draft" : "ready",
    });
  }

  const prevStack = toStackSummary(prev.stack);
  const nextStack = toStackSummary(next.stack);
  if (prevStack !== undefined && nextStack !== undefined && stackDiffers(prevStack, nextStack)) {
    events.push({ type: "stack", at, from: prevStack, to: nextStack });
  }

  return events;
};

export const diffStatusOnly = (
  prev: PrStatus,
  next: PrStatus,
  at: string,
  principalOrLogin?: { host?: string; login: string } | string | null,
  currentHost?: string,
): PrActivityEvent[] => {
  const events: PrActivityEvent[] = [];

  const principal =
    typeof principalOrLogin === "string"
      ? { host: currentHost ?? "", login: principalOrLogin }
      : (principalOrLogin ?? null);

  const prevByLogin = new Map((prev.review?.reviewers ?? []).map((r) => [r.login, r] as const));
  for (const reviewer of next.review?.reviewers ?? []) {
    const before = prevByLogin.get(reviewer.login);
    if (SUBMITTED_REVIEW_STATES.has(reviewer.state)) {
      const isNewReview =
        !before ||
        before.state !== reviewer.state ||
        before.reviewedCommitOid !== reviewer.reviewedCommitOid;
      if (isNewReview) {
        const isOwn =
          reviewer.state !== "DISMISSED" &&
          reviewer.login !== "" &&
          principal !== null &&
          principal.login !== "" &&
          reviewer.login.toLowerCase() === principal.login.toLowerCase() &&
          (!currentHost || !principal.host || principal.host === currentHost);
        events.push({
          type: "review",
          at,
          login: reviewer.login,
          state: reviewer.state,
          ...(isOwn ? { own: true as const } : {}),
        });
      }
    } else if (reviewer.state === "REQUESTED" && (!before || before.state !== "REQUESTED")) {
      events.push({ type: "review_requested", at, login: reviewer.login });
    }
  }

  const prevAnon = prev.anonymousReviews ?? prev.review?.anonymousReviews ?? [];
  const nextAnon = next.anonymousReviews ?? next.review?.anonymousReviews ?? [];
  const prevHadIdless =
    prev.hasUnidentifiedAnonymousReviews ?? prev.review?.hasUnidentifiedAnonymousReviews ?? false;

  // Legacy anonymous-review baseline limitation: id-less legacy data gives
  // one silent baseline, and an anonymous review that arrives during that
  // first id-bearing poll is not reported.
  const isFirstIdObservationAfterIdless = prevAnon.length === 0 && prevHadIdless;

  if (!isFirstIdObservationAfterIdless) {
    const prevAnonById = new Map(prevAnon.map((r) => [r.id, r] as const));
    for (const anon of nextAnon) {
      const before = prevAnonById.get(anon.id);
      const isNew = !before || before.state !== anon.state;
      // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- state is normalized to ReviewerState
      const state = anon.state as ReviewerState;
      if (isNew && SUBMITTED_REVIEW_STATES.has(state)) {
        events.push({
          type: "review",
          at,
          login: null,
          state,
        });
      }
    }
  }

  const prevOverall: ChecksOverallState = prev.checks?.overall ?? "none";
  const nextOverall: ChecksOverallState = next.checks?.overall ?? "none";
  if (nextOverall !== prevOverall) {
    events.push({ type: "checks", at, from: prevOverall, to: nextOverall });
  }

  return events;
};

export const diffStatus = (
  prev: PrStatus,
  next: PrStatus,
  at: string,
  principalOrLogin?: { host?: string; login: string } | string | null,
  currentHost?: string,
): PrActivityEvent[] => {
  const shared = diffSharedFields(prev, next, at);
  const statusOnly = diffStatusOnly(prev, next, at, principalOrLogin, currentHost);
  const typedEvents = [...shared, ...statusOnly];

  if (typedEvents.length === 0 && next.updatedAt !== prev.updatedAt) {
    typedEvents.push({ type: "activity", at });
  }

  return typedEvents;
};

/** The activity ring's cap — old enough that a tab's tooltip never needs to
 * scroll, new enough that a long-idle-then-reopened tab isn't buried. */
export const MAX_ACTIVITY_EVENTS = 50;

/** Events older than this are dropped on every append — see `pruneEvents`. */
export const ACTIVITY_EVENT_TTL_MS = 24 * 60 * 60 * 1000;

/**
 * Applies the ring's bound: drops events older than `ACTIVITY_EVENT_TTL_MS`
 * (relative to `now`), then caps at `MAX_ACTIVITY_EVENTS` — `events` is
 * assumed newest-first already, so the cap simply truncates the tail.
 * Exported for direct unit-testing.
 */
export const pruneEvents = (events: readonly PrActivityEvent[], now: number): PrActivityEvent[] =>
  events
    .filter((event) => now - Date.parse(event.at) <= ACTIVITY_EVENT_TTL_MS)
    .slice(0, MAX_ACTIVITY_EVENTS);

/**
 * A merge commit is comparable only when it is a non-empty string.
 * Empty or non-string values (such as null/undefined) are not evidence.
 */
export const comparableCommit = (commit: unknown): string | undefined => {
  if (typeof commit === "string" && commit.trim().length > 0) {
    return commit;
  }
  return undefined;
};

export const toReleasedHeldEvent = (
  entry: { event: PrActivityEvent; observedAt: string },
  timestamp: number,
): PrActivityEvent => {
  const at = new Date(timestamp).toISOString();
  return entry.event.type === "state"
    ? {
        ...entry.event,
        at,
        observedAt: entry.observedAt,
      }
    : { ...entry.event, at };
};

/** Whether a MERGED transition is the user's own merge with this commit (§3.9). */
export const isOwnMerge = (status: PrStatus, mergeCommitOid: string | null): boolean => {
  const statusCommit = comparableCommit(status.lifecycle?.merged?.commitOid);
  const ownCommit = comparableCommit(mergeCommitOid);
  return statusCommit !== undefined && ownCommit !== undefined && statusCommit === ownCommit;
};

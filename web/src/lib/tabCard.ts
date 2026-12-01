// The PR tab tooltip's at-a-glance card (docs/superpowers/specs/
// 2026-09-02-tab-tooltip-design.md, extended by
// 2026-09-03-tab-identity-design.md §7). Pure model builder: `buildTabCard`
// turns whatever a tab's identity snapshot, cached queries and live activity
// hold into a fixed, ordered set of line slots — a slot with no data is
// DROPPED, never rendered as "—". `components/TabCard.tsx` is the only
// caller; it does the (cache-only) reads and renders this model's lines.
//
// "Open to load details" is GONE as a concept: every open tab now carries at
// least an identity snapshot (title, and usually author/state/branches), so
// the four tiers are just how much is known — T0 the ref alone (offline, on a
// PR never opened before, with no snapshot: essentially never after the first
// successful boot), T1 a snapshot, T2 a snapshot plus live activity, T3 a
// cached session. A card with one line is visibly "less", not broken, and the
// single `as of …` footer says how old the newest non-live source is.
//
// Nothing here fetches, and nothing here re-derives a verdict/court/checks
// rollup GitHub or another module already computed — every heavy lift is
// reused: `prStatusChip` (the header's own chip mapping), `reviewPillLabel`/
// `reviewPillStale` (the header's review pill grammar), `deriveCourt` (the
// whose-court heuristic), `checksCounts` (the checks chip's rollup math),
// `inboxProgress` (the inbox's own unresolved count), `tabActivity` (the
// dot's own unseen-events derivation, capped lower here).

import type {
  ChecksRollupPayload,
  PrActivityPayload,
  PrChecksPayload,
  PrGithubState,
  PrIdentity,
  PrLifecyclePayload,
  PrRefPayload,
  ReviewPayload,
  ReviewStatePayload,
  ReviewSummary,
  SessionPayload,
} from "@purr/api-types";

import { tabActivity, type LastSeenMark } from "./activity.ts";
import { checksCounts } from "./checks.ts";
import { deriveCourt } from "./court.ts";
import { inboxProgress } from "./inbox.ts";
import { prRefKey } from "./prRef.ts";
import { prStatusChip, type PrStatusChip } from "./prState.ts";
import {
  LATEST_VERB,
  reviewPillParts,
  reviewPillStale,
  type ReviewPillPart,
} from "./reviewPill.ts";
import type { StatusLine } from "./statusMark.ts";
import { mergedIntoLabel } from "./tabIdentity.ts";
import { relativeTime } from "./time.ts";

/** How many unseen lines the card keeps before folding the rest into
 * `more` — down from the dot tooltip's own `MAX_TOOLTIP_EVENTS` (5): the
 * card already carries the state those events led to, so it needs fewer of
 * them spelled out (§1.2's line-order note). */
const CARD_MAX_UNSEEN_LINES = 3;

/** How old a used cache entry (`sessionAt`/`reviewAt`/`checksAt`) must be,
 * on an INACTIVE tab, before the card appends the staleness footer (§2.4). */
const STALE_FOOTER_MS = 5 * 60_000;

export interface TabCardInputs {
  ref: PrRefPayload;
  activity?: PrActivityPayload;
  mark?: LastSeenMark;
  /**
   * The STORED identity snapshot for this tab (`store.identities[key]`), not
   * an already-merged effective identity: the §2.1 precedence between it, a
   * cached session and the live activity feed is done HERE, where it is
   * testable. Absent = tier 0, the ref alone.
   */
  identity?: PrIdentity;
  session?: SessionPayload;
  /** `queryClient.getQueryState(sessionKey(ref))?.dataUpdatedAt` — 0/undefined
   * when there's no cache entry to date. */
  sessionAt?: number;
  /** The session query's own `isError` — distinguishes "never fetched" (no
   * session cached, which is now an ordinary tier rather than a defect) from
   * "fetched and failed", the one case that still earns its own line. */
  sessionErrored?: boolean;
  review?: ReviewPayload;
  reviewAt?: number;
  checks?: PrChecksPayload;
  checksAt?: number;
  /** From the active tab's session, else the first cached session that has
   * one, else null — computed strip-wide by the caller (see `PrTabs.tsx`),
   * never re-derived here. The review pill's "you": it stays on one
   * identity's login, since one identity cannot answer for another. */
  viewerLogin: string | null;
  /** The logins that count as you (`youOf` of `viewerLogin`), computed
   * strip-wide by the caller: the court and the activity dot read the set. */
  you: readonly string[];
  /** The active tab never shows the staleness footer (§2.4) — its queries
   * are live. */
  active: boolean;
  now: number;
}

export interface TabCardIdentity {
  ref: string;
  chip?: PrStatusChip;
  author?: string;
  branches?: { head: string; base: string };
}

export interface TabCardSize {
  additions: number;
  deletions: number;
  files?: number;
  summary?: ReviewSummary;
}

export interface TabCardVerdict {
  /** `reviewPillParts`, the pill's own parts, plus a trailing "stale" part
   * when `reviewPillStale` — see §1.2's per-line rule: "a dashed outline
   * alone is not legible at tooltip size". */
  parts: ReviewPillPart[];
  stale: boolean;
}

export interface TabCardModel {
  title?: string;
  identity: TabCardIdentity;
  /** The compact stack summary (design §3) — undefined off a non-stacked
   * PR or a tab whose identity hasn't answered yet. */
  stack?: { number: number; position: number; size: number };
  size?: TabCardSize;
  verdict?: TabCardVerdict;
  court?: string;
  checks?: StatusLine;
  threads?: string;
  /** The last-activity line — `updated …`/`merged by … into …`/`closed …`. */
  activity?: string;
  /** Unseen-activity lines (`tabActivity`'s own text), capped at
   * `CARD_MAX_UNSEEN_LINES`. */
  unseen: StatusLine[];
  more: number;
  /** An INACTIVE tab whose session query errored (not just never-fetched)
   * — never for the active tab, whose own error is already surfaced by
   * `App.tsx`. There is no longer an "open to load details" counterpart: a
   * tab with no session is not a defect, it is a tier (§7), and it renders
   * what it knows. */
  loadError?: string;
  /** `relativeTime` of the newest NON-LIVE source actually used — a cached
   * session/review/checks entry, or the identity snapshot's own `asOf` — iff
   * the staleness footer should render (§7: `as of …`, one string for every
   * tier). Live activity is deliberately not a source here: it is fresh by
   * construction and its presence does not make a cached verdict fresher. */
  staleAs?: string;
}

/** One (rollup, fetch-time) pair — `checks`/`session` both carry a checks
 * rollup and a review verdict at their own last-fetch time; picking
 * "whichever is fresher" (§2.1) is the same comparison for both, so this is
 * shared plumbing rather than two copies of the same reduce. */
interface Dated<T> {
  value: T;
  at: number;
}

const freshest = <T>(entries: readonly Dated<T>[]): T | undefined => {
  if (entries.length === 0) return undefined;
  // Strict `>`, not `>=`: every caller below builds its array `[checks,
  // session]` in that order, so on a TIE `reduce`'s accumulator (`a`) is
  // already the checks entry — `>=` let a tied `session` win instead,
  // backwards from §2.1's "pr-checks if its dataUpdatedAt ≥ session's".
  return entries.reduce((a, b) => (b.at > a.at ? b : a)).value;
};

interface ReviewSource {
  review: ReviewStatePayload;
  lifecycle: PrLifecyclePayload;
}

/** §2.1's review-verdict/lifecycle freshness rule: whichever of `checks`/
 * `session` has the later `dataUpdatedAt`; only one present just wins. */
const pickReviewSource = (
  checks: PrChecksPayload | undefined,
  checksAt: number | undefined,
  session: SessionPayload | undefined,
  sessionAt: number | undefined,
): ReviewSource | undefined =>
  freshest<ReviewSource>(
    [
      checks && {
        value: { review: checks.review, lifecycle: checks.lifecycle },
        at: checksAt ?? 0,
      },
      session && {
        value: { review: session.pr.review, lifecycle: session.pr.lifecycle },
        at: sessionAt ?? 0,
      },
    ].filter((entry): entry is Dated<ReviewSource> => Boolean(entry)),
  );

/** §2.1's checks-rollup freshness rule, same shape as `pickReviewSource`. */
const pickChecksRollup = (
  checks: PrChecksPayload | undefined,
  checksAt: number | undefined,
  session: SessionPayload | undefined,
  sessionAt: number | undefined,
): ChecksRollupPayload | undefined =>
  freshest<ChecksRollupPayload>(
    [
      checks && { value: checks.checks, at: checksAt ?? 0 },
      session && { value: session.pr.checks, at: sessionAt ?? 0 },
    ].filter((entry): entry is Dated<ChecksRollupPayload> => Boolean(entry)),
  );

/** The fine-grained checks line off a real rollup — counts included. */
const fineChecksLine = (rollup: ChecksRollupPayload): StatusLine | undefined => {
  const { failing, running, total } = checksCounts(rollup);
  if (rollup.overall === "success") {
    return { mark: "checks_success", text: `checks ${total}/${total}` };
  }
  if (rollup.overall === "failure") {
    return { mark: "checks_failure", text: `checks ${failing} failing` };
  }
  if (rollup.overall === "running") {
    return { mark: "checks_running", text: `checks ${running} running` };
  }
  return undefined; // "none"
};

/** The coarse checks line off `activity.checksOverall` alone — no counts,
 * used both when there is no B rollup to ask AND when A disagrees with it
 * (§1.2: "counts would be lies" if the two disagree). */
const coarseChecksLine = (overall: PrActivityPayload["checksOverall"]): StatusLine | undefined => {
  if (overall === "success") return { mark: "checks_success", text: "checks passing" };
  if (overall === "failure") return { mark: "checks_failure", text: "checks failing" };
  if (overall === "running") return { mark: "checks_running", text: "checks running" };
  return undefined; // "none"
};

/** Whether the poller has ever actually observed this PR at all — the
 * empty shape (`updatedAt: "" && headOid: ""`, `Poller.activity`'s own doc)
 * means "no data yet", and its `checksOverall` (always the literal "none",
 * never optional like `prState`/`isDraft`) is NOT an authoritative "no
 * checks" answer for that PR — just an absence purr must not treat as one.
 * Without this guard, an untracked tab's "none" registered as a
 * DISAGREEMENT against a genuine ✓/✗/● rollup from `session`/`checks` and
 * downgraded it to nothing, purely because the poller hadn't caught up yet. */
export const isTrackedActivity = (activity: PrActivityPayload | undefined): boolean =>
  activity !== undefined && (activity.updatedAt !== "" || activity.headOid !== "");

const checksLine = (
  rollup: ChecksRollupPayload | undefined,
  activity: PrActivityPayload | undefined,
): StatusLine | undefined => {
  const tracked = isTrackedActivity(activity) ? activity : undefined;
  if (rollup) {
    const disagrees = tracked !== undefined && tracked.checksOverall !== rollup.overall;
    return disagrees ? coarseChecksLine(tracked.checksOverall) : fineChecksLine(rollup);
  }
  return tracked ? coarseChecksLine(tracked.checksOverall) : undefined;
};

const threadsLine = (review: ReviewPayload | undefined): string | undefined => {
  if (!review) return undefined;
  const { unresolved } = inboxProgress(review.threads);
  if (unresolved === 0) return "no unresolved threads";
  return unresolved === 1 ? "1 unresolved thread" : `${unresolved} unresolved threads`;
};

const verdictOf = (
  source: ReviewSource | undefined,
  viewerLogin: string | null,
): TabCardVerdict | undefined => {
  if (!source) return undefined;
  const parts = reviewPillParts(source.review, viewerLogin);
  if (parts === null) return undefined;
  const stale = reviewPillStale(source.review);
  return {
    parts: stale ? [...parts, { mark: null, verb: null, text: "stale" }] : parts,
    stale,
  };
};

const courtOf = (
  source: ReviewSource | undefined,
  review: ReviewPayload | undefined,
  state: PrGithubState | undefined,
  isDraft: boolean,
  author: string,
  you: readonly string[],
): string | undefined => {
  if (!source || !review || state === undefined) return undefined;
  const verdict = deriveCourt({
    review: source.review,
    prState: state,
    isDraft,
    lifecycle: source.lifecycle,
    threads: review.threads,
    author,
    you,
  });
  return verdict.side === "nobody" ? undefined : verdict.headline;
};

/** The last-activity line: the merged/closed variant when the EFFECTIVE
 * state says so and the chosen lifecycle actually has the details;
 * otherwise `updated <relativeTime> · last: <login> <verb> <relativeTime>`
 * (either half may be missing — see §1.2's per-line rule). */
const activityLine = (
  state: PrGithubState | undefined,
  source: ReviewSource | undefined,
  activityPayload: PrActivityPayload | undefined,
  /** The identity snapshot's own `updatedAt` — GitHub's timestamp for the PR,
   * the LAST fallback: it is what gives a T1 tab (a restored tab with nothing
   * but a snapshot) an `updated 2h ago` line at all. */
  snapshotUpdatedAt: string | undefined,
  now: number,
  stack: PrIdentity["stack"],
): string | undefined => {
  if (state === "MERGED" && source?.lifecycle.merged) {
    const { by, at } = source.lifecycle.merged;
    const into = mergedIntoLabel(source.lifecycle, stack) ?? source.lifecycle.merged.into;
    return `merged by ${by ?? "someone"} into ${into} · ${relativeTime(at, now)}`;
  }
  if (state === "CLOSED" && source?.lifecycle.closedAt) {
    return `closed · ${relativeTime(source.lifecycle.closedAt, now)}`;
  }
  const latest = source?.review.latest;
  const updatedIso =
    activityPayload?.updatedAt && activityPayload.updatedAt !== ""
      ? activityPayload.updatedAt
      : (latest?.submittedAt ?? snapshotUpdatedAt);
  if (!updatedIso) return undefined;
  let line = `updated ${relativeTime(updatedIso, now)}`;
  if (latest) {
    line += ` · last: ${latest.login} ${LATEST_VERB[latest.state]} ${relativeTime(latest.submittedAt, now)}`;
  }
  return line;
};

/** Middle-truncates the branch-pair line's HEAD name once it exceeds
 * `maxChars` (§1.2: "truncates the head name from the middle … base never
 * truncates") — a character-count heuristic, not a measured-pixel one (the
 * design's own "exceed the card width" is a layout fact this pure model
 * can't observe); good enough to keep the line's single-line width sane
 * without a DOM measurement. */
export const truncateBranchHead = (name: string, maxChars = 24): string => {
  if (name.length <= maxChars) return name;
  const keep = maxChars - 1; // room for the ellipsis
  const head = Math.ceil(keep / 2);
  const tail = keep - head;
  return `${name.slice(0, head)}…${name.slice(name.length - tail)}`;
};

/**
 * The identity facts a snapshot and a cached session BOTH claim — the ones
 * §2.1 resolves by "whichever is newer" rather than by a fixed source order.
 * `undefined` means "this source doesn't know", so a title-only saved fallback
 * never shadows a session's author.
 */
interface IdentityFacts {
  title?: string;
  /** `null` is a real answer (a ghost account), distinct from not knowing. */
  author?: string | null;
  state?: PrGithubState;
  isDraft?: boolean;
  headRefName?: string;
  baseRefName?: string;
  updatedAt?: string;
  additions?: number;
  deletions?: number;
  changedFiles?: number;
}

const factsOfIdentity = (identity: PrIdentity | undefined): IdentityFacts | undefined =>
  identity && {
    title: identity.title,
    ...(identity.author === undefined ? {} : { author: identity.author }),
    ...(identity.state === undefined ? {} : { state: identity.state }),
    ...(identity.isDraft === undefined ? {} : { isDraft: identity.isDraft }),
    ...(identity.headRefName === undefined ? {} : { headRefName: identity.headRefName }),
    ...(identity.baseRefName === undefined ? {} : { baseRefName: identity.baseRefName }),
    ...(identity.updatedAt === undefined ? {} : { updatedAt: identity.updatedAt }),
    ...(identity.additions === undefined ? {} : { additions: identity.additions }),
    ...(identity.deletions === undefined ? {} : { deletions: identity.deletions }),
    ...(identity.changedFiles === undefined ? {} : { changedFiles: identity.changedFiles }),
  };

const factsOfSession = (session: SessionPayload | undefined): IdentityFacts | undefined =>
  session && {
    title: session.pr.title,
    ...(session.pr.author === undefined ? {} : { author: session.pr.author }),
    state: session.pr.state,
    isDraft: session.pr.isDraft,
    headRefName: session.pr.headRefName,
    baseRefName: session.pr.baseRefName,
    additions: session.pr.additions,
    deletions: session.pr.deletions,
    changedFiles: session.headFiles.length,
    // Deliberately no `updatedAt`: a session's `pr` has none, and the fetch
    // time is not GitHub's own timestamp.
  };

/**
 * §2.1's "newer of snapshot / session", per FIELD. On a tie the snapshot wins:
 * it was written FROM that session, so the two agree, and preferring it keeps
 * this independent of argument order.
 */
const pickFacts = (
  identity: PrIdentity | undefined,
  session: SessionPayload | undefined,
  sessionAt: number | undefined,
): (<K extends keyof IdentityFacts>(field: K) => IdentityFacts[K]) => {
  const fromIdentity = factsOfIdentity(identity);
  const fromSession = factsOfSession(session);
  const snapshotAt = identity === undefined ? NaN : Date.parse(identity.asOf);
  const sessionTime = sessionAt !== undefined && sessionAt > 0 ? sessionAt : NaN;
  const snapshotWins =
    !Number.isNaN(snapshotAt) && (Number.isNaN(sessionTime) || snapshotAt >= sessionTime);
  const order = snapshotWins ? [fromIdentity, fromSession] : [fromSession, fromIdentity];
  return (field) => order.find((facts) => facts?.[field] !== undefined)?.[field];
};

export const buildTabCard = (inputs: TabCardInputs): TabCardModel => {
  const {
    ref,
    activity,
    mark,
    identity,
    session,
    sessionAt,
    sessionErrored = false,
    review,
    reviewAt,
    checks,
    checksAt,
    viewerLogin,
    you,
    active,
    now,
  } = inputs;

  const pick = pickFacts(identity, session, sessionAt);
  const state = activity?.prState ?? checks?.prState ?? pick("state");
  const isDraft = activity?.isDraft ?? checks?.isDraft ?? pick("isDraft") === true;
  const chip = state !== undefined ? prStatusChip(state, isDraft) : undefined;
  // Live first (a tracked poll is newer than anything cached), then whichever
  // of the snapshot/session is newer.
  const trackedTitle = isTrackedActivity(activity) ? activity?.title : undefined;
  const title = trackedTitle ?? pick("title");
  const author = pick("author");
  const head = pick("headRefName");
  const base = pick("baseRefName");

  const reviewSource = pickReviewSource(checks, checksAt, session, sessionAt);
  const rollup = pickChecksRollup(checks, checksAt, session, sessionAt);

  const pickedAdditions = pick("additions");
  const pickedDeletions = pick("deletions");
  const pickedFiles = pick("changedFiles");
  const size: TabCardSize | undefined =
    pickedAdditions !== undefined || pickedDeletions !== undefined
      ? {
          additions: pickedAdditions ?? 0,
          deletions: pickedDeletions ?? 0,
          ...(pickedFiles === undefined ? {} : { files: pickedFiles }),
          ...(session ? { summary: session.summary } : {}),
        }
      : undefined;

  // The footer dates the newest NON-LIVE source the card used — the identity
  // snapshot counts (its `asOf` is exactly "when this was last confirmed"),
  // the live activity feed deliberately does not (§7). Newest wins, so a
  // 2h-old session next to a 1-minute-old snapshot is not stale.
  const snapshotAt = identity === undefined ? NaN : Date.parse(identity.asOf);
  const usedAts = [
    sessionAt,
    reviewAt,
    checksAt,
    Number.isNaN(snapshotAt) ? undefined : snapshotAt,
  ].filter((at): at is number => at !== undefined && at > 0);
  const newestUsedAt = usedAts.length > 0 ? Math.max(...usedAts) : undefined;
  const stale = !active && newestUsedAt !== undefined && now - newestUsedAt > STALE_FOOTER_MS;

  const { tooltipLines, tooltipMore } = tabActivity(
    activity,
    mark,
    you,
    now,
    CARD_MAX_UNSEEN_LINES,
  );

  return {
    title,
    identity: {
      ref: prRefKey(ref),
      chip,
      // A ghost author (`null`) drops the slot, like an unknown one — there is
      // no login to print either way.
      author: author ?? undefined,
      // Both halves or neither: `feat/x → ` is worse than no line at all, and
      // a saved-title fallback knows neither.
      branches: head !== undefined && base !== undefined ? { head, base } : undefined,
    },
    stack: identity?.stack
      ? {
          number: identity.stack.number,
          position: identity.stack.position,
          size: identity.stack.size,
        }
      : undefined,
    size,
    verdict: verdictOf(reviewSource, viewerLogin),
    court: courtOf(reviewSource, review, state, isDraft, author ?? "", you),
    checks: checksLine(rollup, activity),
    threads: threadsLine(review),
    activity: activityLine(state, reviewSource, activity, pick("updatedAt"), now, identity?.stack),
    unseen: tooltipLines,
    more: tooltipMore,
    // The active tab's own load failure is already surfaced by `App.tsx` —
    // this line is for an INACTIVE tab, where nothing else says so. It now
    // coexists with whatever the snapshot knows: "couldn't load" is about the
    // SESSION, not about the tab having nothing to show.
    loadError:
      session === undefined && sessionErrored && !active
        ? "couldn't load — open to retry"
        : undefined,
    staleAs: stale ? relativeTime(new Date(newestUsedAt).toISOString(), now) : undefined,
  };
};

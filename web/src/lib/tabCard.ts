// The PR tab tooltip's at-a-glance card (docs/superpowers/specs/
// 2026-09-02-tab-tooltip-design.md). Pure model builder: `buildTabCard`
// turns whatever a tab's cached queries (or none) hold into a fixed,
// ordered set of line slots — a slot with no data is DROPPED, never
// rendered as "—" (the explicit "open to load details" line is the one
// exception, §2.3). `components/TabCard.tsx` is the only caller; it does
// the (cache-only) reads and renders this model's lines.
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
  PrLifecyclePayload,
  PrRefPayload,
  ReviewPayload,
  ReviewStatePayload,
  SessionPayload,
} from "@purr/api-types";

import { tabActivity, type LastSeenMark } from "./activity.ts";
import { checksCounts } from "./checks.ts";
import { deriveCourt } from "./court.ts";
import { inboxProgress } from "./inbox.ts";
import { prRefKey } from "./prRef.ts";
import { prStatusChip, type PrStatusChip } from "./prState.ts";
import { LATEST_VERB, reviewPillLabel, reviewPillStale } from "./reviewPill.ts";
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
  session?: SessionPayload;
  /** `queryClient.getQueryState(sessionKey(ref))?.dataUpdatedAt` — 0/undefined
   * when there's no cache entry to date. */
  sessionAt?: number;
  /** The session query's own `isError` — distinguishes "never fetched" (no
   * `B` yet, §2.2/§2.3's "open to load details") from "fetched and failed"
   * (§2.6-ish: a real failure, not an absence). */
  sessionErrored?: boolean;
  review?: ReviewPayload;
  reviewAt?: number;
  checks?: PrChecksPayload;
  checksAt?: number;
  /** From the active tab's session, else the first cached session that has
   * one, else null — computed strip-wide by the caller (see `PrTabs.tsx`),
   * never re-derived here. */
  viewerLogin: string | null;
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
  files: number;
  reviewed?: number;
  total?: number;
}

export interface TabCardVerdict {
  /** `reviewPillLabel`'s text, with the word " stale" appended when
   * `reviewPillStale` — see §1.2's per-line rule: "a dashed outline alone
   * is not legible at tooltip size". */
  text: string;
  stale: boolean;
}

export interface TabCardModel {
  title?: string;
  identity: TabCardIdentity;
  size?: TabCardSize;
  verdict?: TabCardVerdict;
  court?: string;
  checks?: string;
  threads?: string;
  /** The last-activity line — `updated …`/`merged by … into …`/`closed …`. */
  activity?: string;
  /** Unseen-activity lines (`tabActivity`'s own text), capped at
   * `CARD_MAX_UNSEEN_LINES`. */
  unseen: string[];
  more: number;
  openToLoad: boolean;
  /** An INACTIVE tab whose session query errored (not just never-fetched)
   * — never for the active tab, whose own error is already surfaced by
   * `App.tsx`, and never together with `openToLoad` (mutually exclusive:
   * one names "nothing tried yet", the other "tried and failed"). */
  loadError?: string;
  /** `relativeTime` of the newest cache entry actually used, iff the
   * staleness footer (§2.4) should render. */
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
const fineChecksLine = (rollup: ChecksRollupPayload): string | undefined => {
  const { failing, running, total } = checksCounts(rollup);
  if (rollup.overall === "success") return `✓ checks ${total}/${total}`;
  if (rollup.overall === "failure") return `✗ checks ${failing} failing`;
  if (rollup.overall === "running") return `● checks ${running} running`;
  return undefined; // "none"
};

/** The coarse checks line off `activity.checksOverall` alone — no counts,
 * used both when there is no B rollup to ask AND when A disagrees with it
 * (§1.2: "counts would be lies" if the two disagree). */
const coarseChecksLine = (overall: PrActivityPayload["checksOverall"]): string | undefined => {
  if (overall === "success") return "✓ checks";
  if (overall === "failure") return "✗ checks failing";
  if (overall === "running") return "● checks running";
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
const isTrackedActivity = (activity: PrActivityPayload | undefined): boolean =>
  activity !== undefined && (activity.updatedAt !== "" || activity.headOid !== "");

const checksLine = (
  rollup: ChecksRollupPayload | undefined,
  activity: PrActivityPayload | undefined,
): string | undefined => {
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
  const text = reviewPillLabel(source.review, viewerLogin);
  if (text === null) return undefined;
  const stale = reviewPillStale(source.review);
  return { text: stale ? `${text} stale` : text, stale };
};

const courtOf = (
  source: ReviewSource | undefined,
  review: ReviewPayload | undefined,
  state: PrGithubState | undefined,
  isDraft: boolean,
  author: string,
  viewerLogin: string | null,
): string | undefined => {
  if (!source || !review || state === undefined) return undefined;
  const verdict = deriveCourt({
    review: source.review,
    prState: state,
    isDraft,
    lifecycle: source.lifecycle,
    threads: review.threads,
    author,
    viewerLogin,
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
  now: number,
): string | undefined => {
  if (state === "MERGED" && source?.lifecycle.merged) {
    const { by, at, into } = source.lifecycle.merged;
    return `merged by ${by ?? "someone"} into ${into} · ${relativeTime(at, now)}`;
  }
  if (state === "CLOSED" && source?.lifecycle.closedAt) {
    return `closed · ${relativeTime(source.lifecycle.closedAt, now)}`;
  }
  const latest = source?.review.latest;
  const updatedIso =
    activityPayload?.updatedAt && activityPayload.updatedAt !== ""
      ? activityPayload.updatedAt
      : latest?.submittedAt;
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

export const buildTabCard = (inputs: TabCardInputs): TabCardModel => {
  const {
    ref,
    activity,
    mark,
    session,
    sessionAt,
    sessionErrored = false,
    review,
    reviewAt,
    checks,
    checksAt,
    viewerLogin,
    active,
    now,
  } = inputs;

  const state = activity?.prState ?? checks?.prState ?? session?.pr.state;
  const isDraft = activity?.isDraft ?? checks?.isDraft ?? session?.pr.isDraft ?? false;
  const chip = state !== undefined ? prStatusChip(state, isDraft) : undefined;

  const reviewSource = pickReviewSource(checks, checksAt, session, sessionAt);
  const rollup = pickChecksRollup(checks, checksAt, session, sessionAt);

  const size: TabCardSize | undefined = session
    ? {
        additions: session.pr.additions,
        deletions: session.pr.deletions,
        files: session.headFiles.length,
        reviewed: session.summary.total > 0 ? session.summary.reviewed : undefined,
        total: session.summary.total > 0 ? session.summary.total : undefined,
      }
    : undefined;

  const usedAts = [sessionAt, reviewAt, checksAt].filter(
    (at): at is number => at !== undefined && at > 0,
  );
  const newestUsedAt = usedAts.length > 0 ? Math.max(...usedAts) : undefined;
  const stale = !active && newestUsedAt !== undefined && now - newestUsedAt > STALE_FOOTER_MS;

  const { tooltipLines, tooltipMore } = tabActivity(
    activity,
    mark,
    viewerLogin,
    now,
    CARD_MAX_UNSEEN_LINES,
  );

  return {
    title: session?.pr.title,
    identity: {
      ref: prRefKey(ref),
      chip,
      author: session?.pr.author,
      branches: session
        ? { head: session.pr.headRefName, base: session.pr.baseRefName }
        : undefined,
    },
    size,
    verdict: verdictOf(reviewSource, viewerLogin),
    court: courtOf(reviewSource, review, state, isDraft, session?.pr.author ?? "", viewerLogin),
    checks: checksLine(rollup, activity),
    threads: threadsLine(review),
    activity: activityLine(state, reviewSource, activity, now),
    unseen: tooltipLines,
    more: tooltipMore,
    openToLoad: session === undefined && !sessionErrored,
    // The active tab's own load failure is already surfaced by `App.tsx` —
    // this line is for an INACTIVE tab, where nothing else says so.
    loadError:
      session === undefined && sessionErrored && !active
        ? "couldn't load — open to retry"
        : undefined,
    staleAs: stale ? relativeTime(new Date(newestUsedAt).toISOString(), now) : undefined,
  };
};

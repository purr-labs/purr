// "Whose court" (#13 of the design spec, §3): a heuristic over the
// poller-fresh review state PLUS the review-payload's unresolved threads —
// the one input `useReview` holds that the 60s poll doesn't (§3.1). Pure and
// client-side on purpose: no fetch of its own, first match wins over the
// decision table R1–R12 (§3.3), ordered by purr's own opinion (documented
// inline at the ordering-sensitive rules).

import type {
  PrGithubState,
  PrLifecyclePayload,
  ReviewCommentPayload,
  ReviewStatePayload,
  ReviewThreadPayload,
} from "@purr/api-types";

import { sameLogin } from "./author.ts";
import { relativeTime } from "./time.ts";
import { isYou, youOf } from "./you.ts";

export type CourtSide = "author" | "reviewers" | "nobody";

/** The test key for every row of §3.3's decision table — one per `it`. */
export type CourtReason =
  | "merged"
  | "closed"
  | "draft"
  | "changes_requested"
  | "threads_await_author"
  | "rereview_after_push"
  | "requested"
  | "threads_await_reviewers"
  | "approved"
  | "approved_stale"
  | "pushed_after_comments"
  | "commented"
  | "no_reviewers"
  | "dismissed";

/**
 * The heuristic's whole output. `headline` is the chip's own short text
 * (§3.4's "chip" column, e.g. `"your court"`/`"carol's court"`); the
 * tooltip's fuller headline richness (an "(author)" suffix, a "— and
 * carol's" addition, or the "Reviewers' court: alice, carol" long form) is a
 * documented simplification this layer skips — `CourtIndicator` capitalizes
 * `headline` for the tooltip's first line instead of carrying a second
 * string for it. `who` is empty on the `author`/`nobody` sides (nobody's
 * name needs saying); non-empty on `reviewers`, in the same login order the
 * underlying `ReviewStatePayload` list already carries.
 */
export interface CourtVerdict {
  side: CourtSide;
  who: string[];
  reason: CourtReason;
  why: string;
  headline: string;
  /** Whether this is the VIEWER's own court — `court-yours` styling hook. */
  yours: boolean;
}

export interface DeriveCourtInput {
  review: ReviewStatePayload;
  prState: PrGithubState;
  isDraft: boolean;
  lifecycle: PrLifecyclePayload;
  /** Every thread on the PR — `deriveCourt` filters to unresolved itself
   * (outdated included, per §3.2 — GitHub keeps those open too). */
  threads: ReviewThreadPayload[];
  author: string;
  /**
   * The logins that count as you (`youOf`: every stored identity's while two
   * or more can act, else the surface's one login). Empty: nobody is you, as
   * an unknown viewer was.
   */
  you?: readonly string[];
  /**
   * One login standing for the set of it (`[viewerLogin]`, none for null); read only when `you` is
   * absent. Kept beside `you` (optional) only because the frozen single-identity guard
   * (`listsSingleIdentity.test.tsx`) must pass unchanged and calls it this way.
   */
  viewerLogin?: string | null;
}

type Role = "author" | "reviewer" | "observer" | "unknown";

/**
 * How the verdict is phrased for you. Reviewer before author: with two
 * identities, Personal's PR that Work reviews reads as Work's review (the
 * re-request nudge is the author's, not a reviewer's). With one identity the
 * author is never among the reviewers (`reviewState.ts`), so this is the old
 * order. Whose side is yours does not read the role: each side is checked
 * against the set (`isYours`).
 */
const displayReviewer = (login: string): string =>
  login.startsWith("team:") ? `@${login.slice(5)}` : login;

const roleOf = (review: ReviewStatePayload, author: string, you: readonly string[]): Role => {
  if (you.length === 0) return "unknown";
  if (
    review.reviewers.some((reviewer) => isYou(reviewer.login, you)) ||
    review.awaiting.some((login) => isYou(login, you))
  ) {
    return "reviewer";
  }
  if (isYou(author, you)) return "author";
  return "observer";
};

/** "alice", "alice and bob", or "alice, bob, and carol" — court prose reads
 * as full sentences, unlike the pill's terse "alice +2" (`lib/reviewPill.ts`
 * is a different grammar for a different slot). */
const joinAnd = (names: readonly string[]): string => {
  if (names.length === 0) return "";
  if (names.length === 1) return names[0]!;
  if (names.length === 2) return `${names[0]} and ${names[1]}`;
  return `${names.slice(0, -1).join(", ")}, and ${names[names.length - 1]}`;
};

/** A substantive (submitted, non-local) comment — pending/local comments are
 * ignored per §3.2: "unsubmitted" activity can't hand the ball anywhere. */
const isSubstantive = (comment: ReviewCommentPayload): boolean =>
  !comment.pending && !comment.local;

/** The tally behind R5/R8: unresolved threads split by whether the LAST
 * substantive comment is the PR author's own (§3.2's exact rule). */
interface ThreadTally {
  awaitingAuthorCount: number;
  awaitingReviewersCount: number;
  /** Distinct ROOT-comment authors across the "awaiting reviewers" threads,
   * excluding the PR author themselves (§3.2: "distinct root-comment
   * authors ≠ PR author"). */
  awaitingReviewersWho: string[];
}

const tallyThreads = (
  threads: readonly ReviewThreadPayload[] | undefined,
  author: string,
): ThreadTally => {
  let awaitingAuthorCount = 0;
  let awaitingReviewersCount = 0;
  const who = new Set<string>();
  for (const thread of threads ?? []) {
    if (thread.isResolved) continue;
    const substantive = thread.comments.filter(isSubstantive);
    const last = substantive.at(-1);
    if (!last) continue;
    if (!sameLogin(last.author, author)) {
      awaitingAuthorCount += 1;
    } else {
      awaitingReviewersCount += 1;
      const root = substantive[0];
      if (root?.author && !sameLogin(root.author, author)) who.add(root.author);
    }
  }
  return { awaitingAuthorCount, awaitingReviewersCount, awaitingReviewersWho: [...who] };
};

/** F5 (adversarial review): a ghost/deleted author (`pr.author` came back
 * null, so callers pass `""` rather than lie about who it is — see
 * `Header.tsx`'s `author: pr.author ?? ""`) must not render as the
 * name-shaped "'s court" with nothing before the apostrophe. */
const authorPossessive = (author: string): string => (author ? `${author}'s` : "the author's");

/** §3.4's chip text — the fuller tooltip-headline embellishments ("(author)",
 * "— and carol's", the "Reviewers' court: …" long form) are a documented
 * simplification `CourtIndicator` doesn't carry (see `CourtVerdict`'s doc). */
const headlineFor = (side: CourtSide, who: string[], yours: boolean, author: string): string => {
  if (side === "nobody") return "";
  if (yours) return "your court";
  if (side === "author") return `${authorPossessive(author)} court`;
  if (who.length === 1) return `${displayReviewer(who[0]!)}'s court`;
  return "reviewers' court";
};

/**
 * The author side is yours when the author is in the set; the reviewers side
 * when any login it waits on is. Each side is checked on its own, so a request
 * to Work is never answered by Personal's review: `who` stays keyed by login.
 */
const isYours = (
  side: CourtSide,
  who: string[],
  author: string,
  you: readonly string[],
): boolean => {
  if (side === "author") return isYou(author, you);
  if (side === "reviewers") return who.some((login) => isYou(login, you));
  return false;
};

/** Appends §3.4's "Nudge" line when the viewer is the author and the ball is
 * in the reviewers' court — the one case the author has an action for
 * (re-request), so it's worth naming where to find it. */
const withNudge = (why: string, side: CourtSide, role: Role): string =>
  side === "reviewers" && role === "author"
    ? `${why} Nudge: re-request from the review pill.`
    : why;

/**
 * The whose-court heuristic (§3.3's decision table, first match wins). See
 * the design doc's ordering notes: R4 before R5 (fresh changes requested is
 * the more specific author signal), R5 before R6 (replying in threads is
 * expected before a re-review), R7 after R6 (a stale changes-requested
 * reviewer is more urgent than a fresh request).
 */
export const deriveCourt = (input: DeriveCourtInput): CourtVerdict => {
  const { review, prState, isDraft, lifecycle, threads, author } = input;
  const you = input.you ?? youOf(undefined, input.viewerLogin ?? null);
  const role = roleOf(review, author, you);
  const changes = review.reviewers.filter((reviewer) => reviewer.state === "CHANGES_REQUESTED");
  const approvals = review.reviewers.filter((reviewer) => reviewer.state === "APPROVED");
  const comments = review.reviewers.filter((reviewer) => reviewer.state === "COMMENTED");
  const { awaitingAuthorCount, awaitingReviewersCount, awaitingReviewersWho } = tallyThreads(
    threads,
    author,
  );

  const build = (
    side: CourtSide,
    who: string[],
    reason: CourtReason,
    why: string,
  ): CourtVerdict => {
    const yours = isYours(side, who, author, you);
    return {
      side,
      who,
      reason,
      why: withNudge(why, side, role),
      headline: headlineFor(side, who, yours, author),
      yours,
    };
  };

  // R1 — merged.
  if (prState === "MERGED") {
    const merged = lifecycle.merged;
    const by = merged?.by ?? "someone";
    const into = merged?.into ?? "the base branch";
    const at = merged ? relativeTime(merged.at) : "";
    return build("nobody", [], "merged", `Merged by ${by} into ${into}${at ? ` · ${at}` : ""}`);
  }

  // R2 — closed (without merging).
  if (prState === "CLOSED") {
    const at = lifecycle.closedAt ? relativeTime(lifecycle.closedAt) : "";
    return build("nobody", [], "closed", `Closed${at ? ` · ${at}` : ""}`);
  }

  // R3 — draft.
  if (isDraft) {
    return build("author", [], "draft", "Draft — reviewers aren't expected to look yet.");
  }

  // R4 — any fresh (non-stale) CHANGES_REQUESTED.
  const freshChanges = changes.filter((reviewer) => !reviewer.stale);
  if (freshChanges.length > 0) {
    const names = freshChanges.map((reviewer) => reviewer.login);
    const submittedAt = freshChanges[0]!.submittedAt;
    const at = submittedAt ? relativeTime(submittedAt) : "";
    return build(
      "author",
      [],
      "changes_requested",
      `${joinAnd(names)} requested changes${at ? ` ${at}` : ""}; nothing pushed since.`,
    );
  }

  // R5 — unresolved threads waiting on the author.
  if (awaitingAuthorCount > 0) {
    // F10 (adversarial review): "1 unresolved thread await" — subject-verb
    // agreement needs the verb pluralized too, not just the noun.
    const verb = awaitingAuthorCount === 1 ? "awaits" : "await";
    return build(
      "author",
      [],
      "threads_await_author",
      `${awaitingAuthorCount} unresolved thread${awaitingAuthorCount === 1 ? "" : "s"} ${verb} the author's reply.`,
    );
  }

  // R6 — a stale CHANGES_REQUESTED (author pushed since the block).
  const staleChanges = changes.filter((reviewer) => reviewer.stale);
  if (staleChanges.length > 0) {
    const names = staleChanges.map((reviewer) => reviewer.login);
    const verb = names.length === 1 ? "needs" : "need";
    return build(
      "reviewers",
      names,
      "rereview_after_push",
      `Pushed after ${joinAnd(names)} requested changes — ${joinAnd(names)} ${verb} to re-review.`,
    );
  }

  // R7 — pending review requests.
  if (review.awaiting.length > 0) {
    let why = `Review requested from ${joinAnd(review.awaiting.map(displayReviewer))}; no review yet.`;
    if (approvals.length > 0) {
      why += ` ${joinAnd(approvals.map((reviewer) => reviewer.login))} approved.`;
    }
    return build("reviewers", review.awaiting, "requested", why);
  }

  // R8 — unresolved threads the author has replied in (ball back to
  // reviewers). F11 (adversarial review): the CONDITION is the raw thread
  // count (§3.2's `threadsAwaitingReviewers > 0`), not `who`'s length —
  // `who` excludes the PR author from the root-comment authors (§3.2: "≠
  // PR author"), so a thread the author both STARTED and last replied in
  // counts here (a real thread awaiting a reviewer) but contributes no name
  // to `who` at all. Gating on `who.length` instead used to skip R8
  // entirely for that thread, falling through to R9-R12 as if it didn't
  // exist. `who` can legitimately be empty even though R8 fires — see
  // `headlineFor`'s "reviewers' court" fallback for an empty `who`.
  if (awaitingReviewersCount > 0) {
    return build(
      "reviewers",
      awaitingReviewersWho,
      "threads_await_reviewers",
      `Author replied in ${awaitingReviewersCount} unresolved thread${awaitingReviewersCount === 1 ? "" : "s"} — reviewers to resolve or follow up.`,
    );
  }

  // R9 — approved (fresh or stale-since-push).
  if (approvals.length > 0) {
    const names = approvals.map((reviewer) => reviewer.login);
    const stale = approvals.some((reviewer) => reviewer.stale);
    return stale
      ? build(
          "author",
          [],
          "approved_stale",
          `Approved by ${joinAnd(names)} before the latest push — merge, or re-request review.`,
        )
      : build("author", [], "approved", `Approved by ${joinAnd(names)} — ready to merge.`);
  }

  // R10a/R10b — comments only, split by whether the author has since pushed.
  if (comments.length > 0) {
    const names = comments.map((reviewer) => reviewer.login);
    if (review.latest?.stale) {
      return build(
        "reviewers",
        names,
        "pushed_after_comments",
        `Pushed after ${joinAnd(names)}'s comments; no verdict yet.`,
      );
    }
    const submittedAt = comments[0]!.submittedAt;
    const at = submittedAt ? relativeTime(submittedAt) : "";
    return build(
      "author",
      [],
      "commented",
      `${joinAnd(names)} commented${at ? ` ${at}` : ""}; no response yet.`,
    );
  }

  // R11 — no reviewers requested, nobody has reviewed.
  if (review.reviewers.length === 0) {
    return build("author", [], "no_reviewers", "No reviewers requested yet.");
  }

  // R12 — fallback: dismissed reviews only (never affect the decision, but
  // still the reviewer set's only remaining content once every other rule's
  // condition has failed to match).
  const dismissedName = review.dismissed[0] ?? "A reviewer";
  return build(
    "author",
    [],
    "dismissed",
    `${dismissedName}'s review was dismissed — re-request when ready.`,
  );
};

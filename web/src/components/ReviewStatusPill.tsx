import { useMemo, useState, type ReactNode } from "react";
import { RotateCw, X } from "lucide-react";
import { createPortal } from "react-dom";
import { css, cva } from "styled-system/css";
import type { ReviewerState, ReviewerStatusPayload, ReviewStatePayload } from "@purr/api-types";

import { addReviewer, removeReviewer, requestReviewerAgain } from "../actions.ts";
import { sameLogin } from "../lib/author.ts";
import { reviewerAddKey, reviewerKey, useInflight } from "../lib/inflight.ts";
import {
  isGithubDisagreement,
  LATEST_VERB,
  reviewPillParts,
  reviewPillStale,
  STATE_LABEL,
  type ReviewMark,
  type ReviewPillPart,
} from "../lib/reviewPill.ts";
import { exactTime, relativeTime } from "../lib/time.ts";
import {
  TOOLTIP_TRIGGER_ATTR,
  TooltipAncestorsContext,
  TooltipPortalContext,
  useTooltipNesting,
} from "../lib/tooltipNesting.ts";
import { useTooltip } from "../lib/useTooltip.ts";
import { Surface } from "@/ui";
import { positionStyle } from "../ui/surface.ts";
import { useUi } from "../store.ts";
import { Avatar } from "./Avatar.tsx";
import { PersonPicker } from "./PersonPicker.tsx";
import { ButtonProgress, Spinner } from "./Spinner.tsx";
import { STATUS_MARK_ICON, ReviewPillPartsView } from "./statusIcons.tsx";

const reviewerPillRecipe = cva({
  base: {
    fontFamily: "[inherit]",
    fontSize: "small",
    display: "inline-flex",
    alignItems: "center",
    gap: "2",
    height: "[18px]",
    background: "control.bg",
    borderRadius: "full",
    paddingBlock: "0",
    paddingInline: "3.5",
    color: "text.muted",
    whiteSpace: "nowrap",
    boxSizing: "border-box",
    position: "relative",
    cursor: "default",
  },
  variants: {
    stale: {
      false: {
        border: "none",
      },
      true: {
        borderWidth: "1px",
        borderStyle: "dashed",
        borderColor: "yellow",
      },
    },
  },
  defaultVariants: {
    stale: false,
  },
});

const reviewerPopoverRecipe = cva({
  base: {
    zIndex: "tooltip",
    paddingTop: "3",
    paddingInline: "4.5",
    paddingBottom: "4",
    minWidth: "[260px]",
    maxWidth: "[420px]",
    whiteSpace: "normal",
    fontWeight: "normal",
  },
  variants: {
    above: {
      true: {
        paddingTop: "0",
        paddingBottom: "5.5",
      },
      false: {},
    },
  },
  defaultVariants: {
    above: false,
  },
});

const reviewerHeadingClass = css({
  paddingBlockEnd: "3",
  fontSize: "small",
  fontWeight: "semibold",
  color: "text.muted",
});

const reviewerSummaryClass = css({
  paddingBlockEnd: "3",
  borderBottomWidth: "1px",
  borderBottomStyle: "solid",
  borderBottomColor: "border.muted",
  fontSize: "small",
  color: "text.muted",
});

const reviewerListWrapClass = css({
  paddingBlockStart: "3",
});

const reviewerListClass = css({
  listStyle: "none",
  padding: "0",
  display: "flex",
  flexDirection: "column",
  gap: "2",
  maxHeight: "[260px]",
  overflowY: "auto",
});

const reviewerRowClass = css({
  display: "flex",
  alignItems: "center",
  gap: "3",
  fontFamily: "mono",
  fontSize: "small",
});

const reviewerGlyphRecipe = cva({
  base: {
    flex: "none",
    width: "[14px]",
    display: "inline-flex",
    alignItems: "center",
    justifyContent: "center",
    "& svg": {
      // Clear .mark-icon trailing space inside fixed-width glyph column
      // oxlint-disable-next-line @pandacss/no-margin-properties
      marginInlineEnd: "0",
    },
  },
  variants: {
    tone: {
      default: {},
      approved: { color: "green" },
      changesRequested: { color: "red" },
    },
  },
  defaultVariants: {
    tone: "default",
  },
});

const reviewerRowLoginClass = css({
  display: "flex",
  alignItems: "center",
  gap: "2",
  minWidth: "[0]",
});

const reviewerRowLoginTextClass = css({
  color: "text",
  overflow: "hidden",
  textOverflow: "ellipsis",
  whiteSpace: "nowrap",
});

const reviewerRowStateClass = css({
  flex: "[1]",
  color: "text.muted",
  whiteSpace: "nowrap",
});

const reviewerRequestBtnClass = css({
  flex: "none",
  borderWidth: "1px",
  borderStyle: "solid",
  borderColor: "border.muted",
  borderRadius: "full",
  background: "transparent",
  color: "text.muted",
  cursor: "pointer",
  fontFamily: "mono",
  fontSize: "small",
  paddingBlock: "0",
  paddingInline: "4",
  lineHeight: "[16px]",
  "&:hover:not(:disabled)": {
    color: "accent",
    borderColor: "accent",
  },
  "&:disabled": {
    cursor: "default",
    opacity: "[0.5]",
  },
});

const reviewerRemoveBtnClass = css({
  flex: "none",
  display: "inline-flex",
  alignItems: "center",
  justifyContent: "center",
  borderWidth: "1px",
  borderStyle: "solid",
  borderColor: "border.muted",
  borderRadius: "full",
  background: "transparent",
  color: "text.muted",
  cursor: "pointer",
  fontSize: "caption",
  lineHeight: "[1]",
  width: "[18px]",
  height: "[18px]",
  padding: "0",
  "&:hover:not(:disabled)": {
    color: "red",
    borderColor: "red",
  },
  "&:disabled": {
    cursor: "default",
    opacity: "[0.5]",
  },
});

const reviewerAddRowClass = css({
  paddingBlockStart: "2",
  borderTopWidth: "1px",
  borderTopStyle: "solid",
  borderTopColor: "border.muted",
});

const reRequestLabelClass = css({
  display: "inline-flex",
  alignItems: "center",
  // 0.3em matches legacy .mark-icon spacing
  // oxlint-disable-next-line @pandacss/prefer-token
  gap: "[0.3em]",
});

/** Each reviewer state's mark — the pill's own icon set
 * (`STATUS_MARK_ICON`), so a row and the pill never disagree on what
 * "approved" looks like. */
const STATE_MARK: Record<ReviewerState, ReviewMark> = {
  REQUESTED: "requested",
  PENDING: "requested",
  APPROVED: "approved",
  CHANGES_REQUESTED: "changes_requested",
  COMMENTED: "commented",
  DISMISSED: "dismissed",
};

const RE_REQUEST_LABEL = (
  <span className={reRequestLabelClass}>
    <RotateCw size={11} aria-hidden="true" />
    re-request
  </span>
);

const REMOVE_ICON = <X size={12} aria-hidden="true" />;

/** Only a reviewer who has actually submitted something (as opposed to a
 * bare, not-yet-answered request) is a candidate for the re-request action —
 * asking again before they've even looked once would be redundant with the
 * request they're already sitting on. */
const hasCompletedReview = (reviewer: ReviewerStatusPayload): boolean =>
  reviewer.state !== "REQUESTED" && reviewer.state !== "PENDING";

/**
 * A reviewer whose request is still pending (not yet answered) is the ONLY
 * one purr can remove — GitHub's `DELETE .../requested_reviewers` withdraws
 * an ASK, it cannot un-submit a review that already landed (there is no such
 * API). A completed review's row therefore never gets a "×": the honest
 * options there are re-request (asking again) or nothing, never a removal
 * that would silently imply the review itself got undone. Absorbed from
 * `ReviewerStrip.tsx` (the reviewers/assignees layer), which this component
 * replaces outright.
 *
 * `REQUESTED` only — NOT `PENDING` (F14, adversarial review): `PENDING` is
 * a review a reviewer has STARTED but not yet submitted ("review pending"),
 * a real GitHub review state (`PullRequestReview.state`), not the
 * unrecognized-state fallback the rest of this codebase's older comments
 * claimed it was (see `normalizeReviewState`'s doc in `src/reviewState.ts`
 * and `SUBMITTED_REVIEW_STATES`'s in `src/poller.ts`, both corrected). A
 * `PENDING` row has no associated review REQUEST for `DELETE
 * .../requested_reviewers` to withdraw — the reviewer already has an
 * unfinished draft sitting on GitHub's side, not an outstanding ask purr
 * can retract — so offering "×" there would 404/no-op against an API call
 * that isn't the right shape for what the button claims to do.
 */
const isPendingRequest = (reviewer: ReviewerStatusPayload): boolean =>
  reviewer.state === "REQUESTED";

/**
 * The popover's first line (§2.4): the newest SUBMITTED review among
 * non-REQUESTED reviewers — `review.latest`, already computed server-side
 * (`deriveReviewState`'s own doc: "newest submittedAt among non-REQUESTED
 * reviewers"). Deliberately omits the design doc's illustrative "at abc1234
 * (N commits behind head)" detail: `LatestReviewPayload` carries no commit
 * reference or behind-count (§1.3's actual shape), and inventing one here
 * would be UI state with no server-side truth behind it — see this layer's
 * reported spec deviation.
 */
const latestLine = (review: ReviewStatePayload): string | null => {
  const { latest } = review;
  if (!latest) return null;
  const time = relativeTime(latest.submittedAt);
  return `Latest: ${latest.login} ${LATEST_VERB[latest.state]}${time ? ` · ${time}` : ""}${
    latest.stale ? " · stale" : ""
  }`;
};

/**
 * The popover's GitHub-disagreement line (§1.5/§2.4): only rendered when
 * GitHub's own `reviewDecision` says something purr's derivation doesn't
 * already say for itself — either branch protection still wants a review
 * (`reviewRequired`) or GitHub is opinionated while purr has no names for it
 * (the pill's own §1.5 fallback, `reviewPillLabel`'s `githubFallback`).
 */
const githubLine = (review: ReviewStatePayload, reviewRequiredApplies: boolean): string | null => {
  // Same disagreement rule the pill's own text falls back on
  // (`reviewPillLabel`'s `isGithubDisagreement`) — kept as ONE function
  // rather than two copies of the §1.5 table, which is exactly how this
  // popover line and the pill text drifted apart in the first place (the
  // pill covered `commented` disagreeing with an opinionated
  // `githubDecision`; this line didn't). The dismissed-only guard mirrors
  // `reviewPillLabel`'s: a dismissal purr saw takes precedence over a
  // fallback line here too.
  const fallbackActive = review.dismissed.length === 0 && isGithubDisagreement(review);
  if (fallbackActive) return "per GitHub; reviewer not listed";
  // F9 (adversarial review): GitHub's `reviewDecision` can still read
  // `REVIEW_REQUIRED` on a MERGED PR (branch-protection state that never
  // updates once merge happens) or a DRAFT one (protection doesn't apply
  // to drafts, but GitHub reports it anyway) — `reviewRequired` alone
  // carries no awareness of either, since `deriveReviewState` never sees
  // PR state or draft-ness (a deliberate layer split — see `deriveCourt`'s
  // own separate `prState`/`isDraft`/`lifecycle` inputs for the same
  // reason). `reviewRequiredApplies` is that missing awareness, threaded
  // in by the caller (`Header.tsx`) rather than duplicated here.
  if (!reviewRequiredApplies || !review.reviewRequired) return null;
  // Purr has names (an "approved" verdict) but GitHub still wants more —
  // not enough approvals, or a missing CODEOWNER; distinct from the
  // "purr has nothing yet" REVIEW_REQUIRED case, which reads as a plain ask.
  return review.decision === "approved"
    ? "GitHub: review still required"
    : "GitHub: review required";
};

/**
 * The pill's visible text: `reviewPillLabel`'s verdict-driven text (§2.3)
 * when there's a verdict to report, else a management-only fallback —
 * absorbed from `ReviewerStrip.tsx`'s own `reviewerPillLabel`: reviewer
 * management is a sanctioned mutation, so the pill still renders even with
 * nothing to say, purely to keep add/remove reachable from somewhere.
 * "Add reviewer" with zero reviewers; otherwise a bare count — reachable
 * for a reviewer whose `state` is `PENDING`, a real GitHub review-in-
 * -progress state that (correctly, per its own doc) never contributes to
 * `decision` (F14, adversarial review corrected the earlier claim that gh
 * "never emits" `PENDING` — it does, and the popover's re-request row
 * stays reachable for that row too; the "×" does not — see
 * `isPendingRequest`'s doc).
 *
 * F7 (adversarial review): `locked` (MERGED/CLOSED, or an unknown viewer)
 * withholds the "Add reviewer…" row entirely (see the render below), so a
 * zero-reviewer PR in that state used to invite a click into an empty
 * popover with nothing to do — "Add reviewer" is a call to action that
 * `locked` has already taken off the table. "No reviewers" reports the
 * same fact without the false invitation.
 */
const pillParts = (
  review: ReviewStatePayload,
  viewerLogin: string | null,
  locked: boolean,
): ReviewPillPart[] => {
  const verdict = reviewPillParts(review, viewerLogin);
  if (verdict !== null) return verdict;
  const text =
    review.reviewers.length === 0
      ? locked
        ? "No reviewers"
        : "Add reviewer"
      : review.reviewers.length === 1
        ? "1 reviewer"
        : `${review.reviewers.length} reviewers`;
  return [{ mark: null, verb: null, text }];
};

/**
 * One popover row: the reviewer's state glyph + login + state label (with
 * submitted time and staleness), plus exactly one action depending on their
 * state — re-request for a completed review that isn't the viewer's own
 * (you can't re-request your own review), or remove ("×") for a still-
 * pending request (see `isPendingRequest`'s doc; absorbed from
 * `ReviewerStrip.tsx`). The pending state comes from the shared in-flight
 * registry, NOT component state: the popover closes and unmounts on every
 * mouse-out, and a registry key is the only thing that survives to keep the
 * button honestly disabled on reopen (same lesson as the old per-chip
 * button — see `requestReviewerAgain`'s doc in actions.ts).
 */
const ReviewerRow = ({
  reviewer,
  viewerLogin,
  locked,
}: {
  reviewer: ReviewerStatusPayload;
  viewerLogin: string | null;
  /** True on a MERGED/CLOSED PR, or while the viewer is unknown — GitHub
   * 422s a reviewer-request mutation on a PR that's no longer open, and an
   * unknown viewer can't safely be told apart from the reviewer they'd be
   * acting on (see `ReviewStatusPill`'s doc). Every action is withheld, not
   * just disabled-looking — same convention `requestable` already used for
   * the unknown-viewer half of this. Absorbed from `ReviewerStrip.tsx`. */
  locked: boolean;
}): ReactNode => {
  const pr = useUi((state) => state.pr);
  const requestPending = useInflight(pr ? reviewerKey(pr, reviewer.login) : null);
  const removePending = useInflight(pr ? reviewerAddKey(pr, reviewer.login) : null);
  // No actions at all while the viewer is UNKNOWN (null — a session built
  // offline never resolved `viewerLogin`): we can't tell whose row is whose,
  // and an enabled button on the viewer's own row is a broken affordance
  // (GitHub 422s a self-re-request). The rows stay informative read-only;
  // the buttons come back when a refresh resolves the viewer.
  // Never for a GitHub App: re-requesting resolves the login as a USER, and a
  // human account sharing the App's login would be asked instead.
  const requestable =
    !locked &&
    viewerLogin !== null &&
    reviewer.isBot !== true &&
    hasCompletedReview(reviewer) &&
    !sameLogin(reviewer.login, viewerLogin);
  const removable = !locked && isPendingRequest(reviewer);
  const glyphTone =
    reviewer.state === "APPROVED"
      ? "approved"
      : reviewer.state === "CHANGES_REQUESTED"
        ? "changesRequested"
        : "default";
  return (
    <li
      data-reviewer-row=""
      data-reviewer-state={reviewer.state.toLowerCase()}
      className={reviewerRowClass}
    >
      <span className={reviewerGlyphRecipe({ tone: glyphTone })} aria-hidden="true">
        {STATUS_MARK_ICON[STATE_MARK[reviewer.state]]}
      </span>
      <span className={reviewerRowLoginClass}>
        <Avatar login={reviewer.login} bot={reviewer.isBot} size={16} />
        <span className={reviewerRowLoginTextClass}>
          {reviewer.login}
          {sameLogin(reviewer.login, viewerLogin) ? " (you)" : ""}
        </span>
      </span>
      <span data-reviewer-state-label="" className={reviewerRowStateClass}>
        {STATE_LABEL[reviewer.state]}
        {reviewer.submittedAt && (
          <>
            {" "}
            ·{" "}
            {/* A plain title, NOT the <Tooltip> primitive (R2, adversarial
                review): same nested-Tooltip-closes-the-ancestor-popover bug
                as the removed row (C4) — a nested Tooltip here opens on
                HOVER (not just focus), so resting the pointer here past its
                ~400ms intent delay closed the whole popover mid-hover, and
                its own tip never even rendered (unmount-before-paint). */}
            <span title={exactTime(reviewer.submittedAt)}>
              {relativeTime(reviewer.submittedAt)}
            </span>
          </>
        )}
        {reviewer.stale ? " · stale" : ""}
      </span>
      {requestable && (
        <button
          type="button"
          data-reviewer-action="rerequest"
          className={reviewerRequestBtnClass}
          disabled={requestPending}
          aria-busy={requestPending || undefined}
          aria-label={`Re-request review from ${reviewer.login}`}
          onClick={() => void requestReviewerAgain(reviewer.login)}
        >
          <ButtonProgress
            busy={requestPending}
            idleLabel={RE_REQUEST_LABEL}
            busyLabel="requesting…"
          />
        </button>
      )}
      {removable && (
        // A plain `title`, NOT the `<Tooltip>` primitive — see
        // `AssigneeStrip.tsx`'s identical `AssigneeRow` doc (adversarial
        // review, C4): a nested `<Tooltip>` here opens on this button's own
        // focus, which closes THIS ancestor popover via `useTooltipNesting`
        // before the click that focused it ever lands. `title` is the SAME
        // text as `aria-label` (adversarial review, cheap) — a sighted mouse
        // user's hover hint and a screen reader's announced name should
        // never say two different things for the same button.
        <button
          type="button"
          data-reviewer-action="remove"
          className={reviewerRemoveBtnClass}
          title={`Remove the review request for ${reviewer.login}`}
          disabled={removePending}
          aria-busy={removePending || undefined}
          aria-label={`Remove the review request for ${reviewer.login}`}
          onClick={() => void removeReviewer(reviewer.login)}
        >
          {removePending ? <Spinner size="sm" /> : REMOVE_ICON}
        </button>
      )}
    </li>
  );
};

/**
 * The popover's own "Add reviewer…" row: a typeahead over the repo's
 * mentionable users (see `PersonPicker.tsx`), excluding anyone already a
 * reviewer (requested or completed), the viewer themself (GitHub 422s a
 * self-request, same restriction the re-request button already honors), and
 * the PR's own author — GitHub rejects requesting a review from the author
 * server-side too, and without this exclusion a non-author viewer picking
 * the author from the list got nothing but a generic "Add reviewer failed"
 * toast, no clue why. Absorbed from `ReviewerStrip.tsx`.
 */
const AddReviewerRow = ({
  reviewers,
  viewerLogin,
  authorLogin,
}: {
  reviewers: readonly ReviewerStatusPayload[];
  viewerLogin: string | null;
  authorLogin: string | null;
}): ReactNode => {
  const pr = useUi((state) => state.pr);
  const [pickedLogin, setPickedLogin] = useState<string | null>(null);
  const pending = useInflight(pr && pickedLogin ? reviewerAddKey(pr, pickedLogin) : null);
  const exclude = useMemo(() => {
    const logins = reviewers.map((reviewer) => reviewer.login.toLowerCase());
    if (viewerLogin) logins.push(viewerLogin.toLowerCase());
    if (authorLogin) logins.push(authorLogin.toLowerCase());
    return new Set(logins);
  }, [reviewers, viewerLogin, authorLogin]);
  return (
    <li className={reviewerAddRowClass}>
      <PersonPicker
        placeholder="Add reviewer…"
        exclude={exclude}
        pending={pending}
        onPick={(login) => {
          setPickedLogin(login);
          void addReviewer(login);
        }}
      />
    </li>
  );
};

/**
 * The header's review-status pill (§2 of the design spec): purr's own
 * verdict over the reviewer set — REPLACES both the old bare `reviewDecision`
 * chip and `ReviewerStrip`'s "octocat + 2" pill outright (§2.1's fold
 * decision: the decision IS a property of the reviewer set, so two chips
 * inevitably disagreed or repeated), AND ABSORBS `ReviewerStrip`'s reviewer
 * management (the "Add reviewer…" typeahead row, per-row remove for a still-
 * pending request, the "Add reviewer" zero-state) — that layer landed on
 * `ReviewerStrip.tsx` first, so folding it into this replacement is this
 * component's own job rather than a follow-up. `reviewPillLabel`
 * (`lib/reviewPill.ts`) turns the server's already-derived `ReviewStatePayload`
 * into the exact verdict text; `pillText` above falls back to "Add reviewer"
 * when there's no verdict AND no reviewers at all.
 *
 * The popover is the `ChecksIndicator`/old-`ReviewerStrip` pattern — a
 * non-portaled child of the trigger via `useTooltip`, NOT the shared
 * `<Tooltip>` primitive: it holds buttons and a typeahead input, which a
 * portaled popup would close before they were reachable (see
 * `lib/useTooltip.ts`'s doc). `ReviewerRow`/`AddReviewerRow` and the
 * popover's row/list class names are unchanged from `ReviewerStrip` on
 * purpose. `authorLogin`/`locked` are ALSO absorbed from `ReviewerStrip`'s
 * own concurrent fix round (excluding the author from the typeahead,
 * disabling add/remove while merged/closed or the viewer is unknown) —
 * `PersonPicker`'s `pushDismissible` registration and the checks-cache's
 * versioned writes live in `PersonPicker.tsx`/`actions.ts` respectively and
 * needed no porting here.
 */
export const ReviewStatusPill = ({
  review,
  viewerLogin = null,
  authorLogin = null,
  locked = false,
  reviewRequiredApplies = true,
  portal = false,
}: {
  review: ReviewStatePayload;
  viewerLogin?: string | null;
  /** The PR author's login, excluded from the "Add reviewer…" typeahead —
   * see `AddReviewerRow`'s doc. */
  authorLogin?: string | null;
  /** MERGED/CLOSED PR, or an unknown viewer — see `ReviewerRow`'s doc.
   * Withholds every add/remove/re-request affordance; rows stay read-only. */
  locked?: boolean;
  /** False on a MERGED/CLOSED/draft PR — see `githubLine`'s F9 doc. Default
   * `true` so every existing (open, non-draft) caller/test needs no change. */
  reviewRequiredApplies?: boolean;
  portal?: boolean;
}): ReactNode => {
  // Instant open, same as ChecksIndicator: the pill is deliberately terse,
  // so its hover IS the point of the interaction rather than an aside.
  const { open, id, position, triggerRef, tooltipRef, triggerProps, close, registerPortal } =
    useTooltip({
      hoverDelayMs: 0,
    });
  const descendantAncestors = useTooltipNesting(open, close);
  const parts = pillParts(review, viewerLogin, locked);

  const stale = reviewPillStale(review);
  const latest = latestLine(review);
  const github = githubLine(review, reviewRequiredApplies);

  return (
    <TooltipAncestorsContext.Provider value={descendantAncestors}>
      {/* Stays a <span>, not a <div> (adversarial review, cheap): it ends up
          holding the <div role="dialog"> below once open, which is the SAME
          span-cannot-contain-block-content nesting the popover's own fix
          (below) addresses one level down — noted rather than silently
          left, but NOT changed here: `.chip` is shared by ~24 call sites
          across the app that all depend on its default INLINE flow to sit
          next to other header text/badges, and swapping to a block-ish
          <div style={{ display: "inline-flex" }}> would need a real visual
          check (inline-flex's baseline/cross-axis-stretch behavior differs
          from plain inline) this pass didn't budget for. Purely a markup-
          -conformance note, not a functional one: React builds this DOM
          directly (createElement/appendChild), never through the HTML
          PARSER, so none of the parser's own "silently repair invalid
          nesting by hoisting/splitting" behavior — the thing that WOULD
          bite a literal <span>{'<div>...</div>'}</span> string parsed as
          HTML — ever runs against JSX-built trees at all; the actual
          runtime DOM is exactly what's written below, rendering identically
          in every browser regardless. */}
      <span
        ref={triggerRef}
        data-reviewer-pill=""
        data-stale={stale ? "" : undefined}
        className={reviewerPillRecipe({ stale })}
        {...{ [TOOLTIP_TRIGGER_ATTR]: "" }}
        {...triggerProps}
        // NOT the tooltip contract the other useTooltip consumers use: this
        // popover holds BUTTONS, and `role=tooltip` + `aria-describedby`
        // flattens it to a description string — a screen reader would never
        // hear the actions. Disclosure semantics instead: the pill announces
        // expanded/collapsed and controls a labelled dialog. The pill's
        // accessible name stays its VISIBLE text (label-in-name; §2.3).
        aria-describedby={undefined}
        aria-haspopup="dialog"
        aria-expanded={open}
        aria-controls={open ? id : undefined}
        // A plain hover title, shown only while the popover itself is
        // CLOSED: the pill's own text ("3 reviewers", "octocat + 2") doesn't
        // say what it's a count OF. Gated on `!open` rather than left on
        // unconditionally so the browser's native tooltip doesn't compete
        // with the rich dialog popover once it's actually open.
        title={open ? undefined : "Reviewers"}
      >
        <ReviewPillPartsView parts={parts} />
        {open &&
          (() => {
            const popoverNode = (
              <Surface
                kind="popover"
                tone="card"
                as="div"
                id={id}
                ref={tooltipRef}
                role="dialog"
                aria-label="Reviewers"
                data-reviewer-popover=""
                data-above={position?.above ? "" : undefined}
                className={reviewerPopoverRecipe({ above: Boolean(position?.above) })}
                style={positionStyle(position)}
              >
                <div data-reviewer-heading="" className={reviewerHeadingClass}>
                  Reviewers
                </div>
                {(latest || github) && (
                  <div className={reviewerSummaryClass}>
                    {latest && <div>{latest}</div>}
                    {github && <div>{github}</div>}
                  </div>
                )}
                <div className={latest || github ? reviewerListWrapClass : undefined}>
                  <ul data-reviewer-list="" className={reviewerListClass}>
                    {review.reviewers.map((reviewer) => (
                      <ReviewerRow
                        key={reviewer.login}
                        reviewer={reviewer}
                        viewerLogin={viewerLogin}
                        locked={locked}
                      />
                    ))}
                    {!locked && (
                      <TooltipPortalContext.Provider value={registerPortal}>
                        <AddReviewerRow
                          reviewers={review.reviewers}
                          viewerLogin={viewerLogin}
                          authorLogin={authorLogin}
                        />
                      </TooltipPortalContext.Provider>
                    )}
                  </ul>
                </div>
              </Surface>
            );
            return portal ? createPortal(popoverNode, document.body) : popoverNode;
          })()}
      </span>
    </TooltipAncestorsContext.Provider>
  );
};

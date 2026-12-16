import { useEffect, useMemo, useRef, type ReactNode } from "react";
import type {
  ChecksRollupPayload,
  PrChecksPayload,
  PrIdentity,
  PrLifecyclePayload,
  PrRefPayload,
  PrStack,
  ReviewPayload,
  SessionPayload,
} from "@purr/api-types";
import { ArrowRight, ChevronDown } from "lucide-react";
import { css, cx } from "styled-system/css";

import { deriveCourt } from "../lib/court.ts";
import { mergedIntoLabel } from "../lib/tabIdentity.ts";
import { exactTime, relativeTime } from "../lib/time.ts";
import { isInsideSurface } from "../ui/surface.ts";
import { type BadgeTone, Chip, Popover, type PopoverRoot, Stack, Tooltip } from "@/ui";
import { AssigneeStrip } from "./AssigneeStrip.tsx";
import { ChecksIndicator } from "./ChecksIndicator.tsx";
import { ChurnIndicator } from "./ChurnIndicator.tsx";
import { CopyBranchButton } from "./CopyBranchButton.tsx";
import { CourtIndicator } from "./CourtIndicator.tsx";
import { UserHoverTrigger } from "./Hovercard.tsx";
import { PrStateMenu } from "./PrStateMenu.tsx";
import { ReviewStatusPill } from "./ReviewStatusPill.tsx";
import { StackMap } from "./StackMap.tsx";

const stateBadgeTone = (kind: string): BadgeTone => {
  switch (kind) {
    case "open":
      return "success";
    case "merged":
      return "done";
    case "closed":
      return "danger";
    default:
      return "neutral";
  }
};

const detailsTriggerClass = css({
  position: "relative",
  display: "inline-flex",
  alignItems: "center",
  justifyContent: "center",
  flex: "none",
  border: "none",
  background: "transparent",
  // Negative horizontal margins pull chevron flush inside Toolbar's capsule padding
  // oxlint-disable-next-line @pandacss/no-margin-properties
  marginInlineStart: "[calc(-1 * {spacing.4})]",
  // oxlint-disable-next-line @pandacss/no-margin-properties, @pandacss/prefer-token
  marginInlineEnd: "[-2px]",
  height: "iconXs",
  width: "iconXs",
  minWidth: "iconXs",
  padding: "0",
  borderRadius: "sm",
  color: "text.muted",
  cursor: "pointer",
  font: "[inherit]",
  "&:hover": {
    color: "text",
    background: "control.hover",
  },
  "@container tb-centre (max-width: 760px)": {
    // oxlint-disable-next-line @pandacss/no-margin-properties
    marginInlineStart: "[calc(-1 * {spacing.2})]",
    // oxlint-disable-next-line @pandacss/no-margin-properties
    marginInlineEnd: "0",
  },
});

const detailsTriggerIconClass = css({
  flex: "none",
});

const detailsPopoverClass = css({
  paddingBlock: "5.5",
  paddingInline: "6",
  width: "[440px]",
  maxWidth: "[calc(100vw - 32px)]",
  maxHeight: "[calc(100vh - {sizes.toolbarH} - 24px)]",
  overflowY: "auto",
  overflowX: "hidden",
  zIndex: "backdrop",
});

const detailsHeaderClass = css({
  paddingBlockEnd: "4.5",
  borderBottomWidth: "1px",
  borderBottomStyle: "solid",
  borderBottomColor: "hairline.soft",
});

const detailsTitleLinkClass = css({
  color: "text",
  textDecoration: "none",
  fontSize: "title",
  fontWeight: "semibold",
  lineHeight: "[1.4]",
  display: "block",
  wordBreak: "break-word",
  "&:hover": {
    textDecoration: "underline",
  },
});

const detailsNumberClass = css({
  color: "text.muted",
  fontWeight: "normal",
  paddingInlineEnd: "3",
});

const detailsGridClass = css({
  display: "flex",
  flexDirection: "column",
  gap: "4.5",
  padding: "0",
});

const detailsRowClass = css({
  display: "flex",
  alignItems: "baseline",
  justifyContent: "space-between",
  gap: "5",
  minHeight: "controlSm",
});

const detailsLabelClass = css({
  color: "text.muted",
  fontSize: "caption",
  fontWeight: "medium",
  flex: "[0 0 85px]",
});

const detailsValueClass = css({
  color: "text",
  fontSize: "caption",
  flex: "[1 1 auto]",
  minWidth: "[0]",
  display: "flex",
  alignItems: "center",
  flexWrap: "wrap",
  gap: "3",
});

const detailsStateValueClass = css({
  color: "text",
  fontSize: "caption",
  flex: "[1 1 auto]",
  minWidth: "[0]",
  display: "flex",
  flexDirection: "column",
  alignItems: "flex-start",
  gap: "2",
});

const detailsBranchesValueClass = css({
  color: "text",
  fontSize: "caption",
  flex: "[1 1 auto]",
  minWidth: "[0]",
  display: "inline-flex",
  alignItems: "center",
  gap: "2",
  flexWrap: "wrap",
});

const detailsStackValueClass = css({
  width: "full",
});

const detailsLifecycleTextClass = css({
  color: "text.muted",
  fontSize: "small",
  lineHeight: "[1.3]",
});

const detailsArrowClass = css({
  color: "text.muted",
  fontSize: "small",
  display: "inline-flex",
  alignItems: "center",
});

const detailsMutedClass = css({
  color: "text.muted",
  fontStyle: "italic",
  fontSize: "caption",
});

const detailsProgressClass = css({
  display: "inline-flex",
  alignItems: "center",
  gap: "4",
});

const detailsProgressBtnClass = css({
  background: "transparent",
  border: "none",
  padding: "0",
  font: "[inherit]",
  fontSize: "small",
  color: "text.muted",
  cursor: "pointer",
  display: "inline-flex",
  alignItems: "center",
  gap: "4",
  "&:hover": {
    color: "text",
  },
});

export const detailsProgressBarClass = css({
  width: "[120px]",
  height: "[6px]",
  borderRadius: "xs",
  background: "bg.sunken",
  borderWidth: "1px",
  borderStyle: "solid",
  borderColor: "border.muted",
  overflow: "hidden",
  flex: "none",
  display: "inline-block",
  verticalAlign: "middle",
  "& span": {
    display: "block",
    height: "full",
    background: "green",
    borderRadius: "xs",
    transition: "[width 120ms ease-out]",
  },
});

const detailsProgressLabelClass = css({
  color: "text.muted",
  fontVariantNumeric: "tabular-nums",
  fontWeight: "medium",
});

const detailsProgressPercentClass = css({
  color: "text.muted",
  fontSize: "small",
});

export interface PrDetailsPopoverProps {
  open: boolean;
  onOpenChange: (open: boolean, eventDetails?: PopoverRoot.ChangeEventDetails) => void;
  pr: NonNullable<SessionPayload["pr"]>;
  repoLabel: string;
  repoUrl: string | null;
  session?: SessionPayload;
  review?: ReviewPayload;
  checks?: PrChecksPayload;
  /** The tab's own login: the review pill's "(you)" and its re-request. */
  viewerLogin: string | null;
  /** The logins that count as you (`youOf`): the court. */
  you: readonly string[];
  /** Reviewers are shown but not requested, re-requested or removed. */
  reviewersLocked: boolean;
  /** Assignees are shown but not assigned or unassigned. */
  assigneesLocked: boolean;
  reviewRequiredApplies: boolean;
  stateChip: { kind: string; label: string } | null;
  stateChipTooltip?: ReactNode | null;
  progressLabel: string;
  progressTooltip: string;
  progressPercent: number;
  cycleProgressMode: () => void;
  /** The active tab's own ref/stack (design §3) — undefined/null both mean
   * "render the plain branch chips", the same as no `stack`. */
  activeRef?: PrRefPayload;
  stack?: PrStack | null;
  /** `asOf` of the identity `stack` came from — see `layerIdentity`. */
  stackAsOf?: string;
  openKeys?: ReadonlySet<string>;
  onOpenLayer?: (ref: PrRefPayload, identity: PrIdentity, activate: boolean) => void;
}

export const renderLifecycleDetails = (
  lifecycle: PrLifecyclePayload,
  kind: string,
  repoUrl: string | null,
  mergedInto: string | null,
): ReactNode => {
  if (kind === "merged" && lifecycle.merged) {
    const { by, at, commitOid } = lifecycle.merged;
    const into = mergedInto ?? lifecycle.merged.into;
    return (
      <span className={detailsLifecycleTextClass}>
        Merged by {by ?? "someone"} into <code>{into}</code> · {relativeTime(at)} ({exactTime(at)})
        {commitOid &&
          (repoUrl ? (
            <>
              {" · "}
              <a href={`${repoUrl}/commit/${commitOid}`} target="_blank" rel="noreferrer">
                <code>{commitOid.slice(0, 7)}</code>
              </a>
            </>
          ) : (
            <>
              {" · "}
              <code>{commitOid.slice(0, 7)}</code>
            </>
          ))}
      </span>
    );
  }
  if (kind === "closed" && lifecycle.closedAt) {
    return (
      <span className={detailsLifecycleTextClass}>Closed · {relativeTime(lifecycle.closedAt)}</span>
    );
  }
  return null;
};

export const PrDetailsPopover = ({
  open,
  onOpenChange,
  pr,
  repoLabel,
  repoUrl,
  session,
  review,
  checks,
  viewerLogin,
  you,
  reviewersLocked,
  assigneesLocked,
  reviewRequiredApplies,
  stateChip,
  progressLabel,
  progressTooltip,
  progressPercent,
  cycleProgressMode,
  activeRef,
  stack,
  stackAsOf,
  openKeys,
  onOpenLayer,
}: PrDetailsPopoverProps): ReactNode => {
  const lifecycle = checks?.lifecycle ?? pr.lifecycle;
  const effectiveKind = stateChip?.kind ?? pr.state.toLowerCase();
  const lifecycleDetails = renderLifecycleDetails(
    lifecycle,
    effectiveKind,
    repoUrl,
    mergedIntoLabel(lifecycle, stack),
  );

  const checksRollup: ChecksRollupPayload = checks?.checks ?? pr.checks;
  const hasChecks = checksRollup.checks.length > 0;

  const courtVerdict = useMemo(() => {
    if (!review) return null;
    return deriveCourt({
      review: checks?.review ?? pr.review,
      prState: checks?.prState ?? pr.state,
      isDraft: checks?.isDraft ?? pr.isDraft,
      lifecycle: checks?.lifecycle ?? pr.lifecycle,
      threads: review.threads,
      author: pr.author ?? "",
      you,
    });
  }, [checks, pr, review, you]);

  const triggerRef = useRef<HTMLButtonElement | null>(null);
  const popupRef = useRef<HTMLDivElement | null>(null);

  const restoreTriggerFocus = (): void => {
    const active = document.activeElement;
    if (
      !active ||
      active === document.body ||
      popupRef.current?.contains(active) ||
      isInsideSurface(active) ||
      (triggerRef.current?.closest("[data-toolbar]") && !active.closest("[data-toolbar]"))
    ) {
      triggerRef.current?.focus();
    }
  };

  const prevOpenRef = useRef(open);
  useEffect(() => {
    if (prevOpenRef.current && !open) {
      restoreTriggerFocus();
    }
    prevOpenRef.current = open;
  }, [open]);

  return (
    <Popover.Root open={open} onOpenChange={onOpenChange} guardNested modal={false}>
      <Tooltip content="PR details">
        <Popover.Trigger
          ref={triggerRef}
          type="button"
          data-details-trigger=""
          className={detailsTriggerClass}
          aria-label="PR details"
        >
          <ChevronDown size={14} aria-hidden="true" className={detailsTriggerIconClass} />
        </Popover.Trigger>
      </Tooltip>
      {open && (
        <Popover.Portal>
          <Popover.Positioner anchor={triggerRef} side="bottom" align="start" sideOffset={6}>
            <Popover.Popup
              ref={popupRef}
              tone="card"
              role="dialog"
              aria-label="PR details"
              data-details-popover=""
              className={detailsPopoverClass}
            >
              <Stack gap="5">
                <div className={detailsHeaderClass}>
                  <a
                    className={detailsTitleLinkClass}
                    href={pr.url ?? undefined}
                    target="_blank"
                    rel="noreferrer"
                    aria-label={`${repoLabel ? `${repoLabel} ` : ""}#${pr.number}: ${pr.title}`}
                  >
                    {repoLabel ? <span>{repoLabel} </span> : null}
                    <span className={detailsNumberClass}>#{pr.number}</span>
                    <span>{pr.title}</span>
                  </a>
                </div>
                <dl data-details-grid="" className={detailsGridClass}>
                  <div className={detailsRowClass}>
                    <dt className={detailsLabelClass}>State</dt>
                    <dd className={detailsStateValueClass}>
                      {stateChip && (
                        <PrStateMenu
                          label={stateChip.label}
                          tone={stateBadgeTone(stateChip.kind)}
                          stateActions={checks?.stateActions}
                        />
                      )}
                      {lifecycleDetails}
                    </dd>
                  </div>
                  <div className={detailsRowClass}>
                    <dt className={detailsLabelClass}>Author</dt>
                    <dd className={detailsValueClass}>
                      {pr.author ? (
                        <UserHoverTrigger
                          login={pr.author}
                          kind={pr.authorIsBot ? "bot" : undefined}
                          url={pr.authorUrl}
                        >
                          {pr.author}
                        </UserHoverTrigger>
                      ) : (
                        <span>unknown</span>
                      )}
                    </dd>
                  </div>
                  <div className={detailsRowClass}>
                    {activeRef && stack && stackAsOf !== undefined && openKeys && onOpenLayer ? (
                      <dd className={cx(detailsBranchesValueClass, detailsStackValueClass)}>
                        <StackMap
                          ref={activeRef}
                          stack={stack}
                          asOf={stackAsOf}
                          openKeys={openKeys}
                          onOpen={onOpenLayer}
                        />
                      </dd>
                    ) : (
                      <>
                        <dt className={detailsLabelClass}>Branches</dt>
                        <dd className={detailsBranchesValueClass}>
                          <Chip>{pr.headRefName}</Chip>
                          <CopyBranchButton branch={pr.headRefName} />{" "}
                          <span className={detailsArrowClass} aria-hidden="true">
                            <ArrowRight size={12} />
                          </span>{" "}
                          <Chip>{pr.baseRefName}</Chip>
                        </dd>
                      </>
                    )}
                  </div>
                  {session?.churn && (
                    <div className={detailsRowClass}>
                      <dt className={detailsLabelClass}>Churn</dt>
                      <dd className={detailsValueClass}>
                        <ChurnIndicator churn={session.churn} />
                      </dd>
                    </div>
                  )}
                  <div className={detailsRowClass}>
                    <dt className={detailsLabelClass}>Checks</dt>
                    <dd className={detailsValueClass}>
                      {hasChecks ? (
                        <ChecksIndicator rollup={checksRollup} portal />
                      ) : (
                        <span className={detailsMutedClass}>No checks</span>
                      )}
                    </dd>
                  </div>
                  <div className={detailsRowClass}>
                    <dt className={detailsLabelClass}>Reviewers</dt>
                    <dd className={detailsValueClass}>
                      <ReviewStatusPill
                        review={checks?.review ?? pr.review}
                        viewerLogin={viewerLogin}
                        authorLogin={pr.author ?? null}
                        locked={reviewersLocked}
                        reviewRequiredApplies={reviewRequiredApplies}
                        portal
                      />
                    </dd>
                  </div>
                  {courtVerdict && (
                    <div className={detailsRowClass}>
                      <dt className={detailsLabelClass}>Court</dt>
                      <dd className={detailsValueClass}>
                        <CourtIndicator verdict={courtVerdict} />
                      </dd>
                    </div>
                  )}
                  <div className={detailsRowClass}>
                    <dt className={detailsLabelClass}>Assignees</dt>
                    <dd className={detailsValueClass}>
                      <AssigneeStrip
                        assignees={checks?.assignees ?? pr.assignees}
                        locked={assigneesLocked}
                        portal
                      />
                    </dd>
                  </div>
                  <div className={detailsRowClass}>
                    <dt className={detailsLabelClass}>Reviewed</dt>
                    <dd className={detailsValueClass}>
                      <div className={detailsProgressClass}>
                        <Tooltip content={`${progressTooltip} (click to cycle mode)`}>
                          <button
                            type="button"
                            data-details-progress-btn=""
                            className={detailsProgressBtnClass}
                            aria-label={progressTooltip}
                            onClick={cycleProgressMode}
                          >
                            <span data-details-progress-bar="" className={detailsProgressBarClass}>
                              <span style={{ width: `${progressPercent}%` }} />
                            </span>
                            <span
                              data-details-progress-label=""
                              className={detailsProgressLabelClass}
                            >
                              {progressLabel}
                            </span>
                          </button>
                        </Tooltip>
                        <span className={detailsProgressPercentClass}>
                          ({Math.floor(progressPercent)}%)
                        </span>
                      </div>
                    </dd>
                  </div>
                </dl>
              </Stack>
            </Popover.Popup>
          </Popover.Positioner>
        </Popover.Portal>
      )}
    </Popover.Root>
  );
};

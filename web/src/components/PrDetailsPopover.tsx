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

import { deriveCourt } from "../lib/court.ts";
import { mergedIntoLabel } from "../lib/tabIdentity.ts";
import { exactTime, relativeTime } from "../lib/time.ts";
import { cx } from "../lib/cx.ts";
import { isInsideSurface } from "../ui/surface.ts";
import { Popover, type PopoverRoot } from "../ui/Popover/Popover.tsx";
import { AssigneeStrip } from "./AssigneeStrip.tsx";
import { ChecksIndicator } from "./ChecksIndicator.tsx";
import { ChurnIndicator } from "./ChurnIndicator.tsx";
import { CopyBranchButton } from "./CopyBranchButton.tsx";
import { CourtIndicator } from "./CourtIndicator.tsx";
import { UserHoverTrigger } from "./Hovercard.tsx";
import { ReviewStatusPill } from "./ReviewStatusPill.tsx";
import { StackMap } from "./StackMap.tsx";
import { Tooltip } from "./Tooltip.tsx";
import styles from "./PrDetailsPopover.module.css";

export interface PrDetailsPopoverProps {
  open: boolean;
  onOpenChange: (open: boolean, eventDetails?: PopoverRoot.ChangeEventDetails) => void;
  pr: NonNullable<SessionPayload["pr"]>;
  repoLabel: string;
  repoUrl: string | null;
  session?: SessionPayload;
  review?: ReviewPayload;
  checks?: PrChecksPayload;
  viewerLogin: string | null;
  reviewManagementLocked: boolean;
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
      <span className={styles["pr-details-lifecycle-text"]}>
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
      <span className={styles["pr-details-lifecycle-text"]}>
        Closed · {relativeTime(lifecycle.closedAt)}
      </span>
    );
  }
  return null;
};

export const NESTED_POPUP_SELECTOR =
  ".reviewer-popover, .assignee-popover, .person-picker, .person-picker-list, .hovercard, .checks-popover, .churn-tooltip, .tooltip";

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
  reviewManagementLocked,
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
      viewerLogin,
    });
  }, [checks, pr, review, viewerLogin]);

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
          className={cx("btn btn-icon-btn tb-btn", styles["tb-details-btn"])}
          aria-label="PR details"
        >
          <ChevronDown size={14} aria-hidden="true" className="btn-icon" />
        </Popover.Trigger>
      </Tooltip>
      {open && (
        <Popover.Portal>
          <Popover.Positioner anchor={triggerRef} side="bottom" align="start" sideOffset={6}>
            <Popover.Popup
              ref={popupRef}
              role="dialog"
              aria-label="PR details"
              className={styles["pr-details-popover"]}
            >
              <div className={styles["pr-details-header"]}>
                <a
                  className={styles["pr-details-title-link"]}
                  href={pr.url}
                  target="_blank"
                  rel="noreferrer"
                  aria-label={`${repoLabel ? `${repoLabel} ` : ""}#${pr.number}: ${pr.title}`}
                >
                  {repoLabel ? <span className="pr-repo-muted">{repoLabel} </span> : null}
                  <span className="pr-number">#{pr.number}</span>
                  <span className="pr-title-text">{pr.title}</span>
                </a>
              </div>
              <dl className={styles["pr-details-grid"]}>
                <div className={styles["pr-details-row"]}>
                  <dt className={styles["pr-details-label"]}>State</dt>
                  <dd className={cx(styles["pr-details-value"], styles["pr-details-state"])}>
                    {stateChip && (
                      <span className={`chip pr-state-chip pr-state-${stateChip.kind}`}>
                        {stateChip.label}
                      </span>
                    )}
                    {lifecycleDetails}
                  </dd>
                </div>
                <div className={styles["pr-details-row"]}>
                  <dt className={styles["pr-details-label"]}>Author</dt>
                  <dd className={styles["pr-details-value"]}>
                    {pr.author ? (
                      <UserHoverTrigger
                        login={pr.author}
                        kind={pr.authorIsBot ? "bot" : undefined}
                        url={pr.authorUrl}
                        className="pr-author"
                      >
                        {pr.author}
                      </UserHoverTrigger>
                    ) : (
                      <span>unknown</span>
                    )}
                  </dd>
                </div>
                <div className={styles["pr-details-row"]}>
                  {activeRef && stack && stackAsOf !== undefined && openKeys && onOpenLayer ? (
                    <dd
                      className={cx(styles["pr-details-value"], styles["pr-details-branches"])}
                      style={{ width: "100%" }}
                    >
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
                      <dt className={styles["pr-details-label"]}>Branches</dt>
                      <dd className={cx(styles["pr-details-value"], styles["pr-details-branches"])}>
                        <span className="chip branch-chip">{pr.headRefName}</span>
                        <CopyBranchButton branch={pr.headRefName} />{" "}
                        <span className={styles["pr-details-arrow"]} aria-hidden="true">
                          <ArrowRight size={12} className="inline-icon" />
                        </span>{" "}
                        <span className="chip branch-chip">{pr.baseRefName}</span>
                      </dd>
                    </>
                  )}
                </div>
                {session?.churn && (
                  <div className={styles["pr-details-row"]}>
                    <dt className={styles["pr-details-label"]}>Churn</dt>
                    <dd className={styles["pr-details-value"]}>
                      <ChurnIndicator churn={session.churn} />
                    </dd>
                  </div>
                )}
                <div className={styles["pr-details-row"]}>
                  <dt className={styles["pr-details-label"]}>Checks</dt>
                  <dd className={styles["pr-details-value"]}>
                    {hasChecks ? (
                      <ChecksIndicator rollup={checksRollup} portal />
                    ) : (
                      <span className={styles["pr-details-muted"]}>No checks</span>
                    )}
                  </dd>
                </div>
                <div className={styles["pr-details-row"]}>
                  <dt className={styles["pr-details-label"]}>Reviewers</dt>
                  <dd className={styles["pr-details-value"]}>
                    <ReviewStatusPill
                      review={checks?.review ?? pr.review}
                      viewerLogin={viewerLogin}
                      authorLogin={pr.author ?? null}
                      locked={reviewManagementLocked}
                      reviewRequiredApplies={reviewRequiredApplies}
                      portal
                    />
                  </dd>
                </div>
                {courtVerdict && (
                  <div className={styles["pr-details-row"]}>
                    <dt className={styles["pr-details-label"]}>Court</dt>
                    <dd className={styles["pr-details-value"]}>
                      <CourtIndicator verdict={courtVerdict} />
                    </dd>
                  </div>
                )}
                <div className={styles["pr-details-row"]}>
                  <dt className={styles["pr-details-label"]}>Assignees</dt>
                  <dd className={styles["pr-details-value"]}>
                    <AssigneeStrip
                      assignees={checks?.assignees ?? pr.assignees}
                      locked={reviewManagementLocked}
                      portal
                    />
                  </dd>
                </div>
                <div className={styles["pr-details-row"]}>
                  <dt className={styles["pr-details-label"]}>Reviewed</dt>
                  <dd className={styles["pr-details-value"]}>
                    <div className={styles["pr-details-progress"]}>
                      <Tooltip content={`${progressTooltip} (click to cycle mode)`}>
                        <button
                          type="button"
                          className={styles["pr-details-progress-btn"]}
                          aria-label={progressTooltip}
                          onClick={cycleProgressMode}
                        >
                          <span className={styles["pr-details-progress-bar"]}>
                            <span style={{ width: `${progressPercent}%` }} />
                          </span>
                          <span className={styles["pr-details-progress-label"]}>
                            {progressLabel}
                          </span>
                        </button>
                      </Tooltip>
                      <span className={styles["pr-details-progress-percent"]}>
                        ({Math.floor(progressPercent)}%)
                      </span>
                    </div>
                  </dd>
                </div>
              </dl>
            </Popover.Popup>
          </Popover.Positioner>
        </Popover.Portal>
      )}
    </Popover.Root>
  );
};

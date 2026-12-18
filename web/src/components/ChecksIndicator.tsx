import { createPortal } from "react-dom";
import { ChevronDown, ChevronUp } from "lucide-react";
import { useMemo, useRef, useState, type ReactNode } from "react";
import { css, cva, cx } from "styled-system/css";
import type {
  CheckAnnotationLevel,
  CheckAnnotationsPayload,
  CheckStatusPayload,
  ChecksRollupPayload,
  SessionPayload,
} from "@purr/api-types";

import { jumpToAnnotation } from "../actions.ts";
import { checkDuration, checksCounts, isFailingCheck, isRunningCheck } from "../lib/checks.ts";
import { useTooltip } from "../lib/useTooltip.ts";
import {
  TOOLTIP_TRIGGER_ATTR,
  TooltipAncestorsContext,
  useTooltipNesting,
} from "../lib/tooltipNesting.ts";
import { markdownBlock } from "../markdown.ts";
import { useFootnoteBlock } from "../lib/useFootnoteBlock.ts";
import { useFenceHighlight } from "../lib/useFenceHighlight.ts";
import { useMentionUrlResolver } from "../queries.ts";
import { useMintedRender } from "../queries/assetUrls.ts";
import { useMarkdownImages } from "./MarkdownImages.tsx";
import { useChecksIncarnation } from "../queries/checks.ts";
import { Surface } from "@/ui";
import { positionStyle } from "../ui/surface.ts";
import { LoadingLine } from "./Spinner.tsx";
import { STATUS_MARK_ICON } from "./statusIcons.tsx";
import { useWebUrl } from "../queries/auth.ts";

const checksChipRecipe = cva({
  base: {
    fontFamily: "[inherit]",
    fontSize: "small",
    display: "inline-flex",
    alignItems: "center",
    gap: "2",
    height: "[18px]",
    background: "control.bg",
    border: "none",
    borderRadius: "full",
    paddingBlock: "0",
    paddingInline: "3.5",
    color: "text.muted",
    whiteSpace: "nowrap",
    boxSizing: "border-box",
    position: "relative",
    fontWeight: "semibold",
    cursor: "default",
  },
  variants: {
    overall: {
      success: { color: "green" },
      failure: { color: "red" },
      running: { color: "yellow" },
      none: {},
    },
  },
  defaultVariants: {
    overall: "none",
  },
});

const checksPopoverRecipe = cva({
  base: {
    zIndex: "tooltip",
    paddingTop: "3",
    paddingInline: "4.5",
    paddingBottom: "4",
    minWidth: "[240px]",
    maxWidth: "[380px]",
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

const checksListClass = css({
  listStyle: "none",
  padding: "0",
  display: "flex",
  flexDirection: "column",
  gap: "2",
  maxHeight: "[260px]",
  overflowY: "auto",
});

const checksItemContainerClass = css({
  display: "flex",
  flexDirection: "column",
  alignItems: "stretch",
  gap: "1",
});

const checksRowMainClass = css({
  display: "flex",
  alignItems: "center",
  gap: "3",
  width: "full",
});

const checksDotRecipe = cva({
  base: {
    flex: "none",
    width: "[8px]",
    height: "[8px]",
    borderRadius: "full",
  },
  variants: {
    status: {
      success: { background: "green" },
      failing: { background: "red" },
      running: { background: "yellow" },
    },
  },
  defaultVariants: {
    status: "success",
  },
});

const checksNameGroupClass = css({
  flex: "[1]",
  display: "flex",
  alignItems: "center",
  gap: "1",
  minWidth: "[0]",
});

const checksNameClass = css({
  overflow: "hidden",
  textOverflow: "ellipsis",
  whiteSpace: "nowrap",
  color: "text",
  "&:hover": {
    textDecoration: "underline",
  },
});

const checksTitleClass = css({
  color: "text.muted",
  fontSize: "small",
  whiteSpace: "nowrap",
  overflow: "hidden",
  textOverflow: "ellipsis",
  flexShrink: "1",
});

const checksDurationClass = css({
  flex: "none",
  color: "text.muted",
  fontSize: "small",
});

const annotationCountsClass = css({
  display: "inline-flex",
  alignItems: "center",
  gap: "1",
  fontSize: "caption",
});

const countBadgeRecipe = cva({
  base: {
    fontWeight: "semibold",
  },
  variants: {
    level: {
      error: { color: "red" },
      warning: { color: "yellow" },
      notice: { color: "accent" },
    },
  },
});

const annotationToggleBtnClass = css({
  background: "transparent",
  border: "none",
  padding: "0",
  cursor: "pointer",
  color: "text.muted",
  fontSize: "caption",
  display: "inline-flex",
  alignItems: "center",
  "&:hover": {
    color: "text",
  },
});

const checkAnnotationsListClass = css({
  listStyle: "none",
  paddingBlockStart: "1",
  paddingInlineStart: "5.5",
  paddingInlineEnd: "0",
  paddingBlockEnd: "0",
  display: "flex",
  flexDirection: "column",
  gap: "1",
});

const annotationItemClass = css({
  display: "flex",
  flexDirection: "column",
  alignItems: "stretch",
  gap: "1",
  fontSize: "caption",
  paddingBlock: "1",
  paddingInline: "2",
  background: "bg.raised",
  borderRadius: "control",
  borderWidth: "1px",
  borderStyle: "solid",
  borderColor: "border",
});

const annotationJumpBtnClass = css({
  background: "transparent",
  border: "none",
  padding: "0",
  display: "flex",
  alignItems: "center",
  flexWrap: "wrap",
  gap: "1",
  cursor: "pointer",
  textAlign: "left",
  color: "text",
  fontSize: "caption",
  "&:hover [data-annotation-target]": {
    textDecoration: "underline",
  },
});

const annotationRunnerHeaderClass = css({
  display: "flex",
  alignItems: "center",
  flexWrap: "wrap",
  gap: "1",
});

const annotationBadgeRecipe = cva({
  base: {
    fontWeight: "semibold",
    fontSize: "caption",
    textTransform: "uppercase",
    letterSpacing: "[0.03em]",
  },
  variants: {
    level: {
      FAILURE: { color: "red" },
      WARNING: { color: "yellow" },
      NOTICE: { color: "accent" },
    },
  },
});

const annotationTargetRecipe = cva({
  base: {
    fontFamily: "mono",
    fontSize: "caption",
  },
  variants: {
    plain: {
      false: { color: "accent" },
      true: { color: "text.muted" },
    },
  },
  defaultVariants: {
    plain: false,
  },
});

const annotationTitleClass = css({
  fontWeight: "semibold",
  color: "text",
});

const annotationMsgClass = css({
  whiteSpace: "pre-wrap",
  fontFamily: "mono",
  fontSize: "caption",
  color: "text.muted",
  wordBreak: "break-word",
});

const annotationMessagesHeadingClass = css({
  paddingBlockStart: "1",
  fontSize: "caption",
  fontWeight: "semibold",
  color: "text.muted",
});

const annotationTruncatedClass = css({
  fontSize: "caption",
  color: "text.muted",
  fontStyle: "italic",
  paddingBlockStart: "1",
});

const checksLoadingMoreClass = css({
  display: "inline-flex",
  justifyContent: "flex-start",
  paddingBlockStart: "1",
  fontSize: "caption",
});

const checksDetailsClass = css({
  paddingBlockStart: "1",
  paddingInlineStart: "5.5",
  fontSize: "caption",
});

const checksDetailsSummaryClass = css({
  cursor: "pointer",
  color: "text.muted",
  userSelect: "none",
  "&:hover": {
    color: "text",
  },
});

const checksDetailsBodyWrapClass = css({
  paddingBlockStart: "1",
});

const checksDetailsBodyClass = css({
  padding: "2",
  background: "bg.raised",
  borderRadius: "control",
  borderWidth: "1px",
  borderStyle: "solid",
  borderColor: "border",
  fontSize: "caption",
  color: "text",
  overflowX: "auto",
});

const EXPAND_ICON = <ChevronDown size={12} aria-hidden="true" />;
const COLLAPSE_ICON = <ChevronUp size={12} aria-hidden="true" />;

const LEVEL_LABEL: Record<CheckAnnotationLevel, string> = {
  FAILURE: "Error",
  WARNING: "Warning",
  NOTICE: "Notice",
};

/**
 * The header's compact CI-checks chip (checks-status layer): a glyph
 * summarizing the PR's `statusCheckRollup` (✓ all green, ✗ N failing, ● N
 * still running), with a hover/focus popover listing every check by name,
 * conclusion, and duration, each linking to its GitHub URL.
 *
 * This is its OWN non-portaled popover — not the shared `<Tooltip>`
 * primitive (`components/Tooltip.tsx`) — because the popover's checks are
 * clickable links (`target=_blank`). `<Tooltip>` portals its content to
 * `document.body`, which closes the instant the pointer leaves the
 * TRIGGER (see `lib/useTooltip.ts`'s doc on why a portaled popup can't stay
 * open once the pointer moves off its trigger) — well before it could ever
 * reach a link rendered that way. Rendering the popover as a DOM CHILD of
 * the trigger instead, padding-bridged with no dead zone, is the same
 * approach the churn widgets use for their own scrollable, hover-persistent
 * breakdown (`ChurnWidget.tsx`) — reused here via the same `useTooltip`
 * positioning hook, just with its own markup/classes.
 */

interface ChecksIndicatorProps {
  rollup: ChecksRollupPayload;
  portal?: boolean;
  /**
   * The head's check annotations and the session they belong to — passed ONLY
   * by the header's chip, whose `rollup` is the head's. A chip for anything
   * else (a commit's own rollup in the rail, another PR in its details
   * popover) must not list them: they would sit under same-named checks that
   * are not theirs.
   */
  session?: SessionPayload;
  annotationsData?: CheckAnnotationsPayload;
  /**
   * The commit `rollup` was observed on, when known. After a push the header's
   * rollup is the NEW head's while the annotations are the open session's head:
   * paired by check key alone, one commit's badges would sit on the other's rows.
   */
  rollupCommit?: string;
}

/**
 * A check run's `output.summary` / `output.text`, as collapsed markdown. Same
 * renderer as comment bodies (`markdown()` sanitises last), with the image URL
 * resolver to prevent relative /api side-effecting GETs and the PR's confirmed mention resolver.
 */
const CheckRunDetails = ({
  summary,
  text,
}: {
  summary: string | null;
  text: string | null;
}): ReactNode => {
  const content = [summary, text]
    .filter((part): part is string => part !== null && part.trim() !== "")
    .join("\n\n");
  const resolveMentionUrl = useMentionUrlResolver();
  const webUrl = useWebUrl();
  const incarnation = useChecksIncarnation();
  const { footnoteDocId, followFootnote } = useFootnoteBlock();
  const minted = useMintedRender(
    (resolveImageUrl) =>
      markdownBlock(content, footnoteDocId, resolveMentionUrl, resolveImageUrl, undefined, webUrl),
    [content, footnoteDocId, resolveMentionUrl, webUrl],
    incarnation,
    // A check run's details, read back from GitHub.
    "published",
  );
  const { rendered } = minted;
  const html = useMemo(() => ({ __html: rendered.html }), [rendered.html]);
  const bodyRef = useRef<HTMLDivElement | null>(null);
  const fenceHighlighters = useFenceHighlight(bodyRef, rendered.fences, html);
  const imageNotices = useMarkdownImages(bodyRef, html, minted);
  if (!content) return null;
  return (
    <details className={checksDetailsClass}>
      <summary className={checksDetailsSummaryClass}>Details</summary>
      <div className={checksDetailsBodyWrapClass}>
        <div
          ref={bodyRef}
          className={cx(checksDetailsBodyClass, "comment-body")}
          dangerouslySetInnerHTML={html}
          onClick={(event) => {
            followFootnote(event, bodyRef.current);
          }}
        />
      </div>
      {fenceHighlighters}
      {imageNotices}
    </details>
  );
};

export const ChecksIndicator = ({
  rollup,
  portal = false,
  session,
  annotationsData: givenAnnotations,
  rollupCommit,
}: ChecksIndicatorProps): ReactNode => {
  // Only annotations for the commit these rows describe: the server says which
  // commit each side is for, so this is an identity comparison, not a decision.
  const annotationsData =
    givenAnnotations && (rollupCommit === undefined || rollupCommit === givenAnnotations.view)
      ? givenAnnotations
      : undefined;
  // Instant open (no hover-intent delay), same as the churn widgets this
  // popover style is borrowed from — the chip is deliberately terse, so its
  // hover IS the point of the interaction rather than an aside.
  const { open, id, position, triggerRef, tooltipRef, triggerProps, close } = useTooltip({
    hoverDelayMs: 0,
  });
  const descendantAncestors = useTooltipNesting(open, close);
  const [expandedChecks, setExpandedChecks] = useState<ReadonlySet<string>>(new Set());

  const annotations = useMemo(
    () => annotationsData?.items.map((i) => i.annotation) ?? [],
    [annotationsData?.items],
  );
  const runs = annotationsData?.runs ?? [];
  const truncatedList = annotationsData?.truncated ?? [];

  if (rollup.checks.length === 0) return null;

  const { failing, running, total } = checksCounts(rollup);
  const label =
    rollup.overall === "failure" ? (
      <>
        {STATUS_MARK_ICON.checks_failure}
        {failing}
      </>
    ) : rollup.overall === "running" ? (
      <>
        {STATUS_MARK_ICON.checks_running}
        {running}
      </>
    ) : (
      <>
        {STATUS_MARK_ICON.checks_success}
        {total}
      </>
    );

  const toggleCheck = (checkKey: string): void => {
    setExpandedChecks((prev) => {
      const next = new Set(prev);
      if (next.has(checkKey)) next.delete(checkKey);
      else next.add(checkKey);
      return next;
    });
  };

  // Two workflows can each run a job with the same name: those rows say which
  // workflow they belong to (GitHub's own "workflow / job"); unique names stay short.
  const nameCounts = new Map<string, number>();
  for (const check of rollup.checks)
    nameCounts.set(check.name, (nameCounts.get(check.name) ?? 0) + 1);
  const checkLabel = (check: CheckStatusPayload): string =>
    check.workflowName && (nameCounts.get(check.name) ?? 0) > 1
      ? `${check.workflowName} / ${check.name}`
      : check.name;

  const isHeadFile = (filePath: string): boolean =>
    session?.headFiles.some((f) => f.path === filePath) ?? false;

  return (
    <TooltipAncestorsContext.Provider value={descendantAncestors}>
      <span
        ref={triggerRef}
        data-checks-chip=""
        data-status={rollup.overall}
        className={checksChipRecipe({ overall: rollup.overall })}
        {...{ [TOOLTIP_TRIGGER_ATTR]: "" }}
        {...triggerProps}
        aria-label={`Checks: ${rollup.overall}, ${total} total`}
      >
        {label}
        {open &&
          (() => {
            const popoverNode = (
              <Surface
                kind="popover"
                tone="card"
                as="span"
                id={id}
                ref={tooltipRef}
                role="tooltip"
                data-checks-popover=""
                data-above={position?.above ? "" : undefined}
                className={checksPopoverRecipe({ above: Boolean(position?.above) })}
                style={positionStyle(position)}
              >
                <ul className={checksListClass}>
                  {rollup.checks.map((check, index) => {
                    const checkKey = check.checkKey;
                    const checkAnnotations = annotations.filter((a) => a.checkKey === checkKey);
                    const failureCount = checkAnnotations.filter(
                      (a) => a.level === "FAILURE",
                    ).length;
                    const warningCount = checkAnnotations.filter(
                      (a) => a.level === "WARNING",
                    ).length;
                    const noticeCount = checkAnnotations.filter((a) => a.level === "NOTICE").length;
                    const hasAnnotations = checkAnnotations.length > 0;
                    const isExpanded = expandedChecks.has(checkKey);
                    const checkName = checkLabel(check);
                    const run = runs.find((r) => r.checkKey === checkKey);

                    const fileAnnotations = checkAnnotations
                      .filter((a) => isHeadFile(a.path))
                      .toSorted(
                        (a, b) => a.path.localeCompare(b.path) || a.startLine - b.startLine,
                      );
                    const runnerAnnotations = checkAnnotations.filter((a) => !isHeadFile(a.path));
                    const trunc = truncatedList.find((t) => t.checkKey === checkKey);
                    const dotStatus = isRunningCheck(check)
                      ? "running"
                      : isFailingCheck(check)
                        ? "failing"
                        : "success";

                    return (
                      <li key={`${check.checkKey}-${index}`} className={checksItemContainerClass}>
                        <div className={checksRowMainClass}>
                          <span
                            className={checksDotRecipe({ status: dotStatus })}
                            aria-hidden="true"
                          />
                          <div className={checksNameGroupClass}>
                            {check.url ? (
                              <a
                                data-check-name=""
                                className={checksNameClass}
                                href={check.url}
                                target="_blank"
                                rel="noreferrer"
                              >
                                {checkName}
                              </a>
                            ) : (
                              <span data-check-name="" className={checksNameClass}>
                                {checkName}
                              </span>
                            )}
                            {run?.title && <span className={checksTitleClass}>{run.title}</span>}
                          </div>
                          <span className={checksDurationClass}>{checkDuration(check)}</span>
                          {hasAnnotations && (
                            <span className={annotationCountsClass}>
                              {failureCount > 0 && (
                                <span
                                  className={countBadgeRecipe({ level: "error" })}
                                  title={`${failureCount} error${failureCount === 1 ? "" : "s"}`}
                                >
                                  {failureCount} {failureCount === 1 ? "error" : "errors"}
                                </span>
                              )}
                              {warningCount > 0 && (
                                <span
                                  className={countBadgeRecipe({ level: "warning" })}
                                  title={`${warningCount} warning${warningCount === 1 ? "" : "s"}`}
                                >
                                  {warningCount} {warningCount === 1 ? "warning" : "warnings"}
                                </span>
                              )}
                              {noticeCount > 0 && (
                                <span
                                  className={countBadgeRecipe({ level: "notice" })}
                                  title={`${noticeCount} notice${noticeCount === 1 ? "" : "s"}`}
                                >
                                  {noticeCount} {noticeCount === 1 ? "notice" : "notices"}
                                </span>
                              )}
                              <button
                                type="button"
                                className={annotationToggleBtnClass}
                                aria-label={
                                  isExpanded
                                    ? `Collapse annotations for ${checkName}`
                                    : `Expand annotations for ${checkName}`
                                }
                                aria-expanded={isExpanded}
                                onClick={(e) => {
                                  e.stopPropagation();
                                  toggleCheck(checkKey);
                                }}
                              >
                                {isExpanded ? COLLAPSE_ICON : EXPAND_ICON}
                              </button>
                            </span>
                          )}
                        </div>

                        {(run?.summary || run?.text) && (
                          <CheckRunDetails
                            summary={run?.summary ?? null}
                            text={run?.text ?? null}
                          />
                        )}

                        {isExpanded && hasAnnotations && (
                          <ul className={checkAnnotationsListClass}>
                            {fileAnnotations.map((annotation) => {
                              const lineText =
                                annotation.startLine === annotation.endLine
                                  ? String(annotation.endLine)
                                  : `${annotation.startLine}–${annotation.endLine}`;
                              return (
                                <li key={annotation.id} className={annotationItemClass}>
                                  <button
                                    type="button"
                                    className={annotationJumpBtnClass}
                                    onClick={() => {
                                      jumpToAnnotation(annotation);
                                      close();
                                    }}
                                  >
                                    <span
                                      className={annotationBadgeRecipe({ level: annotation.level })}
                                    >
                                      {LEVEL_LABEL[annotation.level]}
                                    </span>
                                    <span
                                      data-annotation-target=""
                                      className={annotationTargetRecipe({ plain: false })}
                                    >
                                      {annotation.path}:{lineText}
                                    </span>
                                    {annotation.title !== null && annotation.title !== "" && (
                                      <span
                                        data-annotation-title=""
                                        className={annotationTitleClass}
                                      >
                                        {annotation.title}
                                      </span>
                                    )}
                                  </button>
                                  <div className={annotationMsgClass}>{annotation.message}</div>
                                </li>
                              );
                            })}

                            {runnerAnnotations.length > 0 && (
                              <>
                                <li className={annotationMessagesHeadingClass}>Check messages</li>
                                {runnerAnnotations.map((annotation) => {
                                  const lineText =
                                    annotation.startLine === annotation.endLine
                                      ? String(annotation.endLine)
                                      : `${annotation.startLine}–${annotation.endLine}`;
                                  return (
                                    <li key={annotation.id} className={annotationItemClass}>
                                      <div className={annotationRunnerHeaderClass}>
                                        <span
                                          className={annotationBadgeRecipe({
                                            level: annotation.level,
                                          })}
                                        >
                                          {LEVEL_LABEL[annotation.level]}
                                        </span>
                                        <span className={annotationTargetRecipe({ plain: true })}>
                                          {annotation.path}:{lineText}
                                        </span>
                                        {annotation.title !== null && annotation.title !== "" && (
                                          <span
                                            data-annotation-title=""
                                            className={annotationTitleClass}
                                          >
                                            {annotation.title}
                                          </span>
                                        )}
                                      </div>
                                      <div className={annotationMsgClass}>{annotation.message}</div>
                                    </li>
                                  );
                                })}
                              </>
                            )}

                            {trunc && (
                              <div className={annotationTruncatedClass}>
                                showing {trunc.shown} of {trunc.total}
                              </div>
                            )}
                          </ul>
                        )}
                      </li>
                    );
                  })}
                </ul>
                {annotationsData?.loading && (
                  <LoadingLine
                    text="Loading more checks…"
                    size="sm"
                    className={checksLoadingMoreClass}
                  />
                )}
              </Surface>
            );
            return portal ? createPortal(popoverNode, document.body) : popoverNode;
          })()}
      </span>
    </TooltipAncestorsContext.Provider>
  );
};

import { createPortal } from "react-dom";
import { ChevronDown, ChevronUp } from "lucide-react";
import { useMemo, useRef, useState, type ReactNode } from "react";
import type {
  CheckAnnotationLevel,
  CheckAnnotationsPayload,
  CheckStatusPayload,
  ChecksRollupPayload,
  SessionPayload,
} from "@purr/api-types";

import { jumpToAnnotation } from "../actions.ts";
import { checkDotClass, checkDuration, checksCounts } from "../lib/checks.ts";
import { cx } from "../lib/cx.ts";
import { useTooltip } from "../lib/useTooltip.ts";
import {
  TOOLTIP_TRIGGER_ATTR,
  TooltipAncestorsContext,
  useTooltipNesting,
} from "../lib/tooltipNesting.ts";
import { markdown } from "../markdown.ts";
import { useFenceHighlight } from "../lib/useFenceHighlight.ts";
import { useImageUrlResolver } from "../queries.ts";
import { Surface } from "../ui/Surface/Surface.tsx";
import { positionStyle } from "../ui/surface.ts";
import { LoadingLine } from "./Spinner.tsx";
import { STATUS_MARK_ICON } from "./statusIcons.tsx";
import styles from "./ChecksIndicator.module.css";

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
 * resolver to prevent relative /api side-effecting GETs, minus mention resolvers.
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
  const resolveImageUrl = useImageUrlResolver();
  const rendered = useMemo(
    () => markdown(content, undefined, resolveImageUrl),
    [content, resolveImageUrl],
  );
  const html = useMemo(() => ({ __html: rendered.html }), [rendered.html]);
  const bodyRef = useRef<HTMLDivElement | null>(null);
  const fenceHighlighters = useFenceHighlight(bodyRef, rendered.fences, html);
  if (!content) return null;
  return (
    <details className={styles["checks-details"]}>
      <summary className={styles["checks-details-summary"]}>Details</summary>
      <div
        ref={bodyRef}
        className={cx(styles["checks-details-body"], "comment-body")}
        dangerouslySetInnerHTML={html}
      />
      {fenceHighlighters}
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
        className={`chip checks-chip checks-chip-${rollup.overall}`}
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
                className={cx(
                  styles["checks-popover"],
                  position?.above && styles["checks-popover-above"],
                )}
                style={positionStyle(position)}
              >
                <ul className={styles["checks-popover-list"]}>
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

                    return (
                      <li
                        key={`${check.checkKey}-${index}`}
                        className={styles["checks-item-container"]}
                      >
                        <div className={styles["checks-row-main"]}>
                          <span
                            className={cx(
                              styles["checks-popover-dot"],
                              styles[checkDotClass(check)] ?? checkDotClass(check),
                            )}
                            aria-hidden="true"
                          />
                          <div className={styles["checks-popover-name-group"]}>
                            {check.url ? (
                              <a
                                className={styles["checks-popover-name"]}
                                href={check.url}
                                target="_blank"
                                rel="noreferrer"
                              >
                                {checkName}
                              </a>
                            ) : (
                              <span className={styles["checks-popover-name"]}>{checkName}</span>
                            )}
                            {run?.title && (
                              <span className={styles["checks-popover-title"]}>{run.title}</span>
                            )}
                          </div>
                          <span className={styles["checks-popover-duration"]}>
                            {checkDuration(check)}
                          </span>
                          {hasAnnotations && (
                            <span className={styles["annotation-counts"]}>
                              {failureCount > 0 && (
                                <span
                                  className={styles["count-badge-error"]}
                                  title={`${failureCount} error${failureCount === 1 ? "" : "s"}`}
                                >
                                  {failureCount} {failureCount === 1 ? "error" : "errors"}
                                </span>
                              )}
                              {warningCount > 0 && (
                                <span
                                  className={styles["count-badge-warning"]}
                                  title={`${warningCount} warning${warningCount === 1 ? "" : "s"}`}
                                >
                                  {warningCount} {warningCount === 1 ? "warning" : "warnings"}
                                </span>
                              )}
                              {noticeCount > 0 && (
                                <span
                                  className={styles["count-badge-notice"]}
                                  title={`${noticeCount} notice${noticeCount === 1 ? "" : "s"}`}
                                >
                                  {noticeCount} {noticeCount === 1 ? "notice" : "notices"}
                                </span>
                              )}
                              <button
                                type="button"
                                className={styles["annotation-toggle-btn"]}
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
                          <ul className={styles["check-annotations-list"]}>
                            {fileAnnotations.map((annotation) => {
                              const lineText =
                                annotation.startLine === annotation.endLine
                                  ? String(annotation.endLine)
                                  : `${annotation.startLine}–${annotation.endLine}`;
                              return (
                                <li key={annotation.id} className={styles["annotation-item"]}>
                                  <button
                                    type="button"
                                    className={styles["annotation-jump-btn"]}
                                    onClick={() => {
                                      jumpToAnnotation(annotation);
                                      close();
                                    }}
                                  >
                                    <span
                                      className={cx(
                                        styles["annotation-badge"],
                                        annotation.level === "FAILURE"
                                          ? styles["badge-failure"]
                                          : annotation.level === "WARNING"
                                            ? styles["badge-warning"]
                                            : styles["badge-notice"],
                                      )}
                                    >
                                      {LEVEL_LABEL[annotation.level]}
                                    </span>
                                    <span className={styles["annotation-target"]}>
                                      {annotation.path}:{lineText}
                                    </span>
                                    {annotation.title !== null && annotation.title !== "" && (
                                      <span className={styles["annotation-title"]}>
                                        {annotation.title}
                                      </span>
                                    )}
                                  </button>
                                  <div className={styles["annotation-msg"]}>
                                    {annotation.message}
                                  </div>
                                </li>
                              );
                            })}

                            {runnerAnnotations.length > 0 && (
                              <>
                                <li className={styles["annotation-messages-heading"]}>
                                  Check messages
                                </li>
                                {runnerAnnotations.map((annotation) => {
                                  const lineText =
                                    annotation.startLine === annotation.endLine
                                      ? String(annotation.endLine)
                                      : `${annotation.startLine}–${annotation.endLine}`;
                                  return (
                                    <li
                                      key={annotation.id}
                                      className={styles["annotation-runner-item"]}
                                    >
                                      <div className={styles["annotation-runner-header"]}>
                                        <span
                                          className={cx(
                                            styles["annotation-badge"],
                                            annotation.level === "FAILURE"
                                              ? styles["badge-failure"]
                                              : annotation.level === "WARNING"
                                                ? styles["badge-warning"]
                                                : styles["badge-notice"],
                                          )}
                                        >
                                          {LEVEL_LABEL[annotation.level]}
                                        </span>
                                        <span className={styles["annotation-target-plain"]}>
                                          {annotation.path}:{lineText}
                                        </span>
                                        {annotation.title !== null && annotation.title !== "" && (
                                          <span className={styles["annotation-title"]}>
                                            {annotation.title}
                                          </span>
                                        )}
                                      </div>
                                      <div className={styles["annotation-msg"]}>
                                        {annotation.message}
                                      </div>
                                    </li>
                                  );
                                })}
                              </>
                            )}

                            {trunc && (
                              <div className={styles["annotation-truncated"]}>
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
                    className={cx(styles["checks-loading-more"], "loading-line-inline")}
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

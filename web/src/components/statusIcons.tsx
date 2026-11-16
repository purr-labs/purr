import { Fragment, type ReactElement, type ReactNode } from "react";
import { css } from "styled-system/css";
import { visuallyHidden } from "styled-system/patterns";
import {
  ArrowLeft,
  ArrowRight,
  ArrowUp,
  Check,
  CircleCheck,
  CircleDashed,
  CircleDot,
  CircleX,
  Dot,
  FileDiff,
  LoaderCircle,
  MessageSquare,
  Minus,
} from "lucide-react";

import type { ReviewPillPart } from "../lib/reviewPill.ts";
import type { StatusLine, StatusMark } from "../lib/statusMark.ts";

/**
 * The status marks shared by every surface that shows a review or checks
 * state beside text (the review pill, the tab card, the sessions menu, the
 * conversation timeline, the checks chip): one Lucide icon per state, so the
 * same state always looks the same. Built once at module scope — these
 * render in lists, and a static element costs nothing to reuse. Each is
 * `aria-hidden`: the surrounding text or the control's `aria-label` names
 * the state in words, so meaning never rests on the icon (or its color)
 * alone. `MARK_CLASS` seats the icon on the text baseline and spaces it
 * from the text it leads.
 */
const MARK_SIZE = 12;
const MARK_CLASS = css({
  display: "inline-block",
  flex: "none",
  verticalAlign: "[-0.125em]",
  // oxlint-disable-next-line @pandacss/no-margin-properties, @pandacss/prefer-token -- .mark-icon trailing spacing before label
  marginInlineEnd: "[0.3em]",
});

export const STATUS_MARK_ICON: Record<StatusMark, ReactElement> = {
  approved: <Check size={MARK_SIZE} className={MARK_CLASS} aria-hidden="true" />,
  changes_requested: <FileDiff size={MARK_SIZE} className={MARK_CLASS} aria-hidden="true" />,
  commented: <MessageSquare size={MARK_SIZE} className={MARK_CLASS} aria-hidden="true" />,
  requested: <CircleDashed size={MARK_SIZE} className={MARK_CLASS} aria-hidden="true" />,
  dismissed: <Minus size={MARK_SIZE} className={MARK_CLASS} aria-hidden="true" />,
  checks_success: <CircleCheck size={MARK_SIZE} className={MARK_CLASS} aria-hidden="true" />,
  checks_failure: <CircleX size={MARK_SIZE} className={MARK_CLASS} aria-hidden="true" />,
  // A static spinner shape, not an animation: these sit in lists and
  // tooltips where motion would only distract.
  checks_running: <LoaderCircle size={MARK_SIZE} className={MARK_CLASS} aria-hidden="true" />,
  checks_queued: <CircleDot size={MARK_SIZE} className={MARK_CLASS} aria-hidden="true" />,
  commits: <ArrowUp size={MARK_SIZE} className={MARK_CLASS} aria-hidden="true" />,
  queue_in: <ArrowRight size={MARK_SIZE} className={MARK_CLASS} aria-hidden="true" />,
  queue_out: <ArrowLeft size={MARK_SIZE} className={MARK_CLASS} aria-hidden="true" />,
  updated: <Dot size={MARK_SIZE} className={MARK_CLASS} aria-hidden="true" />,
};

/** A status line as its mark's icon + its words. */
export const StatusLineView = ({ line }: { line: StatusLine }): ReactNode => (
  <>
    {line.mark && STATUS_MARK_ICON[line.mark]}
    {line.text}
  </>
);

/** The review pill's parts as icon + text, " · "-separated. Each part's
 * `verb` ("approved by") is visually hidden: the icon shows it, the hidden
 * words say it, so the element's text reads as the full sentence. */
export const ReviewPillPartsView = ({ parts }: { parts: readonly ReviewPillPart[] }): ReactNode =>
  parts.map((part, index) => (
    // The parts are a fixed, ordered list rebuilt on every render — the
    // position IS the identity.
    // oxlint-disable-next-line no-array-index-key -- see above
    <Fragment key={index}>
      {index > 0 && " · "}
      {part.mark && STATUS_MARK_ICON[part.mark]}
      {part.verb && (
        <span className={visuallyHidden()} data-visually-hidden="">{`${part.verb} `}</span>
      )}
      {part.text}
    </Fragment>
  ));

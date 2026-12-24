// The Discussion mode's list: a row per comment, note, draft or artifact line that matches,
// under the headings of where each is written. All text here is shown as plain text.
import { memo, useMemo, type ReactNode } from "react";
import { css, cva } from "styled-system/css";
import { Badge, type BadgeTone } from "@/ui";
import type { Excerpt } from "@purr/search-query";

import type {
  DiscussionBadge,
  DiscussionGroup,
  DiscussionRow,
  DiscussionSource,
} from "../lib/discussionSearch.ts";
import { exactTime, relativeTimeLong } from "../lib/time.ts";

export const GROUP_LABELS: Record<DiscussionGroup, string> = {
  description: "Description",
  conversation: "Conversation",
  threads: "Review threads",
  artifacts: "Artifacts",
  notes: "Notes",
  drafts: "Drafts",
};

const BADGES: Record<DiscussionBadge, { label: string; tone: BadgeTone }> = {
  draft: { label: "Draft", tone: "warning" },
  pending: { label: "Pending", tone: "warning" },
  resolved: { label: "Resolved", tone: "neutral" },
  outdated: { label: "Outdated", tone: "neutral" },
  queued: { label: "Pending sync", tone: "warning" },
  failed: { label: "Not synced", tone: "danger" },
  private: { label: "Private", tone: "neutral" },
};

const groupClass = css({
  display: "flex",
  flexDirection: "column",
  gap: "1",
  flexShrink: "0",
});

const headingClass = css({
  fontSize: "small",
  fontWeight: "semibold",
  color: "text.muted",
  paddingBlock: "1",
});

const rowRecipe = cva({
  base: {
    display: "flex",
    flexDirection: "column",
    gap: "1",
    width: "full",
    flexShrink: "0",
    textAlign: "left",
    background: "transparent",
    border: "none",
    borderRadius: "control",
    paddingBlock: "2",
    paddingInline: "3",
    color: "text",
    cursor: "pointer",
    fontSize: "caption",
    transition: "[none]",
    "&:hover": { background: "bg.sunken" },
  },
  variants: {
    active: {
      true: { background: "bg.sunken", boxShadow: "[inset 0 0 0 1px {colors.accent}]" },
      false: {},
    },
  },
});

const metaClass = css({
  display: "flex",
  alignItems: "center",
  gap: "3",
  minWidth: "[0]",
  maxWidth: "full",
  color: "text.muted",
  fontSize: "small",
  whiteSpace: "nowrap",
  fontVariantNumeric: "tabular-nums",
});

const authorClass = css({ color: "text", fontWeight: "medium", flexShrink: "0" });

const locationClass = css({
  fontFamily: "mono",
  minWidth: "[0]",
  overflow: "hidden",
  textOverflow: "ellipsis",
});

const excerptClass = css({
  width: "full",
  overflow: "hidden",
  textOverflow: "ellipsis",
  whiteSpace: "nowrap",
});

export const DiscussionBadges = ({ badges }: { badges: readonly DiscussionBadge[] }): ReactNode =>
  badges.map((badge) => (
    <Badge key={badge} tone={BADGES[badge].tone}>
      {BADGES[badge].label}
    </Badge>
  ));

/** Who wrote a text and how long ago, where that is known. */
export const DiscussionByline = ({
  author,
  at,
  ownerLogin,
}: Pick<DiscussionSource, "author" | "at" | "ownerLogin">): ReactNode => (
  <>
    {author !== null && <span className={authorClass}>{author}</span>}
    {at !== null && <span title={exactTime(at)}>{relativeTimeLong(at)}</span>}
    {ownerLogin !== null && <span>as @{ownerLogin}</span>}
  </>
);

/** An excerpt with its match marked, more strongly when `current`. */
export const MarkedExcerpt = ({
  excerpt: { text, start, end },
  current,
}: {
  excerpt: Pick<Excerpt, "text" | "start" | "end">;
  current: boolean;
}): ReactNode => (
  <>
    {text.slice(0, start)}
    <mark className={current ? "find-match find-current" : "find-match"}>
      {text.slice(start, end)}
    </mark>
    {text.slice(end)}
  </>
);

/** How much text a row shows before its match, so that a narrow list still shows the match. */
const ROW_LEAD = 32;

const rowExcerpt = ({ text, start, end }: Excerpt): Pick<Excerpt, "text" | "start" | "end"> => {
  if (start <= ROW_LEAD) return { text, start, end };
  let from = start - ROW_LEAD;
  // Not between the two halves of one character.
  if (text.codePointAt(from - 1)! > 0xffff) from += 1;
  return { text: `…${text.slice(from)}`, start: start - from + 1, end: end - from + 1 };
};

interface RowProps {
  row: DiscussionRow;
  id: string | undefined;
  selected: boolean;
  actionable: boolean;
  onSelect: (id: string) => void;
  onActivate: (row: DiscussionRow, options: { split: boolean }) => void;
}

const ResultRow = memo(
  ({ row, id, selected, actionable, onSelect, onActivate }: RowProps): ReactNode => {
    const { source, more } = row;
    return (
      <button
        type="button"
        role="option"
        id={id}
        aria-selected={selected}
        aria-disabled={!actionable || undefined}
        tabIndex={-1}
        className={rowRecipe({ active: selected })}
        // The input keeps the focus, and with it the arrow keys and Enter.
        onMouseDown={(event) => event.preventDefault()}
        onClick={(event) => {
          onSelect(row.id);
          // Once, however many clicks: a ⌘-double-click opens one split.
          if (actionable && (event.metaKey || event.ctrlKey) && event.detail <= 1) {
            onActivate(row, { split: true });
          }
        }}
        onDoubleClick={(event) => {
          if (actionable && !event.metaKey && !event.ctrlKey) onActivate(row, { split: false });
        }}
      >
        <span className={metaClass}>
          <DiscussionByline {...source} />
          {source.location !== null && <span className={locationClass}>{source.location}</span>}
          <DiscussionBadges badges={source.badges} />
          {more > 0 && <span>+{more} more</span>}
        </span>
        <span className={excerptClass}>
          <MarkedExcerpt excerpt={rowExcerpt(row.excerpt)} current={selected} />
        </span>
      </button>
    );
  },
);

/** The rows under their group's heading. `rows` come in the groups' order. */
export const DiscussionResults = ({
  rows,
  selected,
  onSelect,
  onActivate,
  optionId,
  actionable = true,
}: {
  rows: readonly DiscussionRow[];
  selected: string | null;
  onSelect: (id: string) => void;
  onActivate: (row: DiscussionRow, options: { split: boolean }) => void;
  /** The element id of the row at an index, which the input names as its active one. */
  optionId?: (index: number) => string;
  /** Whether the rows answer what is asked now: others are shown, not used. */
  actionable?: boolean;
}): ReactNode => {
  const groups = useMemo(() => {
    const made: { group: DiscussionGroup; from: number; rows: DiscussionRow[] }[] = [];
    rows.forEach((row, index) => {
      const last = made.at(-1);
      if (last?.group === row.source.group) last.rows.push(row);
      else made.push({ group: row.source.group, from: index, rows: [row] });
    });
    return made;
  }, [rows]);
  return groups.map(({ group, from, rows: inGroup }) => (
    <div key={group} role="group" aria-label={GROUP_LABELS[group]} className={groupClass}>
      <div className={headingClass}>{GROUP_LABELS[group]}</div>
      {inGroup.map((row, index) => (
        <ResultRow
          key={row.id}
          row={row}
          id={optionId?.(from + index)}
          selected={row.id === selected}
          actionable={actionable}
          onSelect={onSelect}
          onActivate={onActivate}
        />
      ))}
    </div>
  ));
};

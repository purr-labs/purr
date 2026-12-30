import type { ReactNode } from "react";
import { RotateCcw } from "lucide-react";
import { css } from "styled-system/css";

import { useSession } from "../queries.ts";
import { askedNow, openSinceNotice } from "../store.ts";
import { Tooltip } from "./Tooltip.tsx";

const sinceMarkerClass = css({
  flex: "none",
  display: "inline-flex",
  alignItems: "center",
  gap: "1",
  paddingBlock: "0",
  paddingInlineStart: "4",
  paddingInlineEnd: "2",
  border: "none",
  background: "transparent",
  color: "yellow",
  font: "[inherit]",
  fontSize: "small",
  lineHeight: "[inherit]",
  whiteSpace: "nowrap",
  cursor: "pointer",
  "&:hover": {
    textDecoration: "underline",
  },
});

const sinceIconClass = css({
  flex: "none",
});

const plural = (n: number, one: string, many: string): string => `${n} ${n === 1 ? one : many}`;

/**
 * "↺ N" on a file whose head coverage has `outstanding` lines: reviewed
 * lines a later push took away, or reviewed deletions it undid (spec §7.4).
 * It sits in the file-list row and in the diff header. A click opens the
 * changed-since-review notice at the file's entry, and neither the click nor
 * Enter reaches the row under it, so the row is not selected.
 */
export const SinceMarker = ({
  path,
  outstanding,
  panelId,
  onOpen = () => openSinceNotice([path], askedNow(panelId)),
}: {
  path: string;
  outstanding: number;
  /** The panel it is in; the active one, unless named. */
  panelId?: string;
  /** Shows what changed; the notice above the files does, unless the marker is somewhere else. */
  onOpen?: () => void;
}): ReactNode => {
  if (outstanding <= 0) return null;
  const session = useSession().data;
  const entry = session?.summary.changedSinceReview.find(
    (e) => e.headPath === path || e.path === path,
  );
  const isRename = Boolean(entry?.renamedFrom);
  const isMode = !isRename && Boolean(entry?.modeFrom);
  const seenCount = isRename || isMode ? 1 : 0;
  const lines = entry ? entry.lines : outstanding - seenCount;

  let label: string;
  if (lines > 0 && isRename) {
    label = `${plural(lines, "line", "lines")} and a rename changed since your review`;
  } else if (lines > 0 && isMode) {
    label = `${plural(lines, "line", "lines")} and a mode change changed since your review`;
  } else if (isRename) {
    label = "Renamed since your review";
  } else if (isMode) {
    label = "Mode changed since your review";
  } else {
    label = `${plural(lines, "reviewed line", "reviewed lines")} changed since your review`;
  }
  return (
    <Tooltip content={label}>
      <button
        type="button"
        className={sinceMarkerClass}
        aria-label={label}
        onClick={(event) => {
          event.stopPropagation();
          onOpen();
        }}
        onKeyDown={(event) => {
          if (event.key === "Enter") event.stopPropagation();
        }}
      >
        <RotateCcw size={11} className={sinceIconClass} aria-hidden="true" />
        {outstanding}
      </button>
    </Tooltip>
  );
};

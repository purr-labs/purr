import { PenLine } from "lucide-react";
import type { ReactNode } from "react";
import { css } from "styled-system/css";

import { jumpToDraft } from "../actions.ts";
import type { ResolvedDraft } from "../lib/drafts.ts";
import { useUi } from "../store.ts";
import { Tooltip } from "./Tooltip.tsx";

const draftMarkerClass = css({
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
  fontVariantNumeric: "tabular-nums",
  lineHeight: "[inherit]",
  whiteSpace: "nowrap",
  cursor: "pointer",
  "&:hover": {
    textDecoration: "underline",
  },
});

const draftIconClass = css({
  flex: "none",
});

const pluralDrafts = (count: number): string =>
  count === 1 ? "1 unsent draft" : `${count} unsent drafts`;

const pickNextDraft = (drafts: readonly ResolvedDraft[]): ResolvedDraft => {
  if (drafts.length === 1) return drafts[0]!;
  const state = useUi.getState();
  const currentIdx = drafts.findIndex((item) => {
    const e = item.entry;
    if (e.kind === "line") {
      return (
        state.path === item.scopePath &&
        (state.focusLine === `${e.side}:${e.line}` || (state.composer?.draftKey ?? null) === e.key)
      );
    }
    if (e.kind === "file") {
      return state.path === item.scopePath && state.fileComposerPath !== null;
    }
    if (e.kind === "reply") {
      return state.replyTo === e.threadId;
    }
    return false;
  });
  return drafts[(currentIdx + 1) % drafts.length]!;
};

export const DraftMarker = ({
  drafts,
  dirLabel,
}: {
  drafts: readonly ResolvedDraft[] | undefined;
  dirLabel?: string;
}): ReactNode => {
  if (!drafts || drafts.length === 0) return null;
  const anchors = drafts.map((d) => d.shortAnchor).join(", ");
  const label = dirLabel
    ? `${pluralDrafts(drafts.length)} in ${dirLabel} — click to jump`
    : `${pluralDrafts(drafts.length)} (${anchors}) — click to jump`;
  return (
    <Tooltip content={label}>
      <button
        type="button"
        data-draft-marker=""
        className={draftMarkerClass}
        aria-label={label}
        onClick={(event) => {
          event.stopPropagation();
          jumpToDraft(pickNextDraft(drafts));
        }}
        onKeyDown={(event) => {
          if (event.key === "Enter" || event.key === " ") event.stopPropagation();
        }}
      >
        <PenLine size={11} className={draftIconClass} aria-hidden="true" />
        {drafts.length}
      </button>
    </Tooltip>
  );
};

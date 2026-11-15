import { PenLine } from "lucide-react";
import type { ReactNode } from "react";

import { jumpToDraft } from "../actions.ts";
import { cx } from "../lib/cx.ts";
import type { ResolvedDraft } from "../lib/drafts.ts";
import { useUi } from "../store.ts";
import { Tooltip } from "./Tooltip.tsx";
import styles from "./DraftMarker.module.css";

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
        className={cx("sb-draft-marker", styles["draft-marker"])}
        aria-label={label}
        onClick={(event) => {
          event.stopPropagation();
          jumpToDraft(pickNextDraft(drafts));
        }}
        onKeyDown={(event) => {
          if (event.key === "Enter" || event.key === " ") event.stopPropagation();
        }}
      >
        <PenLine size={11} className="inline-icon mark-icon" aria-hidden="true" />
        {drafts.length}
      </button>
    </Tooltip>
  );
};

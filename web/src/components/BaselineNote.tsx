// Design 2026-09-28 §7: a view that fell back for a shallow clone says
// whether it may still change. While purr downloads the history the note
// spins and says the view will update in place; otherwise it says what's
// missing and, for a purr-managed clone, where to get it.

import type { ReactNode } from "react";
import type { CloneHistoryState, ScopeBaselineReason } from "@purr/api-types";

import { useCloneHistory } from "./HistoryIndicator.tsx";
import { Spinner } from "./Spinner.tsx";
import { Tooltip } from "../ui/Tooltip/Tooltip.tsx";

export { Tooltip };

export interface ShallowNote {
  note: string;
  tooltip: string;
  spinning: boolean;
}

export const shallowNoteOf = (
  reason: ScopeBaselineReason | undefined,
  state: CloneHistoryState,
  managed: boolean,
  baseRefName: string,
): ShallowNote | null => {
  if (reason !== "shallow") return null;
  const need = `purr needs the full history to hide changes merged in from ${baseRefName}.`;
  if (state === "deepening" || state === "full") {
    return {
      note: "Downloading history. This view may update",
      tooltip: `${need} This view updates in place when the download finishes.`,
      spinning: true,
    };
  }
  return {
    note: "may include changes from the base",
    tooltip: managed
      ? `${need} Download it from the history chip in the header.`
      : `This clone doesn't have the full history, so changes merged in from ${baseRefName} may show.`,
    spinning: false,
  };
};

/** The note for a scope's fallback reason, read against the live clone state. */
export const useShallowNote = (
  reason: ScopeBaselineReason | undefined,
  baseRefName: string,
): ShallowNote | null => {
  const { clone, state } = useCloneHistory(false);
  return shallowNoteOf(reason, state, clone?.managed === true, baseRefName);
};

/** The note as rendered inline after a scope's description. */
export const ShallowNoteText = ({
  note,
  className,
}: {
  note: ShallowNote;
  className?: string;
}): ReactNode => (
  <Tooltip content={note.tooltip}>
    <span className={className} tabIndex={0}>
      {note.spinning && (
        <>
          <Spinner size="sm" />{" "}
        </>
      )}
      {note.note}
    </span>
  </Tooltip>
);

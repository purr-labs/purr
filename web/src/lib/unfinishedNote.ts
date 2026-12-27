import { useMemo } from "react";

import { dropUnfinishedNote, saveUnfinishedNote, useUi, type UnfinishedNote } from "../store.ts";

const BLANK: UnfinishedNote = { name: "", body: "" };

export interface UnfinishedNoteField {
  /** What was typed and neither saved nor dismissed, blank when there is none. */
  readonly value: UnfinishedNote;
  readonly save: (value: UnfinishedNote) => void;
  readonly drop: () => void;
  /**
   * For a request's `onSaved`: drops the text as it is now, not what is typed after. The call it
   * returns says whether it dropped any.
   */
  readonly dropSent: () => () => boolean;
  /** Whether text is kept here and its PR is still the one on screen. */
  readonly hasText: () => boolean;
}

/** A form's text under `key` (`unfinishedNoteKey`), in the tab of the PR it is written in. */
export const useUnfinishedNote = (key: string): UnfinishedNoteField => {
  const pr = useUi((state) => state.pr);
  const value = useUi((state) => state.unfinishedNotes[key]) ?? BLANK;
  const actions = useMemo(
    () => ({
      save: (next: UnfinishedNote): void => {
        if (pr) saveUnfinishedNote(pr, key, next);
      },
      drop: (): void => {
        if (pr) dropUnfinishedNote(pr, key);
      },
      dropSent: (): (() => boolean) => {
        const sent = useUi.getState().unfinishedNotes[key] ?? BLANK;
        return () => pr !== null && dropUnfinishedNote(pr, key, sent);
      },
      hasText: (): boolean => {
        const state = useUi.getState();
        const kept = state.unfinishedNotes[key];
        return (
          kept !== undefined &&
          state.pr?.locator === pr?.locator &&
          (kept.name.trim() !== "" || kept.body.trim() !== "")
        );
      },
    }),
    [pr, key],
  );
  return { value, ...actions };
};

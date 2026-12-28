import type { FileView } from "@purr/api-types";

import { showsRemovals, useUi, type UiState } from "../store.ts";
import { listedFiles } from "./goneFiles.ts";
import type { SessionWithRanges } from "./scope.ts";

const NO_FILES: FileView[] = [];

/** The files the view `scope` lists, with the gone ones whose removed lines show (`listedFiles`). */
export const filesListed = (
  state: UiState,
  session: SessionWithRanges | null | undefined,
  scope: string = state.scope,
): FileView[] => {
  const files = session
    ? listedFiles(session, scope, (path) => showsRemovals(state, path))
    : NO_FILES;
  return files.length === 0 ? NO_FILES : files;
};

export const useListedFiles = (
  session: SessionWithRanges | null | undefined,
  scope: string,
): FileView[] => useUi((state) => filesListed(state, session, scope));

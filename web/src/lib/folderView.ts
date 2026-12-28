// Pure enumeration for the folder ("document") view: which files a folder
// view rooted at `dir` shows. The caller passes the same visible-file list
// the file pane renders (scope + filter + hide-reviewed already applied), so
// the document always matches what's on screen in the sidebar.

import type { FileView } from "@purr/api-types";

import { shownPath } from "./gonePath.ts";

/** Whether `path` lives under `dir` ("" is the root: every path is under it), as the reader knows it. */
export const underDir = (path: string, dir: string): boolean => {
  const shown = shownPath(path);
  return dir === "" || shown === dir || shown.startsWith(`${dir}/`);
};

/** The files a folder view rooted at `dir` shows, in the given (list) order. */
export const filesUnderDir = (files: FileView[], dir: string): FileView[] =>
  dir === "" ? files : files.filter((file) => underDir(file.path, dir));

/** The label a folder view is presented under — the root shows every file. */
export const folderViewLabel = (dir: string): string => (dir === "" ? "All files" : dir);

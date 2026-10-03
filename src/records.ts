// Pure helpers for review records other than line marks.

import type { ChangeIdentity, DiffFile } from "@purr/api-types";

export const changeIdentityOf = (
  file: DiffFile,
  oldBlob: string,
  newBlob: string,
): ChangeIdentity => ({
  oldPath: file.status === "added" ? null : (file.oldPath ?? file.path),
  newPath: file.status === "removed" ? null : (file.path ?? file.oldPath),
  oldBlob,
  newBlob,
  oldMode: file.oldMode ?? null,
  newMode: file.newMode ?? null,
});

export const sameChange = (a: ChangeIdentity, b: ChangeIdentity): boolean =>
  a.oldPath === b.oldPath &&
  a.newPath === b.newPath &&
  a.oldBlob === b.oldBlob &&
  a.newBlob === b.newBlob &&
  a.oldMode === b.oldMode &&
  a.newMode === b.newMode;

export const isLineless = (file: { additions: number; deletions: number }): boolean =>
  file.additions + file.deletions === 0;

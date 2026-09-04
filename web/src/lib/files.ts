import type { FileStatus, FileView, SessionPayload } from "@purr/api-types";

export const statusLetter: Record<FileStatus, string> = {
  added: "A",
  removed: "D",
  renamed: "R",
  modified: "M",
  copied: "C",
};

/** The files the given scope shows: none for the overview, head files, or one commit's. */
export const filesInScope = (session: SessionPayload, scope: string): FileView[] => {
  if (scope === "overview") return [];
  if (scope === "head") return session.headFiles;
  return session.commits.find((commit) => commit.oid === scope)?.files ?? [];
};

export const visibleFiles = (
  files: FileView[],
  filter: string,
  hideReviewed: boolean,
): FileView[] =>
  files.filter((file) => {
    if (hideReviewed && file.reviewed) return false;
    if (!filter) return true;
    return file.path.toLowerCase().includes(filter.toLowerCase());
  });

export const directoryOf = (path: string): string => {
  const parts = path.split("/");
  return parts.length > 1 ? parts.slice(0, -1).join("/") : "";
};

export type FileRow = { kind: "dir"; dir: string } | { kind: "file"; file: FileView };

/** Interleaves directory labels: one before each run of files sharing a directory. */
export const withDirLabels = (files: FileView[]): FileRow[] => {
  let lastDir: string | null = null;
  return files.flatMap((file): FileRow[] => {
    const dir = directoryOf(file.path);
    const header: FileRow[] = dir === lastDir ? [] : [{ kind: "dir", dir }];
    lastDir = dir;
    return [...header, { kind: "file", file }];
  });
};

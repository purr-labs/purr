import { style } from "./ansiStyle.ts";
import { terminalSafe } from "./terminalText.ts";

/**
 * Formats a file entry for `purr status` with reviewed checkmark and sanitized path.
 */
export const formatStatusLine = (file: { path: string; reviewed: boolean }): string => {
  const mark = file.reviewed ? `${style.green}✓${style.reset}` : `${style.red}·${style.reset}`;
  return `${mark} ${terminalSafe(file.path)}`;
};

/**
 * Formats a pull request entry for `purr list` with sanitized author and title.
 */
export const formatListLine = (pr: {
  number: number;
  changedFiles: number;
  author?: { login: string } | null;
  title: string;
}): string =>
  `#${pr.number}\t${pr.changedFiles} files\t${terminalSafe(pr.author?.login ?? "")}\t${terminalSafe(pr.title)}`;

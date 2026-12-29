import { style } from "./ansiStyle.ts";
import type { LaunchOutcome } from "./launchTarget.ts";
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

/** The line `purr` prints as its window opens: the change that is open, or why none is. */
export const formatLaunchLine = (outcome: LaunchOutcome): string => {
  switch (outcome.kind) {
    case "opened": {
      const { owner, repo, number } = outcome.ref;
      return `purr — ${terminalSafe(`${owner}/${repo}#${number}`)}: ${terminalSafe(outcome.title)}`;
    }
    case "local":
      return `purr — ${terminalSafe(outcome.name)}: ${terminalSafe(outcome.title)}`;
    case "refused":
      return `purr — ${terminalSafe(outcome.error)}`;
    case "host-failed":
      return `purr — ${terminalSafe(`${outcome.host} could not be started: ${outcome.error}`)}`;
    // `none`, and what waits for a sign-in or a server: the page says which.
    default:
      return "purr — no PR open; pick one in the UI";
  }
};

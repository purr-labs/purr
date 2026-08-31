// Pluggable diff viewers for the TUI. Each one takes raw unified-diff text on
// stdin (or, for difftastic, gets driven through git) and renders it full screen.

import { spawnSync, execFileSync } from "node:child_process";
import type { SpawnSyncReturns } from "node:child_process";

export interface ViewerRunContext {
  range: string[];
  path: string;
}

export interface Viewer {
  label: string;
  available: () => boolean;
  run: (diff: string, context?: ViewerRunContext) => SpawnSyncReturns<Buffer>;
}

export type ViewersMap = Record<string, Viewer>;

const has = (binary: string): boolean => {
  try {
    execFileSync("command", ["-v", binary], { shell: "/bin/sh", stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
};

const pagerFor = (command: string): string => `${command} | less -R --quit-if-one-screen --no-init`;

export const VIEWERS: ViewersMap = {
  builtin: {
    label: "builtin (git color)",
    available: () => true,
    run: (diff: string) => pipe(pagerFor("cat"), diff),
  },
  delta: {
    label: "delta",
    available: () => has("delta"),
    run: (diff: string) => pipe("delta --paging=always", diff),
  },
  "diff-so-fancy": {
    label: "diff-so-fancy",
    available: () => has("diff-so-fancy"),
    run: (diff: string) => pipe(pagerFor("diff-so-fancy"), diff),
  },
  bat: {
    label: "bat",
    available: () => has("bat"),
    run: (diff: string) => pipe("bat --language diff --paging always", diff),
  },
  difftastic: {
    label: "difftastic (structural)",
    available: () => has("difft"),
    // difftastic compares trees, so it runs through git rather than over a patch.
    run: (_diff: string, context?: ViewerRunContext) => {
      if (!context) {
        throw new Error("difftastic viewer requires context with range and path");
      }
      return spawnSync(
        "/bin/sh",
        [
          "-c",
          `GIT_EXTERNAL_DIFF=difft git diff --ext-diff ${context.range.join(" ")} -- ${shellQuote(context.path)} | less -R --no-init`,
        ],
        { stdio: "inherit" },
      );
    },
  },
};

const shellQuote = (value: unknown): string => `'${String(value).replaceAll("'", `'\\''`)}'`;

const pipe = (command: string, input: string): SpawnSyncReturns<Buffer> =>
  spawnSync("/bin/sh", ["-c", command], { input, stdio: ["pipe", "inherit", "inherit"] });

export const availableViewers = (): string[] =>
  Object.entries(VIEWERS)
    .filter(([, viewer]) => viewer.available())
    .map(([name]) => name);

export const resolveViewer = (requested?: string): string => {
  const available = availableViewers();
  if (requested && available.includes(requested)) return requested;
  if (requested) {
    console.error(`viewer "${requested}" not found; available: ${available.join(", ")}`);
  }
  const preferred = ["delta", "diff-so-fancy", "bat", "builtin"];
  return preferred.find((name) => available.includes(name)) ?? "builtin";
};

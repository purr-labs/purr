// Pluggable diff viewers for the TUI. Each one takes raw unified-diff text on
// stdin (or, for difftastic, gets driven through git) and renders it full screen.

import { spawn } from "node:child_process";
import type { StdioOptions } from "node:child_process";

import { endInput } from "./childInput.ts";

export interface ViewerRunContext {
  range: string[];
  path: string;
}

export interface Viewer {
  label: string;
  available: () => Promise<boolean>;
  /** Runs the viewer full screen; resolves once it has exited. */
  run: (diff: string, context?: ViewerRunContext) => Promise<{ status: number | null }>;
}

export type ViewersMap = Record<string, Viewer>;

const shellQuote = (value: unknown): string => `'${String(value).replaceAll("'", `'\\''`)}'`;

/**
 * Runs `/bin/sh -c command` and resolves once it has exited and its pipes
 * closed. `input` is written to its stdin through `endInput`, which drops the
 * EPIPE of a pager that quits before reading it all; `null` lets the child
 * inherit stdin (a viewer that drives git itself). `output` is where its
 * stdout and stderr go: the terminal, or nowhere.
 */
export const runShell = (
  command: string,
  input: string | null,
  output: "inherit" | "ignore" = "inherit",
): Promise<{ status: number | null }> =>
  new Promise((resolve, reject) => {
    const stdio: StdioOptions = [input === null ? "inherit" : "pipe", output, output];
    const child = spawn("/bin/sh", ["-c", command], { stdio });
    child.on("error", reject);
    child.on("close", (status) => resolve({ status }));
    if (input !== null) endInput(child.stdin, input);
  });

/** Whether `binary` is on the PATH. */
export const has = async (binary: string): Promise<boolean> =>
  (await runShell(`command -v ${shellQuote(binary)} >/dev/null 2>&1`, null, "ignore")).status === 0;

const pagerFor = (command: string): string => `${command} | less -R --quit-if-one-screen --no-init`;

const pipe = (command: string, input: string): Promise<{ status: number | null }> =>
  runShell(command, input);

export const VIEWERS: ViewersMap = {
  builtin: {
    label: "builtin (git color)",
    available: () => Promise.resolve(true),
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
        return Promise.reject(new Error("difftastic viewer requires context with range and path"));
      }
      return runShell(
        `GIT_EXTERNAL_DIFF=difft git diff --ext-diff ${context.range.join(" ")} -- ${shellQuote(context.path)} | less -R --no-init`,
        null,
      );
    },
  },
};

/**
 * The viewers whose binary is installed. Availability is resolved first and
 * filtered after: an `async` predicate inside `filter` is always truthy.
 */
export const availableViewers = async (): Promise<string[]> => {
  const names: string[] = [];
  for (const [name, viewer] of Object.entries(VIEWERS)) {
    if (await viewer.available()) names.push(name);
  }
  return names;
};

export const resolveViewer = async (requested?: string): Promise<string> => {
  const available = await availableViewers();
  if (requested && available.includes(requested)) return requested;
  if (requested) {
    console.error(`viewer "${requested}" not found; available: ${available.join(", ")}`);
  }
  const preferred = ["delta", "diff-so-fancy", "bat", "builtin"];
  return preferred.find((name) => available.includes(name)) ?? "builtin";
};

// Full-screen TUI: commit rail on the left, files of the selected scope on the
// right. The diff itself is handed to whichever external viewer is configured,
// which is what makes delta / difftastic / bat interchangeable here.

import { emitKeypressEvents } from "node:readline";

import type { GitHub, GitHubContext } from "./github.ts";
import type { Connectivity } from "./connectivity.ts";
import * as review from "./review.ts";
import { createPrOwners, readOwner } from "./prOwners.ts";
import { ownerClient, type OwnerClient } from "./ownerClient.ts";
import * as store from "./state.ts";
import { applyReviewWrite } from "./reviewWrites.ts";
import { currentWhitespaceMode, loadWhitespaceMode } from "./whitespaceMode.ts";
import { HEAD_SCOPE } from "@purr/scope";
import * as git from "./git.ts";
import { createScopeDeps, ensureScope, resolvedScope } from "./scopeResolver.ts";
import type {
  CommitView,
  FileStatus,
  FileView,
  ReviewedBulkResult,
  ReviewSummary,
  WhitespaceMode,
} from "@purr/api-types";
import { VIEWERS, resolveViewer, availableViewers } from "./viewers.ts";
import type { Viewer } from "./viewers.ts";
import { style } from "./ansiStyle.ts";
import { terminalSafe } from "./terminalText.ts";
import { createDisposerScope } from "./cache.ts";

const ESC = "\x1b[";
const ALT_ON = `${ESC}?1049h`;
const ALT_OFF = `${ESC}?1049l`;
const HIDE_CURSOR = `${ESC}?25l`;
const SHOW_CURSOR = `${ESC}?25h`;

const STATUS_COLOR: Record<FileStatus, string> = {
  added: style.green,
  removed: style.red,
  renamed: style.yellow,
  modified: style.blue,
  copied: style.cyan,
};

const STATUS_LETTER: Record<FileStatus, string> = {
  added: "A",
  removed: "D",
  renamed: "R",
  modified: "M",
  copied: "C",
};

// oxlint-disable-next-line no-control-regex -- matches ANSI escape sequences (ESC) to measure visible width
export const visibleWidth = (text: string): number => text.replace(/\x1b\[[0-9;]*m/g, "").length;

const pad = (text: string, width: number): string => {
  const overflow = visibleWidth(text) - width;
  if (overflow <= 0) return text + " ".repeat(-overflow);
  // oxlint-disable-next-line no-control-regex -- matches ANSI escape sequences (ESC) to strip color codes before truncating
  return `${text.replace(/\x1b\[[0-9;]*m/g, "").slice(0, Math.max(width - 1, 0))}…`;
};

const truncateLeft = (text: string, width: number): string =>
  text.length <= width ? text : `…${text.slice(text.length - width + 1)}`;

/** Looks up a configured viewer by name, throwing if the name isn't one of `VIEWERS`. */
const requireViewer = (name: string): Viewer => {
  const found = VIEWERS[name];
  if (!found) throw new Error(`unknown viewer: ${name}`);
  return found;
};

/** A pseudo-scope representing the cumulative diff, alongside the per-commit scopes. */
export interface AllChangesScope {
  oid: null;
  label: string;
}

export type Scope = AllChangesScope | CommitView;

export type Pane = "files" | "commits";

export interface RenderCommitLineOptions {
  selected: boolean;
  pane: Pane;
  width: number;
  summary: Pick<ReviewSummary, "reviewed" | "total">;
}

export const renderCommitLine = (entry: Scope, options: RenderCommitLineOptions): string => {
  const { selected, pane, width, summary } = options;
  const badge =
    entry.oid !== null
      ? `${entry.reviewedCount}/${entry.fileCount}`
      : `${summary.reviewed}/${summary.total}`;
  const done =
    entry.oid !== null
      ? entry.reviewedCount === entry.fileCount && entry.fileCount > 0
      : summary.reviewed === summary.total && summary.total > 0;
  const label =
    entry.oid !== null
      ? `${entry.short} ${terminalSafe(entry.subject)}`
      : terminalSafe(entry.label);
  const body =
    pad(` ${label}`, Math.max(width - badge.length - 3, 1)) +
    " " +
    (done ? style.green : style.dim) +
    badge +
    style.reset;
  return selected
    ? (pane === "commits" ? style.inverse : style.bold) + pad(body, width) + style.reset
    : body;
};

export interface RenderFileLineOptions {
  selected: boolean;
  pane: Pane;
  width: number;
}

export const renderFileLine = (file: FileView, options: RenderFileLineOptions): string => {
  const { selected, pane, width } = options;
  const mark = file.reviewed ? `${style.green}✓${style.reset}` : " ";
  const letter = `${STATUS_COLOR[file.status] ?? ""}${STATUS_LETTER[file.status] ?? "M"}${style.reset}`;
  const name = truncateLeft(terminalSafe(file.path), Math.max(width - 6, 10));
  const body = ` ${mark} ${letter} ${file.reviewed ? style.dim : ""}${name}${style.reset}`;
  return selected
    ? (pane === "files" ? style.inverse : style.bold) + pad(body, width) + style.reset
    : body;
};

export interface RenderHeaderFields {
  repo: string;
  pr: {
    number: number;
    title: string;
    headRefName: string;
    baseRefName: string;
  };
  summary: Pick<ReviewSummary, "reviewed" | "total">;
}

export const renderHeader = (fields: RenderHeaderFields, columns: number): string => {
  const title = ` ${terminalSafe(fields.repo)}#${fields.pr.number} ${terminalSafe(fields.pr.title)}`;
  const subtitle = ` ${fields.summary.reviewed}/${fields.summary.total} files reviewed at head · ${terminalSafe(fields.pr.headRefName)} → ${terminalSafe(fields.pr.baseRefName)}`;
  return (
    style.inverse +
    pad(title, columns) +
    style.reset +
    "\n" +
    style.dim +
    pad(subtitle, columns) +
    style.reset +
    "\n"
  );
};

export const renderStatus = (message: string, columns: number): string =>
  style.dim + pad(` ${terminalSafe(message)}`, columns) + style.reset;

/** Options for launching the full-screen TUI. */
export interface RunTuiOptions {
  target?: string;
  viewer?: string;
  context?: GitHubContext;
  github?: GitHub;
  connectivity?: Connectivity;
}

/** Minimal shape of the readline 'keypress' event's key argument that this file relies on. */
interface KeypressKey {
  name?: string;
  ctrl?: boolean;
  meta?: boolean;
  shift?: boolean;
}

/**
 * A review write on a PR another purr window owns (spec §2.5): sent to that
 * window's server, then the state file it saved is read back into this
 * read-only session, so what the TUI draws next includes it.
 */
export const writeThroughOwner = async (
  session: review.Session,
  client: OwnerClient,
  commit: string | null,
  paths: string[],
  reviewed: boolean,
): Promise<ReviewedBulkResult> => {
  const answer = await client.setReviewed(
    commit ?? undefined,
    paths,
    reviewed,
    commit ?? session.head,
  );
  Object.assign(
    session.state,
    store.load(session.repo, session.pr.number, session.account?.host().host),
  );
  return answer;
};

/**
 * Formats a commit entry's badge and done state for the TUI rail.
 */
export const commitBadge = (entry: CommitView): { badge: string; done: boolean } => ({
  badge: `${entry.reviewedCount}/${entry.fileCount}`,
  done: entry.reviewedCount === entry.fileCount && entry.fileCount > 0,
});

/**
 * Loads the current whitespace mode from disk and returns the updated summary
 * and commit views for the TUI's redraw.
 */
export const redrawState = async (
  session: review.Session,
): Promise<{
  summary: ReviewSummary;
  commits: CommitView[];
  mode: WhitespaceMode;
  headFiles: FileView[];
}> => {
  loadWhitespaceMode();
  const mode = currentWhitespaceMode();
  const summary = await review.summary(session, mode);
  const commits = await review.commitViews(session, mode);
  const headFiles = await review.headView(session, mode);
  return { summary, commits, mode, headFiles };
};

/**
 * Executes a safe redraw step: reloads state, catches any error and forwards
 * it to onError so unhandled rejections never crash the process.
 */
export const applyRedraw = async (
  session: review.Session,
  onState: (state: {
    summary: ReviewSummary;
    commits: CommitView[];
    mode: WhitespaceMode;
    headFiles: FileView[];
  }) => void,
  onError: (msg: string) => void,
): Promise<void> => {
  try {
    const state = await redrawState(session);
    onState(state);
  } catch (error: unknown) {
    onError(error instanceof Error ? error.message : String(error));
  }
};

export const runTui = async ({
  target,
  viewer: requestedViewer,
  context,
  github: explicitGithub,
  connectivity: explicitConnectivity,
}: RunTuiOptions): Promise<void> => {
  loadWhitespaceMode();
  const initialMode = currentWhitespaceMode();
  // This process's own owner registry: released on quit, so the owner file
  // goes with it (spec §2.5).
  const owners = createPrOwners();
  const github = explicitGithub ?? context?.github;
  const connectivity = explicitConnectivity ?? context?.connectivity;
  if (!github || !connectivity) throw new Error("runTui requires github and connectivity");
  const tuiScope = context?.scope ? context.scope : createDisposerScope();
  const tuiScopeDeps = createScopeDeps({
    connectivity,
    account: github.account,
    scope: tuiScope,
  });
  const reviewDeps: review.ReviewDeps = {
    github,
    connectivity,
    scope: tuiScope,
    scopeDeps: tuiScopeDeps,
    // The terminal UI acts as the one signed-in identity: no "you" set.
    youLogins: () => undefined,
  };
  const session = await review.openSession(target, owners, reviewDeps);
  const [owner = "", repo = ""] = session.repo.toLowerCase().split("/");
  // A PR another window owns: written through it, and leased there while shown.
  const remote = session.ledger.readOnly
    ? await ownerClient(readOwner(session.repo, session.pr.number), {
        owner,
        repo,
        number: session.pr.number,
      }).catch((error: unknown) => (error instanceof Error ? error : new Error(String(error))))
    : null;
  const stopLease = remote && !(remote instanceof Error) ? remote.lease() : null;
  let commits = await review.commitViews(session, initialMode);
  let viewer = await resolveViewer(requestedViewer);
  // What the screen draws from, read up front and after every write: drawing
  // itself never waits on git.
  let headFiles: FileView[] = await review.headView(session, initialMode);
  let summary: ReviewSummary = await review.summary(session, initialMode);

  const scopes: Scope[] = [{ oid: null, label: "All changes (cumulative)" }, ...commits];
  let scopeIndex = 0;
  let fileIndex = 0;
  let pane: Pane = "files";
  let message = `viewer: ${viewer} — press ? for keys`;

  const scope = (): Scope => {
    const current = scopes[scopeIndex];
    if (!current) throw new Error(`scope index ${scopeIndex} out of range`);
    return current;
  };
  const files = (): FileView[] => {
    const current = scope();
    return current.oid ? current.files : headFiles;
  };
  let fileCache: FileView[] = files();

  const refreshFiles = (): void => {
    fileCache = files();
    fileIndex = Math.min(fileIndex, Math.max(fileCache.length - 1, 0));
  };

  const draw = (): void => {
    // Some terminals (and pty wrappers) report no size until the first resize.
    const rows = process.stdout.rows || 24;
    const columns = process.stdout.columns || 80;
    const left = Math.min(42, Math.floor(columns * 0.42));
    const right = columns - left - 1;
    const bodyRows = rows - 4;
    const out = [`${ESC}H${ESC}2J`];

    out.push(renderHeader({ repo: session.repo, pr: session.pr, summary }, columns));

    const commitLines = scopes.map((entry, index) =>
      renderCommitLine(entry, {
        selected: index === scopeIndex,
        pane,
        width: left,
        summary,
      }),
    );

    const fileLines = fileCache.map((file, index) =>
      renderFileLine(file, {
        selected: index === fileIndex,
        pane,
        width: right,
      }),
    );

    const commitScroll = Math.max(0, scopeIndex - bodyRows + 2);
    const fileScroll = Math.max(0, fileIndex - bodyRows + 2);
    for (let row = 0; row < bodyRows; row += 1) {
      const leftCell = pad(commitLines[row + commitScroll] ?? "", left);
      const rightCell = pad(fileLines[row + fileScroll] ?? "", right);
      out.push(`${leftCell}${style.dim}│${style.reset}${rightCell}\n`);
    }

    out.push(renderStatus(message, columns));
    process.stdout.write(out.join(""));
  };

  const openDiff = async (): Promise<void> => {
    const file = fileCache[fileIndex];
    if (!file) return;
    const s = scope();
    const rawScope = s.oid ? { kind: "commit" as const, oid: s.oid } : { kind: "head" as const };
    await ensureScope(session, rawScope, tuiScopeDeps);
    const { left: base, right: head } = await resolvedScope(session, rawScope, tuiScopeDeps);
    const range = [base, head];
    const diff = await git.rawDiffOrNull({
      base,
      head,
      paths: [file.oldPath ?? file.path, file.path],
      context: 3,
      dir: session.dir,
    });
    if (diff === null) {
      message = "failed to read diff";
      return;
    }
    if (!diff.trim()) {
      message = "no textual diff (binary or empty)";
      return;
    }
    // The terminal belongs to the viewer until it exits: this process stops
    // reading stdin (a paused stream leaves the keys to the pager), and gets
    // the terminal back even when the viewer fails.
    process.stdout.write(ALT_OFF + SHOW_CURSOR);
    process.stdin.setRawMode(false);
    process.stdin.pause();
    try {
      await requireViewer(viewer).run(diff, { range, path: file.path });
    } finally {
      process.stdin.setRawMode(true);
      process.stdin.resume();
      process.stdout.write(ALT_ON + HIDE_CURSOR);
    }
    message = `viewed ${file.path} in ${viewer}`;
  };

  /**
   * Checks or unchecks `paths` in the current scope through the one review
   * write path, then patches every commit view the write reports.
   */
  const writeReviewed = async (paths: string[], reviewed: boolean): Promise<void> => {
    const oid = scope().oid;
    if (remote instanceof Error) {
      throw new Error(`${remote.message} Nothing was saved; restart the TUI once it closes.`);
    }
    loadWhitespaceMode();
    const mode = currentWhitespaceMode();
    const response = remote
      ? await writeThroughOwner(session, remote, oid, paths, reviewed)
      : (
          await applyReviewWrite(session, {
            scope: oid ?? HEAD_SCOPE,
            expectedHead: oid ?? session.head,
            changes: [],
            files: paths.map((path) => ({ path, reviewed })),
            mode,
          })
        ).response;
    for (const view of response.views) {
      const entry = commits.find((c) => c.oid === view.scope);
      const candidate = entry?.files.find((f) => f.path === view.path);
      if (candidate) {
        candidate.reviewed = view.reviewed;
        candidate.coverage = view.coverage;
      }
    }
    // Recounts locally after a write while fileCount comes from the server,
    // which is correct because a file with nothing to review never reads reviewed.
    for (const entry of commits) {
      entry.reviewedCount = entry.files.filter((candidate) => candidate.reviewed).length;
    }
    headFiles = await review.headView(session, mode);
    summary = await review.summary(session, mode);
    refreshFiles();
  };

  const toggleReviewed = async (): Promise<void> => {
    const file = fileCache[fileIndex];
    if (!file) return;
    const reviewed = !file.reviewed;
    await writeReviewed([file.path], reviewed);
    if (reviewed && fileIndex < fileCache.length - 1) fileIndex += 1;
  };

  const markAll = async (): Promise<void> => {
    const count = fileCache.length;
    if (count === 0) return;
    await writeReviewed(
      fileCache.map((file) => file.path),
      true,
    );
    message = `marked ${count} file(s) reviewed`;
  };

  const cycleViewer = async (): Promise<void> => {
    const available = await availableViewers();
    viewer = available[(available.indexOf(viewer) + 1) % available.length] ?? viewer;
    message = `viewer: ${viewer} (${requireViewer(viewer).label})`;
  };

  const quit = (): void => {
    stopLease?.();
    process.stdout.write(ALT_OFF + SHOW_CURSOR);
    process.stdin.setRawMode(false);
    process.stdin.pause();
    console.log(`${summary.reviewed}/${summary.total} files reviewed at head.`);
    console.log(`Run "purr sync ${session.pr.number}" to push viewed state to GitHub.`);
  };

  const HELP = [
    "j/k move · tab switch pane · ]/[ commit · enter open diff",
    "r toggle reviewed · a mark all · V cycle viewer · s sync · q quit",
  ].join("   ");

  const redraw = async (): Promise<void> => {
    await applyRedraw(
      session,
      (state) => {
        summary = state.summary;
        commits = state.commits;
        headFiles = state.headFiles;
        scopes.length = 0;
        scopes.push({ oid: null, label: "All changes (cumulative)" }, ...commits);
        refreshFiles();
      },
      (err) => {
        message = err;
      },
    );
    draw();
  };

  /**
   * One action at a time: while an action awaits (a write, a sync, a viewer),
   * keys are ignored, so two never interleave and nothing redraws over a
   * viewer that owns the terminal.
   */
  let busy = false;
  const act = (action: () => Promise<void>): void => {
    busy = true;
    void action()
      .catch((error: unknown) => {
        message = error instanceof Error ? error.message : String(error);
      })
      .finally(() => {
        busy = false;
        void redraw();
      });
  };

  const onKey = (_char: string, key: KeypressKey): void => {
    const name = key?.name;
    if (key?.ctrl && name === "c") {
      quit();
      void owners.closeAll().finally(() => process.exit(0));
    }
    if (busy) return;
    switch (name) {
      case "q":
        quit();
        void owners.closeAll().finally(() => process.exit(0));
        break;
      case "j":
      case "down":
        if (pane === "files") fileIndex = Math.min(fileIndex + 1, fileCache.length - 1);
        else {
          scopeIndex = Math.min(scopeIndex + 1, scopes.length - 1);
          fileIndex = 0;
          refreshFiles();
        }
        break;
      case "k":
      case "up":
        if (pane === "files") fileIndex = Math.max(fileIndex - 1, 0);
        else {
          scopeIndex = Math.max(scopeIndex - 1, 0);
          fileIndex = 0;
          refreshFiles();
        }
        break;
      case "tab":
        pane = pane === "files" ? "commits" : "files";
        break;
      case "right":
        pane = "files";
        break;
      case "left":
        pane = "commits";
        break;
      case "return":
      case "space":
        act(openDiff);
        return;
      case "r":
        act(toggleReviewed);
        return;
      case "a":
        act(markAll);
        return;
      case "s":
        loadWhitespaceMode();
        message = "syncing…";
        act(async () => {
          const result = await review.syncViewed(session, reviewDeps);
          message = `synced ${result.pushed} change(s) of ${result.total} files`;
        });
        break;
      case "V":
        act(cycleViewer);
        return;
      case "?":
        message = HELP;
        break;
      default:
        if (key?.shift && name === "v") {
          act(cycleViewer);
          return;
        } else if (_char === "]") {
          scopeIndex = Math.min(scopeIndex + 1, scopes.length - 1);
          fileIndex = 0;
          refreshFiles();
        } else if (_char === "[") {
          scopeIndex = Math.max(scopeIndex - 1, 0);
          fileIndex = 0;
          refreshFiles();
        } else if (_char === "?") {
          message = HELP;
        }
    }
    void redraw();
  };

  emitKeypressEvents(process.stdin);
  if (!process.stdin.isTTY) throw new Error("the TUI needs an interactive terminal");
  process.stdin.setRawMode(true);
  process.stdin.resume();
  process.stdout.write(ALT_ON + HIDE_CURSOR);
  process.stdin.on("keypress", onKey);
  process.stdout.on("resize", () => {
    if (!busy) void redraw();
  });
  process.on("exit", () => process.stdout.write(ALT_OFF + SHOW_CURSOR));
  await redraw();
};

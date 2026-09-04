// The imperative flows of the app: every server mutation, plus the selection
// logic that ties them together. Ported behavior-for-behavior from the
// pre-React app; server data lives in the react-query cache and UI state in
// the zustand store, so these are plain functions rather than hooks.

import type {
  CommentsPayload,
  DraftsResult,
  FileView,
  OpenPrResult,
  PrRefPayload,
  ReviewedBulkResult,
  ReviewedResult,
  SessionPayload,
  Side,
  SubmitEvent,
  SubmitResult,
  SyncStatusPayload,
} from "@purr/api-types";

import { api, post } from "./api.ts";
import { nextContext } from "./lib/diff.ts";
import { filesInScope, visibleFiles } from "./lib/files.ts";
import { ancestorDirKeys, buildTree, visibleFilesInTree } from "./lib/tree.ts";
import { commentsKey, fetchComments, prPath, sessionKey } from "./queries.ts";
import { queryClient } from "./queryClient.ts";
import { setHideWhitespace, setView, toast, useUi } from "./store.ts";

/** Every action here mutates the PR the store points at; none run without one. */
const activePr = (): PrRefPayload => {
  const pr = useUi.getState().pr;
  if (!pr) throw new Error("no PR open");
  return pr;
};

const prUrl = (tail: string): string => `${prPath(activePr())}${tail}`;

const getSession = (): SessionPayload | undefined => {
  const pr = useUi.getState().pr;
  return pr ? queryClient.getQueryData(sessionKey(pr)) : undefined;
};

const setSession = (session: SessionPayload): void => {
  queryClient.setQueryData(sessionKey(activePr()), session);
};

const setComments = (comments: CommentsPayload): void => {
  queryClient.setQueryData(commentsKey(activePr()), comments);
};

const scopeFiles = (): FileView[] => {
  const session = getSession();
  return session ? filesInScope(session, useUi.getState().scope) : [];
};

const currentVisible = (): FileView[] => {
  const { filter, hideReviewed } = useUi.getState();
  return visibleFiles(scopeFiles(), filter, hideReviewed);
};

/**
 * The order j/k should traverse: tree mode skips files inside a collapsed directory (they
 * aren't visible); flat mode is unchanged. Filtering ignores collapse state in both — same
 * as the tree pane's rendering, so navigation always matches what's on screen.
 */
const orderedVisible = (): FileView[] => {
  const { treeView, collapsedDirs, filter } = useUi.getState();
  const files = currentVisible();
  if (!treeView) return files;
  return visibleFilesInTree(buildTree(files), collapsedDirs, filter !== "");
};

/**
 * Expands whichever ancestor directories are collapsed so `path` is visible in tree mode.
 * Every place that sets `path` — click, j/k landing, deep-link boot, auto-advance, scope
 * changes, refresh — must call this too, or a collapsed dir can end up holding the
 * selection with nothing rendered for it. Cheap, and a no-op in flat mode or when nothing
 * needs opening.
 */
export const expandAncestors = (path: string): void => {
  const keys = ancestorDirKeys(buildTree(currentVisible()), path);
  if (!keys || keys.length === 0) return;
  useUi.setState((state) => {
    if (!keys.some((key) => state.collapsedDirs.has(key))) return state;
    const next = new Set(state.collapsedDirs);
    keys.forEach((key) => next.delete(key));
    return { collapsedDirs: next };
  });
};

const fileEntry = (path: string | null): FileView | null =>
  scopeFiles().find((file) => file.path === path) ?? null;

const currentCommit = (): string | undefined => {
  const { scope } = useUi.getState();
  return scope === "head" ? undefined : scope;
};

/* ------------------------------------------------------------- selection */

/** Navigates into a PR: the top-level route change, resetting per-PR UI state. */
export const openPr = (ref: PrRefPayload): void => {
  useUi.setState({
    pr: ref,
    scope: "head",
    path: null,
    filter: "",
    focusLine: null,
    composer: null,
    replyTo: null,
    drawerOpen: false,
    selectorOpen: false,
    booted: false,
    collapsedDirs: new Set(),
  });
};

/**
 * Opens a PR from free text the selector couldn't match — `owner/repo#42`, a
 * PR URL, or a bare number (which only the server can scope, to gh's resolved
 * base repo). The response carries the opened session, so it seeds the cache.
 */
export const openPrFromText = async (text: string): Promise<void> => {
  const result = await post<OpenPrResult>("/api/pr/open", { ref: text });
  queryClient.setQueryData(sessionKey(result.ref), result.session);
  openPr(result.ref);
};

export const selectFile = (path: string | null): void => {
  useUi.setState({ path, focusLine: null, composer: null });
  if (path) expandAncestors(path);
};

export const selectScope = (scope: string): void => {
  useUi.setState({ scope, composer: null });
  if (scope === "overview") {
    useUi.setState({ path: null });
    return;
  }
  const files = currentVisible();
  const path = files.find((file) => !file.reviewed)?.path ?? files[0]?.path ?? null;
  useUi.setState({ path });
  if (path) expandAncestors(path);
};

export const moveFile = (delta: number): void => {
  const files = orderedVisible();
  const index = files.findIndex((file) => file.path === useUi.getState().path);
  const next = files[Math.min(Math.max(index + delta, 0), files.length - 1)];
  if (next) selectFile(next.path);
};

export const moveCommit = (delta: number): void => {
  const session = getSession();
  if (!session) return;
  const scopes = ["overview", "head", ...session.commits.map((commit) => commit.oid)];
  const index = scopes.indexOf(useUi.getState().scope);
  const next = scopes[Math.min(Math.max(index + delta, 0), scopes.length - 1)];
  if (next) selectScope(next);
};

/* -------------------------------------------------------------- reviewed */

/** How long to wait after kicking off an implicit Viewed push before checking whether it failed. */
const SYNC_STATUS_CHECK_DELAY_MS = 1500;

/**
 * After the server kicks off an implicit push of the given paths to
 * GitHub's Viewed state (see `pushImplicitViewed` in `src/server.ts`), waits
 * a beat and checks whether any of them ended up failed — success is quiet
 * (implicit means quiet), but a failure gets a toast. The status URL is
 * captured by the caller before scheduling, since the active PR can change
 * before this fires.
 */
const checkSyncStatus = (statusUrl: string, paths: string[]): void => {
  if (paths.length === 0) return;
  setTimeout(() => {
    api<SyncStatusPayload>(statusUrl)
      .then((status) => {
        if (paths.some((path) => status.failed.includes(path))) {
          toast("Couldn't sync viewed state to GitHub — will retry");
        }
      })
      .catch(() => {});
  }, SYNC_STATUS_CHECK_DELAY_MS);
};

export const setReviewed = async (
  path: string,
  reviewed: boolean,
  { advance = false }: { advance?: boolean } = {},
): Promise<void> => {
  const before = orderedVisible().map((file) => file.path);
  const syncStatusUrl = prUrl("/sync-status");
  const result = await post<ReviewedResult>(prUrl("/reviewed"), {
    path,
    commit: currentCommit(),
    reviewed,
  });
  const session = structuredClone(getSession()!);
  session.summary = result.summary;
  // The verdict is per blob, so every view showing that same blob flips with it.
  const applyTo = (entry: FileView): void => {
    if (entry.path === path && entry.blob === result.blob) entry.reviewed = reviewed;
  };
  session.headFiles.forEach(applyTo);
  for (const commit of session.commits) {
    commit.files.forEach(applyTo);
    commit.reviewedCount = commit.files.filter((entry) => entry.reviewed).length;
  }
  setSession(session);
  if (advance && reviewed) {
    const remaining = orderedVisible();
    const next =
      remaining.find(
        (entry) => !entry.reviewed && before.indexOf(entry.path) > before.indexOf(path),
      ) ?? remaining.find((entry) => !entry.reviewed);
    if (next) selectFile(next.path);
  }
  if (result.headChanged) checkSyncStatus(syncStatusUrl, [path]);
};

export const toggleReviewed = (): void => {
  const { path } = useUi.getState();
  if (path) void setReviewed(path, !fileEntry(path)?.reviewed, { advance: true });
};

export const markAllInScope = async (): Promise<void> => {
  const paths = scopeFiles().map((file) => file.path);
  const syncStatusUrl = prUrl("/sync-status");
  const result = await post<ReviewedBulkResult>(prUrl("/reviewed/bulk"), {
    paths,
    commit: currentCommit(),
    reviewed: true,
  });
  setSession(await api<SessionPayload>(prUrl("/session")));
  toast(`Marked ${paths.length} file(s) reviewed`);
  checkSyncStatus(syncStatusUrl, result.syncPaths);
};

/* ---------------------------------------------------------------- drafts */

export const addDraft = async ({
  side,
  line,
  body,
}: {
  side: Side;
  line: number;
  body: string;
}): Promise<void> => {
  const { drafts } = await post<DraftsResult>(prUrl("/drafts"), {
    path: useUi.getState().path,
    side,
    line,
    body,
  });
  const session = getSession();
  if (session) setSession({ ...session, drafts });
  useUi.setState({ composer: null });
};

export const deleteDraft = async (id: string): Promise<void> => {
  const { drafts } = await post<DraftsResult>(prUrl("/drafts/delete"), { id });
  const session = getSession();
  if (session) setSession({ ...session, drafts });
};

export const reply = async (commentId: number, body: string): Promise<void> => {
  // Replies post immediately; GitHub has no draft state for them.
  await post(prUrl("/reply"), { commentId, body });
  setComments(await fetchComments(activePr()));
  useUi.setState({ replyTo: null });
  toast("Reply posted");
};

/* ------------------------------------------------------------ whole-PR ops */

export const refresh = async (): Promise<void> => {
  toast("Refreshing…");
  setSession(await post<SessionPayload>(prUrl("/refresh")));
  // A comments failure keeps the previously loaded comments and is reported,
  // never silently swapped for an empty list.
  let commentsError: Error | null = null;
  try {
    setComments(await fetchComments(activePr()));
  } catch (error) {
    commentsError = error instanceof Error ? error : new Error(String(error));
  }
  const { path: currentPath } = useUi.getState();
  const path = fileEntry(currentPath) ? currentPath : (currentVisible()[0]?.path ?? null);
  if (path !== currentPath) useUi.setState({ path });
  if (path) expandAncestors(path);
  await queryClient.invalidateQueries({ queryKey: ["diff"] });
  toast(commentsError ? `Refresh failed: ${commentsError.message}` : "Up to date");
};

export const setReviewBody = async (body: string): Promise<void> => {
  await post(prUrl("/review-body"), { body });
  const session = getSession();
  if (session) setSession({ ...session, reviewBody: body });
};

export const submitReview = async (event: SubmitEvent, body: string): Promise<void> => {
  try {
    const result = await post<SubmitResult>(prUrl("/submit"), { event, body });
    toast(`Review submitted (${result.state?.toLowerCase() ?? "ok"})`);
    useUi.setState({ drawerOpen: false });
    setSession(await api<SessionPayload>(prUrl("/session")));
    setComments(await fetchComments(activePr()));
  } catch (error) {
    toast(`Submit failed: ${error instanceof Error ? error.message : String(error)}`);
  }
};

/* --------------------------------------------------------------- view ops */

export const cycleContext = (): void => {
  useUi.setState((state) => ({ context: nextContext(state.context) }));
};

export const toggleView = (): void => {
  setView(useUi.getState().view === "unified" ? "split" : "unified");
};

export const toggleWhitespace = (): void => {
  setHideWhitespace(!useUi.getState().hideWhitespace);
};

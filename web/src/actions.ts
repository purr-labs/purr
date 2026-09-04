// The imperative flows of the app: every server mutation, plus the selection
// logic that ties them together. Ported behavior-for-behavior from the
// pre-React app; server data lives in the react-query cache and UI state in
// the zustand store, so these are plain functions rather than hooks.

import type {
  CommentsPayload,
  DraftsResult,
  FileView,
  ReviewedResult,
  SessionPayload,
  Side,
  SubmitEvent,
  SubmitResult,
  SyncViewedResult,
} from "@purr/api-types";

import { api, post } from "./api.ts";
import { nextContext } from "./lib/diff.ts";
import { filesInScope, visibleFiles } from "./lib/files.ts";
import { commentsKey, fetchComments, sessionKey } from "./queries.ts";
import { queryClient } from "./queryClient.ts";
import { setView, toast, useUi } from "./store.ts";

const getSession = (): SessionPayload | undefined => queryClient.getQueryData(sessionKey);

const setSession = (session: SessionPayload): void => {
  queryClient.setQueryData(sessionKey, session);
};

const setComments = (comments: CommentsPayload): void => {
  queryClient.setQueryData(commentsKey, comments);
};

const scopeFiles = (): FileView[] => {
  const session = getSession();
  return session ? filesInScope(session, useUi.getState().scope) : [];
};

const currentVisible = (): FileView[] => {
  const { filter, hideReviewed } = useUi.getState();
  return visibleFiles(scopeFiles(), filter, hideReviewed);
};

const fileEntry = (path: string | null): FileView | null =>
  scopeFiles().find((file) => file.path === path) ?? null;

const currentCommit = (): string | undefined => {
  const { scope } = useUi.getState();
  return scope === "head" ? undefined : scope;
};

/* ------------------------------------------------------------- selection */

export const selectFile = (path: string | null): void => {
  useUi.setState({ path, focusLine: null, composer: null });
};

export const selectScope = (scope: string): void => {
  useUi.setState({ scope, composer: null });
  if (scope === "overview") {
    useUi.setState({ path: null });
    return;
  }
  const files = currentVisible();
  useUi.setState({ path: files.find((file) => !file.reviewed)?.path ?? files[0]?.path ?? null });
};

export const moveFile = (delta: number): void => {
  const files = currentVisible();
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

export const setReviewed = async (
  path: string,
  reviewed: boolean,
  { advance = false }: { advance?: boolean } = {},
): Promise<void> => {
  const before = currentVisible().map((file) => file.path);
  const result = await post<ReviewedResult>("/api/reviewed", {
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
    const remaining = currentVisible();
    const next =
      remaining.find(
        (entry) => !entry.reviewed && before.indexOf(entry.path) > before.indexOf(path),
      ) ?? remaining.find((entry) => !entry.reviewed);
    if (next) selectFile(next.path);
  }
};

export const toggleReviewed = (): void => {
  const { path } = useUi.getState();
  if (path) void setReviewed(path, !fileEntry(path)?.reviewed, { advance: true });
};

export const markAllInScope = async (): Promise<void> => {
  const paths = scopeFiles().map((file) => file.path);
  await post("/api/reviewed/bulk", { paths, commit: currentCommit(), reviewed: true });
  setSession(await api<SessionPayload>("/api/session"));
  toast(`Marked ${paths.length} file(s) reviewed`);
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
  const { drafts } = await post<DraftsResult>("/api/drafts", {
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
  const { drafts } = await post<DraftsResult>("/api/drafts/delete", { id });
  const session = getSession();
  if (session) setSession({ ...session, drafts });
};

export const reply = async (commentId: number, body: string): Promise<void> => {
  // Replies post immediately; GitHub has no draft state for them.
  await post("/api/reply", { commentId, body });
  setComments(await fetchComments());
  useUi.setState({ replyTo: null });
  toast("Reply posted");
};

/* ------------------------------------------------------------ whole-PR ops */

export const syncViewed = async (): Promise<void> => {
  toast("Syncing…");
  const result = await post<SyncViewedResult>("/api/sync");
  toast(`Synced ${result.pushed} change(s) of ${result.total} files`);
};

export const refresh = async (): Promise<void> => {
  toast("Refreshing…");
  setSession(await post<SessionPayload>("/api/refresh"));
  // A comments failure keeps the previously loaded comments and is reported,
  // never silently swapped for an empty list.
  let commentsError: Error | null = null;
  try {
    setComments(await fetchComments());
  } catch (error) {
    commentsError = error instanceof Error ? error : new Error(String(error));
  }
  const { path } = useUi.getState();
  if (!fileEntry(path)) {
    useUi.setState({ path: currentVisible()[0]?.path ?? null });
  }
  await queryClient.invalidateQueries({ queryKey: ["diff"] });
  toast(commentsError ? `Refresh failed: ${commentsError.message}` : "Up to date");
};

export const setReviewBody = async (body: string): Promise<void> => {
  await post("/api/review-body", { body });
  const session = getSession();
  if (session) setSession({ ...session, reviewBody: body });
};

export const submitReview = async (event: SubmitEvent, body: string): Promise<void> => {
  try {
    const result = await post<SubmitResult>("/api/submit", { event, body });
    toast(`Review submitted (${result.state?.toLowerCase() ?? "ok"})`);
    useUi.setState({ drawerOpen: false });
    setSession(await api<SessionPayload>("/api/session"));
    setComments(await fetchComments());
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

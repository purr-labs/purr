// A diff side's syntax highlighting, from the server (GET …/highlight): one
// HTML string per blob line. The server owns blob identity: each side is the
// blob oid the diff response names (`DiffFile.oldBlob` / `newBlob`), fetched
// by the rev that same response names for it (`DiffResponse.revs`) and its
// path, and a payload is used only when it answers for that very blob.
// Context, whitespace and view changes never refetch it.
// Rows render escaped text until it arrives; the swap changes colour only,
// never height.
import type { DiffFile, DiffResponse, HighlightPayload } from "@purr/api-types";
import { escapeHtml, escapeHtmlWithSwatches, languageFor } from "@purr/highlight";
import {
  useQuery,
  useQueryClient,
  type NotifyOnChangeProps,
  type UseQueryOptions,
} from "@tanstack/react-query";
import { useCallback, useContext, useDeferredValue, useMemo } from "react";

import {
  extractSessionContext,
  highlightSides,
  prKey,
  SessionContext,
  type HighlightSide,
} from "../queries.ts";
import {
  highlightDisabledQuery,
  highlightQuery,
  repoHighlightQuery,
  type HighlightRequestPriority,
} from "../queries/highlight.ts";
import type { QueryDef } from "../queries/define.ts";
import { holdAnswer } from "../queries/hold.ts";
import { useUi } from "../store.ts";
import { fileInScope } from "./files.ts";
import type { SessionWithRanges } from "./scope.ts";
import { isPrRepo } from "./prRef.ts";
import { useCodeReadScope } from "./readScope.tsx";

const NONE: readonly string[] | null = null;
const HIGHLIGHT_NOTIFY_PROPS: NotifyOnChangeProps = ["data"];
const NO_NOTIFY_PROPS: NotifyOnChangeProps = [];
const DISABLED_HIGHLIGHT_OPTIONS = {
  ...highlightDisabledQuery(),
  subscribed: false,
  notifyOnChangeProps: NO_NOTIFY_PROPS,
};

export interface HighlightRepoRef {
  /** The repo as `owner/name`, used whole. */
  repoPath: string;
  generated?: boolean;
}

/**
 * A line's HTML on one side: the server's AST-highlighted (and swatch-annotated)
 * line when loaded. When `path` is provided and maps to a tree-sitter language,
 * cold-load fallback renders plain escaped text so AST-excluded `#` tokens
 * (`#bed` selectors, `this.#f0a`, `href="#10b981"`, `#f0a` comments) never
 * flash a swatch and shift horizontal layout before server highlighting lands;
 * plain-text files (`.txt`, unknown extensions) get client-side swatches.
 */
export const lineHtml = (
  lines: readonly string[] | null,
  number: number | null,
  text: string,
  path?: string | null,
): string => {
  const serverLine = number !== null ? lines?.[number - 1] : undefined;
  if (serverLine !== undefined) return serverLine;
  if (path && languageFor(path) !== null) return escapeHtml(text);
  return escapeHtmlWithSwatches(text);
};

export type BlobHighlightQuery =
  | ReturnType<typeof highlightQuery>
  | ReturnType<typeof repoHighlightQuery>;

/**
 * Which route answers for a side where the caller is: the open PR's own when `repo` is its repo
 * (and no commit tab is in front of it), else `repo`'s at the reading scope. Null when neither can.
 */
export const useSideRoute = () => {
  const scope = useCodeReadScope();
  const pr = useUi((state) => state.pr);
  const activeCommit = useUi((state) => state.activeCommit);
  const inCommitTab = activeCommit !== null;
  return useCallback(
    (side: HighlightSide, repo?: HighlightRepoRef | null) => {
      if (side.rev === "" || side.path === "") return null;
      if (!inCommitTab && pr !== null && (!repo || isPrRepo(pr, repo.repoPath))) return { pr };
      if (!repo || repo.repoPath === "") return null;
      return { pr: null, scope, repoPath: repo.repoPath };
    },
    [inCommitTab, pr?.locator, scope],
  );
};

/** Which query answers a side's highlighting where the caller is. */
export const useHighlightRoute = (): ((
  side: HighlightSide,
  repo?: HighlightRepoRef | null,
  priority?: HighlightRequestPriority,
) => BlobHighlightQuery | null) => {
  const routeOf = useSideRoute();
  return useCallback(
    (side, repo, priority) => {
      const route = routeOf(side, repo);
      if (!route) return null;
      const { blob, rev, path } = side;
      return route.pr
        ? highlightQuery(route.pr, blob, rev, path, priority)
        : repoHighlightQuery(route.scope, route.repoPath, blob, rev, path, priority);
    },
    [routeOf],
  );
};

/**
 * Fetches a side's highlighting into the cache `useBlobHighlight` reads, before
 * it is shown, and holds it until the returned release (see `holdAnswer`).
 */
export const usePreloadBlobHighlight = (): ((
  side: HighlightSide,
  repo?: HighlightRepoRef | null,
) => (() => void) | null) => {
  const queryClient = useQueryClient();
  const queryFor = useHighlightRoute();
  return useCallback(
    (side, repo) => {
      const def = queryFor(side, repo, "background");
      // oxlint-disable-next-line typescript/no-unsafe-type-assertion
      return def && holdAnswer(queryClient, def as QueryDef<HighlightPayload>);
    },
    [queryClient, queryFor],
  );
};

/**
 * `value`, a render late when it arrives for the same `targetKey`. The query store notifies
 * synchronously, and the swap re-renders every mounted row of the file (and re-parses each changed
 * cell's HTML). Mid-scroll, that blocking render landed in the frame of the chunk mount that
 * fetched it. Deferred, the rows re-render in a transition instead: in interruptible slices, after
 * the render that received the data. A mount with the data already cached still gets it on its
 * first render.
 *
 * Only the arrival for the SAME target is deferred: a different target (another file, another
 * scope or revision) takes its own value at once, because a deferred one would hand the new rows
 * the previous target's.
 */
export const useDeferredArrival = <T>(targetKey: string, value: T): T => {
  const current = useMemo(() => ({ targetKey, value }), [targetKey, value]);
  const deferred = useDeferredValue(current);
  return deferred.targetKey === targetKey ? deferred.value : value;
};

export const useBlobHighlight = (
  side: HighlightSide | null,
  repo?: HighlightRepoRef | null,
  requestOptions?: { priority?: HighlightRequestPriority },
): readonly string[] | null => {
  const queryFor = useHighlightRoute();
  const priority = requestOptions?.priority;
  const def = useMemo(
    () => (side ? queryFor(side, repo, priority) : null),
    [queryFor, repo?.repoPath, side?.blob, side?.rev, side?.path, priority],
  );
  const enabled = def !== null;
  const options = useMemo(
    () =>
      def
        ? { ...def, enabled: true, notifyOnChangeProps: HIGHLIGHT_NOTIFY_PROPS }
        : DISABLED_HIGHLIGHT_OPTIONS,
    [def],
  );
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion
  const query = useQuery(options as UseQueryOptions<HighlightPayload | null>);
  const targetKey = side ? `${side.blob}\0${side.rev}\0${side.path}` : "";
  const data = query.data;
  // A payload for another blob (the rev moved on before the diff did) is not
  // this side's highlighting: its lines would colour the wrong code. When the
  // side is identified by (rev, path) alone (`side.blob === ""`), any
  // HighlightPayload for that query is accepted.
  const matchesBlob =
    enabled &&
    side !== null &&
    typeof data?.blob === "string" &&
    (side.blob === "" || data.blob === side.blob);
  const lines = matchesBlob ? (data?.lines ?? NONE) : NONE;
  return useDeferredArrival(targetKey, lines);
};

/** Reads both sides' highlighting from the cache, without asking for it or hearing of its arrival. */
export const useCachedFileHighlight = (): ((
  file: Pick<DiffFile, "path" | "oldPath" | "oldBlob" | "newBlob">,
  revs: DiffResponse["revs"],
) => { left: readonly string[] | null; right: readonly string[] | null }) => {
  const queryClient = useQueryClient();
  const queryFor = useHighlightRoute();
  return useCallback(
    (file, revs) => {
      const cached = (side: HighlightSide | null): readonly string[] | null => {
        const def = side && queryFor(side);
        const data = def && queryClient.getQueryData<HighlightPayload>(def.queryKey);
        return data && data.blob === side?.blob ? data.lines : null;
      };
      const { left, right } = highlightSides(revs, file);
      return { left: cached(left), right: cached(right) };
    },
    [queryClient, queryFor],
  );
};

export interface UseFileHighlightOptions {
  /** Scope whose file list carries `generated` metadata (defaults to active UI scope). */
  scope?: string;
  /** Whether the caller renders any `del` rows from `left` (defaults to `true`). */
  needLeft?: boolean;
  /** Whether the caller renders any `add`/`context` rows from `right` (defaults to `true`). */
  needRight?: boolean;
}

/**
 * Both sides' highlighting for a rendered file, at the `revs` of the diff
 * response it came from (none outside any rows). Nothing while
 * `placeholder` (keepPreviousData is showing another context's or scope's
 * diff in this one's place), and never for a generated file.
 */
export const useFileHighlight = (
  file: DiffFile | null | undefined,
  revs: DiffResponse["revs"] | null,
  placeholder: boolean,
  sessionProp?: SessionWithRanges,
  repo?: HighlightRepoRef | null,
  options?: UseFileHighlightOptions,
): { left: readonly string[] | null; right: readonly string[] | null } => {
  const pr = useUi((state) => state.pr);
  const contextValue = useContext(SessionContext);
  const { prKey: ctxPrKey, session: ctxSession } = extractSessionContext(contextValue);
  const targetPrKey = pr ? prKey(pr) : null;
  const isMatch = Boolean(pr && ctxPrKey && ctxPrKey === targetPrKey && ctxSession);
  const session = sessionProp ?? (isMatch ? ctxSession : undefined);
  const uiScope = useUi((state) => state.scope);
  const effectiveScope = options?.scope ?? uiScope;
  const needLeft = options?.needLeft ?? true;
  const needRight = options?.needRight ?? true;
  const displayPath = file?.displayPath ?? "";
  const generated = repo
    ? Boolean(repo.generated)
    : session && file
      ? Boolean(
          (
            fileInScope(session, effectiveScope, displayPath) ??
            fileInScope(session, "head", file.path ?? displayPath)
          )?.generated,
        )
      : false;
  const canHighlight = repo ? repo.repoPath !== "" : Boolean(session);
  const sides = useMemo(
    () =>
      canHighlight && file && revs && !generated && !placeholder
        ? highlightSides(revs, file)
        : null,
    [canHighlight, file, revs, generated, placeholder],
  );
  const left = useBlobHighlight(needLeft ? (sides?.left ?? null) : null, repo);
  const right = useBlobHighlight(needRight ? (sides?.right ?? null) : null, repo);
  return useMemo(() => ({ left, right }), [left, right]);
};

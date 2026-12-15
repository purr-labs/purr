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
import { useQuery, type NotifyOnChangeProps, type UseQueryOptions } from "@tanstack/react-query";
import { useContext, useDeferredValue, useMemo } from "react";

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
import { useUi } from "../store.ts";
import { fileInScope } from "./files.ts";
import type { SessionWithRanges } from "./scope.ts";
import { isPrRepo } from "./prRef.ts";
import { commitTabScope, useReadScope } from "./readScope.tsx";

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

export const useBlobHighlight = (
  side: HighlightSide | null,
  repo?: HighlightRepoRef | null,
  requestOptions?: { priority?: HighlightRequestPriority },
): readonly string[] | null => {
  const ctxScope = useReadScope();
  const pr = useUi((state) => state.pr);
  const activeCommit = useUi((state) => state.activeCommit);
  const scope = activeCommit !== null ? commitTabScope(activeCommit) : ctxScope;
  const isPrBound = activeCommit === null && pr !== null && (!repo || isPrRepo(pr, repo.repoPath));
  const hasRepo = Boolean(repo && repo.repoPath !== "");
  const enabled = side !== null && side.rev !== "" && side.path !== "" && (isPrBound || hasRepo);
  const priority = requestOptions?.priority;
  const options = useMemo(() => {
    if (!enabled || !side) {
      return DISABLED_HIGHLIGHT_OPTIONS;
    }
    if (isPrBound && pr) {
      return {
        ...highlightQuery(pr, side.blob, side.rev, side.path, priority),
        enabled: true,
        notifyOnChangeProps: HIGHLIGHT_NOTIFY_PROPS,
      };
    }
    if (hasRepo && repo) {
      return {
        ...repoHighlightQuery(scope, repo.repoPath, side.blob, side.rev, side.path, priority),
        enabled: true,
        notifyOnChangeProps: HIGHLIGHT_NOTIFY_PROPS,
      };
    }
    return DISABLED_HIGHLIGHT_OPTIONS;
  }, [
    enabled,
    isPrBound,
    hasRepo,
    pr?.locator,
    scope,
    repo?.repoPath,
    side?.blob,
    side?.rev,
    side?.path,
    priority,
  ]);
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion
  const query = useQuery(options as UseQueryOptions<HighlightPayload | null>);
  // Deferred: the query store notifies synchronously, and the swap re-renders
  // every mounted row of the file (and re-parses each changed cell's HTML).
  // Mid-scroll, that blocking render landed in the frame of the chunk mount
  // that fetched it. Deferred, the rows re-render in a transition instead: in
  // interruptible slices, after the render that received the data. A mount
  // with the highlighting already cached still gets it on its first render.
  //
  // Only the arrival for the SAME target is deferred: a different target
  // (another file, another scope or revision) takes its own lines at once,
  // because a deferred value would hand the new rows the previous target's
  // markup.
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
  const current = useMemo(() => ({ targetKey, lines }), [targetKey, lines]);
  const deferred = useDeferredValue(current);
  return deferred.targetKey === targetKey ? deferred.lines : lines;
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

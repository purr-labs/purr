// A diff side's syntax highlighting, from the server (GET …/highlight): one
// HTML string per blob line. The server owns blob identity: each side is the
// blob oid the diff response names (`DiffFile.oldBlob` / `newBlob`), fetched
// by the rev that same response names for it (`DiffResponse.revs`) and its
// path, and a payload is used only when it answers for that very blob.
// Context, whitespace and view changes never refetch it.
// Rows render escaped text until it arrives; the swap changes colour only,
// never height.
import type { DiffFile, DiffResponse, HighlightPayload, SessionPayload } from "@purr/api-types";
import { useQuery, type NotifyOnChangeProps, type UseQueryOptions } from "@tanstack/react-query";
import { useContext, useDeferredValue, useMemo } from "react";

import {
  extractSessionContext,
  highlightDisabledQuery,
  highlightQuery,
  highlightSides,
  prKey,
  SessionContext,
  type HighlightSide,
} from "../queries.ts";
import { useUi } from "../store.ts";
import { fileInScope } from "./files.ts";

const NONE: readonly string[] | null = null;
const HIGHLIGHT_NOTIFY_PROPS: NotifyOnChangeProps = ["data"];
const NO_NOTIFY_PROPS: NotifyOnChangeProps = [];
const DISABLED_HIGHLIGHT_OPTIONS = {
  ...highlightDisabledQuery(),
  subscribed: false,
  notifyOnChangeProps: NO_NOTIFY_PROPS,
};

export const useBlobHighlight = (side: HighlightSide | null): readonly string[] | null => {
  const pr = useUi((state) => state.pr);
  const enabled = pr !== null && side !== null;
  const options = useMemo(() => {
    if (!enabled || !pr || !side) {
      return DISABLED_HIGHLIGHT_OPTIONS;
    }
    return {
      ...highlightQuery(pr, side.blob, side.rev, side.path),
      enabled: true,
      notifyOnChangeProps: HIGHLIGHT_NOTIFY_PROPS,
    };
  }, [enabled, pr?.owner, pr?.repo, pr?.number, side?.blob, side?.rev, side?.path]);
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion
  const query = useQuery(options as UseQueryOptions<HighlightPayload | null>);
  // Deferred: the query store notifies synchronously, and the swap re-renders
  // every mounted row of the file (and re-parses each changed cell's HTML).
  // Mid-scroll, that blocking render landed in the frame of the chunk mount
  // that fetched it. Deferred, the rows re-render in a transition instead: in
  // interruptible slices, after the render that received the data. A mount
  // with the highlighting already cached still gets it on its first render.
  //
  // Only the arrival for the SAME blob is deferred: a different blob (another
  // file, another scope) takes its own lines at once, because a deferred
  // value would hand the new file's rows the previous blob's markup.
  const blob = side ? side.blob : "";
  const data = query.data;
  // A payload for another blob (the rev moved on before the diff did) is not
  // this side's highlighting: its lines would colour the wrong code.
  const lines = enabled && data?.blob === side.blob ? (data.lines ?? NONE) : NONE;
  const current = useMemo(() => ({ blob, lines }), [blob, lines]);
  const deferred = useDeferredValue(current);
  return deferred.blob === blob ? deferred.lines : lines;
};

/**
 * Both sides' highlighting for a rendered file, at the `revs` of the diff
 * response it came from (none outside any rows). Nothing while
 * `placeholder` (keepPreviousData is showing another context's or scope's
 * diff in this one's place), and never for a generated file.
 */
export const useFileHighlight = (
  file: DiffFile,
  revs: DiffResponse["revs"] | null,
  placeholder: boolean,
  sessionProp?: SessionPayload,
): { left: readonly string[] | null; right: readonly string[] | null } => {
  const pr = useUi((state) => state.pr);
  const contextValue = useContext(SessionContext);
  const { prKey: ctxPrKey, session: ctxSession } = extractSessionContext(contextValue);
  const targetPrKey = pr ? prKey(pr) : null;
  const isMatch = Boolean(pr && ctxPrKey && ctxPrKey === targetPrKey && ctxSession);
  const session = sessionProp ?? (isMatch ? ctxSession : undefined);
  const scope = useUi((state) => state.scope);
  const generated = session
    ? fileInScope(session, scope, file.displayPath ?? "")?.generated
    : false;
  const sides = useMemo(
    () => (session && revs && !generated && !placeholder ? highlightSides(revs, file) : null),
    [session, revs, file, generated, placeholder],
  );
  const left = useBlobHighlight(sides?.left ?? null);
  const right = useBlobHighlight(sides?.right ?? null);
  return useMemo(() => ({ left, right }), [left, right]);
};

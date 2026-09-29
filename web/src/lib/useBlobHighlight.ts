// A diff side's syntax highlighting, from the server (GET …/highlight): one
// HTML string per blob line. The server owns blob identity: each side is the
// blob oid the diff response names (`DiffFile.oldBlob` / `newBlob`), fetched
// by the scope's rev and path, and a payload is used only when it answers
// for that very blob. Context, whitespace and view changes never refetch it.
// Rows render escaped text until it arrives; the swap changes colour only,
// never height.
import type { DiffFile } from "@purr/api-types";
import { useQuery } from "@tanstack/react-query";
import { useDeferredValue, useMemo } from "react";

import { fetchHighlight, highlightKey, useSession } from "../queries.ts";
import { useUi } from "../store.ts";
import { fileInScope } from "./files.ts";
import { diffSides, type AnchorSession } from "./threadPlacement.ts";

/** One side's blob, as the diff names it, and where the server finds it. */
export interface HighlightSide {
  blob: string;
  rev: string;
  path: string;
}

/**
 * The sides of `file` that have a blob to highlight: the diff's own blob oid
 * on each side, with the scope's rev and path to fetch it by. A side the diff
 * has no file on (its blob is null) has nothing to highlight, and neither side
 * does while the scope's left side is unresolved (`diffSides` is null).
 */
export const highlightSides = (
  session: AnchorSession,
  scope: string,
  file: Pick<DiffFile, "path" | "oldPath" | "oldBlob" | "newBlob">,
): { left: HighlightSide | null; right: HighlightSide | null } => {
  const sides = diffSides(session, scope, file);
  // A since scope's left side is unknown until its view loads (and its rows
  // can't render before then): nothing to highlight yet.
  if (!sides) return { left: null, right: null };
  return {
    left: sides.left && file.oldBlob ? { blob: file.oldBlob, ...sides.left } : null,
    right: sides.right && file.newBlob ? { blob: file.newBlob, ...sides.right } : null,
  };
};

const NONE: readonly string[] | null = null;

export const useBlobHighlight = (side: HighlightSide | null): readonly string[] | null => {
  const pr = useUi((state) => state.pr);
  const enabled = pr !== null && side !== null;
  const query = useQuery({
    queryKey: enabled ? highlightKey(pr, side.blob, side.rev, side.path) : ["highlight", "none"],
    enabled,
    staleTime: Infinity,
    gcTime: 10 * 60_000,
    retry: false,
    queryFn: () => fetchHighlight(pr!, side!.rev, side!.path),
  });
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
  const blob = enabled ? highlightKey(pr, side.blob, side.rev, side.path).join("\u0000") : "";
  // A payload for another blob (the rev moved on before the diff did) is not
  // this side's highlighting: its lines would colour the wrong code.
  const lines = enabled && query.data?.blob === side.blob ? (query.data.lines ?? NONE) : NONE;
  const current = useMemo(() => ({ blob, lines }), [blob, lines]);
  const deferred = useDeferredValue(current);
  return deferred.blob === blob ? deferred.lines : lines;
};

/**
 * Both sides' highlighting for a rendered file. Nothing while `placeholder`
 * (keepPreviousData is showing another context's or scope's diff: its blobs
 * need not be the ones the current scope's revs name), and never for a
 * generated file.
 */
export const useFileHighlight = (
  file: DiffFile,
  placeholder: boolean,
): { left: readonly string[] | null; right: readonly string[] | null } => {
  const session = useSession().data;
  const scope = useUi((state) => state.scope);
  const generated = session
    ? fileInScope(session, scope, file.displayPath ?? "")?.generated
    : false;
  const sides = useMemo(
    () => (session && !generated && !placeholder ? highlightSides(session, scope, file) : null),
    [session, scope, file, generated, placeholder],
  );
  const left = useBlobHighlight(sides?.left ?? null);
  const right = useBlobHighlight(sides?.right ?? null);
  return useMemo(() => ({ left, right }), [left, right]);
};

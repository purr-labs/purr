// Going to the line that a pinned row shows. Where the diff hasn't got it, a small piece of the file
// around it is added first, and stays as long as an expanded symbol does.
import type { BlobLinesPayload, DiffFile, DiffHunk, DiffResponse } from "@purr/api-types";
import { useMemo } from "react";

import { commitPaneKey, paneApi } from "../navRegistry.ts";
import { currentNav } from "../navTransaction.ts";
import { blobLinesQuery, repoBlobLinesQuery, type BlobLinesRequest } from "../queries/lines.ts";
import { sessionQuery } from "../queries/session.ts";
import { queryClient } from "../queryClient.ts";
import { jump, type JumpDestination } from "../reviewNavigation.ts";
import { setOpenerPiece, useUi, type CommitReturn, type CommitTab } from "../store.ts";
import { lineTextOn } from "./diff.ts";
import { roomFileKey } from "./pinRoom.ts";
import { commitTabScope } from "./readScope.tsx";
import { COMMIT_MAIN_PANEL_ID, reviewModel, type ReviewModel } from "./reviewModels.ts";
import {
  contextRegions,
  diffSides,
  presentRows,
  spliceContext,
  type BlobRef,
  type FilledRegion,
  type OpenerPiece,
} from "./threadPlacement.ts";
import { restoreAnchor } from "./visitList.ts";

/** Whether the fetched context shows the opener at its own number with its own text. */
export const openerMatches = (
  { side, line, text }: OpenerPiece,
  hunks: readonly DiffHunk[],
): boolean =>
  hunks.some(({ lines }) =>
    lines.some(
      (row) =>
        (side === "LEFT" ? row.oldNumber : row.newNumber) === line &&
        lineTextOn(row, side).trimEnd() === text.trimEnd(),
    ),
  );

/** What to ask for to show an opener that `hunks`, the server's, leave out. */
export const openerRequest = (
  { side, line }: OpenerPiece,
  hunks: readonly DiffHunk[],
  { rev, path }: BlobRef,
): BlobLinesRequest => {
  const { from, to } = contextRegions(hunks, [{ side, line, rangeLines: [] }])[0]!;
  return { rev, path, from, to };
};

/**
 * `file` with the lines around an opener added, or as it is when they don't have it: an old line's
 * number is off where the diff hides a change above it.
 */
export const spliceOpener = <F extends Parameters<typeof spliceContext>[0]>(
  file: F,
  piece: OpenerPiece,
  { from, lines }: FilledRegion,
): F => {
  const added = spliceContext(file, [{ from, lines, opener: piece }]);
  return openerMatches(piece, added.hunks) ? added : file;
};

const NO_PIECES: readonly OpenerPiece[] = [];

/** The openers that were asked for and that `hunks` leave out: those to add, and those that failed. */
export const useOpenerPieces = (
  file: Parameters<typeof roomFileKey>[0],
  hunks: readonly DiffHunk[] | undefined,
): { added: readonly OpenerPiece[]; failed: readonly OpenerPiece[] } => {
  const pieces = useUi((state) => state.openerPieces[roomFileKey(file)] ?? NO_PIECES);
  return useMemo(() => {
    if (pieces.length === 0 || !hunks) return { added: NO_PIECES, failed: NO_PIECES };
    const present = presentRows([...hunks]);
    const hidden = pieces.filter(({ side, line }) => !present.has(`${side}:${line}`));
    return {
      added: hidden.filter((piece) => !piece.failed),
      failed: hidden.filter((piece) => piece.failed),
    };
  }, [pieces, hunks]);
};

/** Not retried: the row says at once that it failed, and can be pressed again. */
const fetchLines = ({ rev, path, from, to }: BlobLinesRequest): Promise<BlobLinesPayload> => {
  const { activeCommit, pr } = useUi.getState();
  if (activeCommit) {
    const scope = commitTabScope(activeCommit);
    const query = repoBlobLinesQuery(scope, activeCommit.repoPath, rev, path, from, to);
    return queryClient.fetchQuery({ ...query, retry: false });
  }
  if (!pr) return Promise.reject(new Error("no lines"));
  const snapshotId = queryClient.getQueryData(sessionQuery(pr).queryKey)?.snapshotId ?? "unbound";
  const query = blobLinesQuery(pr, snapshotId, rev, path, from, to);
  return queryClient.fetchQuery({ ...query, retry: false });
};

const canLoad = async (
  piece: OpenerPiece,
  { file, response }: { file: DiffFile; response: DiffResponse },
): Promise<boolean> => {
  const blob = diffSides(response.revs, file)?.right;
  if (!blob) return false;
  try {
    const found = await fetchLines(openerRequest(piece, file.hunks, blob));
    return spliceOpener(file, piece, found) !== file;
  } catch {
    return false;
  }
};

/** The line being read in a commit tab, which has no history that could keep it. */
const readIn = (commit: CommitTab): CommitReturn | undefined => {
  const place = paneApi(commitPaneKey(commit))?.capture?.();
  const anchor = place && restoreAnchor(place);
  if (!anchor || anchor.kind === "thread") return undefined;
  const [side, line] = anchor.key.split(":");
  return { side: side === "LEFT" ? "LEFT" : "RIGHT", line: Number(line) };
};

/** Goes to an opener of the file at `path` in the active pane. */
export const goToOpener = (path: string, piece: OpenerPiece): Promise<void> => {
  const { activeCommit, panels } = useUi.getState();
  const panelId = activeCommit ? COMMIT_MAIN_PANEL_ID : panels.active;
  const shown = (): ReviewModel | undefined =>
    reviewModel(panelId, path) ?? reviewModel(undefined, path);
  const model = shown();
  const source = model?.source;
  if (!source) return Promise.resolve();
  const { side, line } = piece;
  const destination: JumpDestination = {
    kind: "diff",
    path,
    target: { kind: "line", side, line },
    asShown: true,
    returnTo: activeCommit ? readIn(activeCommit) : undefined,
  };
  if (presentRows([...model.hunks]).has(`${side}:${line}`)) return jump(() => destination);

  const key = roomFileKey(source.file);
  return jump(async () => {
    const nav = currentNav();
    const isLoaded = await canLoad(piece, source);
    if (currentNav() !== nav) return null;
    const now = shown()?.source;
    // Another version of the file can have another line there.
    if (!now || roomFileKey(now.file) !== key) return null;
    setOpenerPiece(key, isLoaded ? piece : { ...piece, failed: true });
    return isLoaded ? destination : null;
  });
};

import { createContext, useContext, useMemo, type MouseEvent, type ReactNode } from "react";
import { jumpToMoveLocation } from "../actions.ts";
import { isSplitClick } from "../lib/clicks.ts";
import { laneTableFor } from "../lib/movedCode.ts";
import {
  EMPTY_LANES,
  type LaneCrossing,
  type LanePiece,
  type LaneRow,
  type LaneTable,
} from "../lib/moveLanes.ts";
import { useMoveContext, type MoveFrameAttrs } from "./MoveMarkers.tsx";

/**
 * The move lane: where a same-file move's arrow runs between its two ends (`MOVE_LANE_WIDTH`, in
 * DiffPane). Every row draws its own pieces of the arrows passing it from its table's lane table
 * (`MoveLanesProvider`, built once per moves and rendered rows), so nothing is measured and late moves
 * change no height or width. The drawing is CSS on `[data-move-piece]` (diff-canvas.css); each
 * piece carries its move's `data-move-key`, so hover pairing (`useMoveHoverPairing`) lights it
 * with the move's frames.
 *
 * Rows are addressed by display row: a row's index over all of the table's hunks' rows (split:
 * pairs; unified: lines). A split comment or marker row sits at a boundary between the lines
 * (boundary b lies between display rows b-1 and b), and its lane cell between the halves draws
 * the runs crossing there (`MoveLaneAcross`). A row spanning the whole table (hunk headers,
 * annotations, and in unified also comments and markers) draws none: the arrow passes under it,
 * leaving a gap the row's height, so no stroke ever crosses a row's content.
 */

/** A table's lane table, and the one click handler its elbows share. */
export type MoveLanes = {
  table: LaneTable;
  onClick: (event: MouseEvent<HTMLElement>) => void;
};

const NO_LANES: MoveLanes = { table: EMPTY_LANES, onClick: () => {} };

/** The lanes of the table being rendered (`MoveLanesProvider`); none outside SplitRows/UnifiedRows. */
export const MoveLanesContext = createContext<MoveLanes>(NO_LANES);

/**
 * Clicking an arrow's elbow goes to the other end of the move that elbow belongs to: out → its
 * target, in → its source. Only elbows jump; a run (and a straight arrow, both of whose ends are
 * on its own row) does nothing.
 */
const onLaneClick = (event: MouseEvent<HTMLElement>, table: LaneTable): void => {
  const piece = event.target instanceof Element ? event.target.closest("[data-move-piece]") : null;
  const kind = piece?.getAttribute("data-move-piece");
  if (kind !== "out" && kind !== "in") return;
  const move = table.move(piece!.getAttribute("data-move-id") ?? "");
  if (!move) return;
  event.stopPropagation();
  const split = isSplitClick(event);
  if (kind === "out") jumpToMoveLocation(move.target, "RIGHT", { split });
  else jumpToMoveLocation(move.source, "LEFT", { split });
};

/** Each hunk's first display row, counting every earlier hunk's rows. */
const displayRowStarts = (hunks: readonly (readonly unknown[])[]): number[] => {
  const starts: number[] = [];
  let at = 0;
  for (const rows of hunks) {
    starts.push(at);
    at += rows.length;
  }
  return starts;
};

/** Each hunk's first display row over the rows a table renders (`hunks`), for its rows' `row`. */
export const useFirstDisplayRows = (hunks: readonly (readonly unknown[])[]): readonly number[] =>
  useMemo(() => displayRowStarts(hunks), [hunks]);

/**
 * Provides the lanes over exactly the rows a table renders (`hunks`, each hunk's rows in display
 * order; `file` there is the shown file, with any spliced context) to the table's lane cells.
 * Shared by SplitRows and UnifiedRows; `toLaneRow` (stable) says what a row holds on each side.
 * Without the lane (`enabled` false) or a same-file move, the rows are never read.
 *
 * A component, not a hook in the table: it alone reads the move context, so a move-context change
 * (the scope's moves arriving after the diff) re-renders it, not the table and its every chunk
 * (`children` is the table's element, unchanged); and its lane cells only when the lanes change,
 * which without a same-file move they never do (`NO_LANES`).
 */
export const MoveLanesProvider = <Row,>({
  hunks,
  toLaneRow,
  enabled,
  children,
}: {
  hunks: readonly (readonly Row[])[];
  toLaneRow: (row: Row) => LaneRow;
  enabled: boolean;
  children: ReactNode;
}): ReactNode => {
  const fileMoves = useMoveContext()?.fileMoves;
  const lanes = useMemo((): MoveLanes => {
    if (!enabled) return NO_LANES;
    const table = laneTableFor(() => hunks.flatMap((rows) => rows.map(toLaneRow)), fileMoves);
    if (table === EMPTY_LANES) return NO_LANES;
    // One handler per table, shared by every lane cell (the elbow names its kind and move).
    return { table, onClick: (event) => onLaneClick(event, table) };
  }, [hunks, toLaneRow, enabled, fileMoves]);
  return <MoveLanesContext.Provider value={lanes}>{children}</MoveLanesContext.Provider>;
};

// A row holds at most one piece of each kind per lane and direction (`buildLaneTable` dedupes),
// but a group's arrow can end on a row its other arrow runs past: an in and a through in one lane.
const pieceSpan = (piece: LanePiece): ReactNode => {
  switch (piece.kind) {
    case "straight":
      return (
        <span
          key={`straight-${piece.key}`}
          aria-hidden="true"
          data-move-piece="straight"
          data-move-key={piece.key}
        />
      );
    case "through":
      return (
        <span
          key={`through-${piece.lane}-${piece.dir}`}
          aria-hidden="true"
          data-move-piece="through"
          data-dir={piece.dir}
          data-lane={piece.lane}
          data-move-key={piece.key}
        />
      );
    default:
      return (
        <span
          key={`${piece.kind}-${piece.lane}-${piece.dir}`}
          aria-hidden="true"
          data-move-piece={piece.kind}
          data-dir={piece.dir}
          data-lane={piece.lane}
          data-move-key={piece.key}
          data-move-id={piece.move}
        >
          {/* The elbow's two strokes: only they take the pointer, never the box's empty corner. */}
          <span data-move-leg="run" />
          <span data-move-leg="turn" />
        </span>
      );
  }
};

/**
 * The lane cell of display row `row`. `frame` is the row's moved-block frame (unified only, where
 * the lane sits inside the frame): the cell carries it on, so the frame's top and bottom edges run
 * unbroken across the lane. A row with no pieces (every row of a file without moves) renders a
 * bare cell and allocates nothing.
 */
export const MoveLaneCell = ({
  row,
  frame,
}: {
  row: number;
  frame?: MoveFrameAttrs;
}): ReactNode => {
  const { table, onClick } = useContext(MoveLanesContext);
  const pieces = table.pieces(row);
  if (pieces.length === 0) return <td data-move-lane="" aria-hidden="true" {...frame} />;
  return (
    <td data-move-lane="" aria-hidden="true" {...frame} onClick={onClick}>
      {pieces.map(pieceSpan)}
    </td>
  );
};

/** The vertical runs passing a split comment or marker row (`across`), each keyed for hover pairing. */
const crossingRuns = (runs: readonly LaneCrossing[]): ReactNode =>
  runs.map(({ lane, key }) => (
    <span
      key={lane}
      aria-hidden="true"
      data-move-piece="through"
      data-lane={lane}
      data-move-key={key}
    />
  ));

/**
 * The lane cell of a split row whose halves sit either side of the lane (comment and marker rows),
 * at `boundary`: it draws the runs crossing there, so the arrow is unbroken.
 */
export const MoveLaneAcross = ({ boundary }: { boundary: number }): ReactNode => (
  <td data-move-lane="" aria-hidden="true">
    {crossingRuns(useContext(MoveLanesContext).table.across(boundary))}
  </td>
);

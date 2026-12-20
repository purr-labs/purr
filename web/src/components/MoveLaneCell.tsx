import { createContext, useCallback, useContext, type MouseEvent, type ReactNode } from "react";
import type { CodeMove } from "@purr/api-types";
import { jumpToMoveLocation } from "../actions.ts";
import { isSplitClick } from "../lib/clicks.ts";
import { EMPTY_LANES } from "../lib/movedCode.ts";
import { moveFrameKey } from "../lib/moveFrames.ts";
import type { LanePiece, LaneTable } from "../lib/moveLanes.ts";
import { useMoveContext, type MoveFrameAttrs } from "./MoveMarkers.tsx";

/**
 * The move lane: where a same-file move's arrow runs between its two ends (`MOVE_LANE_WIDTH`, in
 * DiffPane). Every row draws its own piece of each arrow passing it from the table's lane table
 * (`MoveLanesContext`, built once per moves and rendered rows), so nothing is measured and late
 * moves change no height or width. The drawing is CSS on `[data-move-piece]` (diff-canvas.css); each piece
 * carries its move's `data-move-key`, so hover pairing (`useMoveHoverPairing`) lights it with the
 * move's frames.
 */

type Stub = Extract<LanePiece, { kind: "stub" }>;

/**
 * The lane table of the rows being rendered (`laneTableFor` over the table's own display rows), so
 * a row's index `k` always reads its own pieces. Provided by SplitRows/UnifiedRows; empty elsewhere.
 */
export const MoveLanesContext = createContext<LaneTable>(EMPTY_LANES);

/** `data-lane0="through-down"` … for the row's drawn pieces: lane i's kind and direction. */
const laneAttrs = (pieces: readonly LanePiece[]): Record<string, string> | null => {
  let attrs: Record<string, string> | null = null;
  for (const piece of pieces) {
    if (piece.kind === "stub" || piece.lane === null) continue;
    attrs ??= {};
    attrs[`data-lane${piece.lane}`] = `${piece.kind}-${piece.dir}`;
  }
  return attrs;
};

/** The other end of a stub's move: where its button goes. */
const otherEnd = (stub: Stub): { location: CodeMove["source"]; side: "LEFT" | "RIGHT" } =>
  stub.end === "source"
    ? { location: stub.move.target, side: "RIGHT" }
    : { location: stub.move.source, side: "LEFT" };

const STUB_GLYPH: Record<Stub["dir"], { source: string; target: string }> = {
  down: { source: "↓", target: "↓" },
  up: { source: "↑", target: "↑" },
  away: { source: "→", target: "←" },
};

const stopGesture = (event: MouseEvent): void => {
  event.stopPropagation();
};

const MoveStub = ({ stub }: { stub: Stub }): ReactNode => {
  const glyph = STUB_GLYPH[stub.dir][stub.end];
  const { location, side } = otherEnd(stub);
  return (
    <button
      type="button"
      data-move-stub={stub.dir}
      data-move-key={stub.key}
      aria-label={`${stub.end === "source" ? "Moved to" : "Moved from"} ${stub.label}`}
      title={`${stub.end === "source" ? "Moved to" : "Moved from"} ${stub.label}`}
      onMouseDown={stopGesture}
      onClick={(event) => {
        event.stopPropagation();
        jumpToMoveLocation(location, side, { split: isSplitClick(event) });
      }}
    >
      <span aria-hidden="true">{glyph}</span> {stub.label}
    </button>
  );
};

/**
 * Clicking an arrow's elbow (its out or in piece) goes to the move's other end: out → target,
 * in → source. One delegated handler per lane cell; the piece names its kind and move.
 */
const onLaneClick = (event: MouseEvent<HTMLTableCellElement>, moves: readonly CodeMove[]): void => {
  const piece = event.target instanceof Element ? event.target.closest("[data-move-piece]") : null;
  const kind = piece?.getAttribute("data-move-piece");
  if (kind !== "out" && kind !== "in") return;
  const key = piece!.getAttribute("data-move-key");
  const move = moves.find((m) => moveFrameKey(m) === key);
  if (!move) return;
  event.stopPropagation();
  const split = isSplitClick(event);
  if (kind === "out") jumpToMoveLocation(move.target, "RIGHT", { split });
  else jumpToMoveLocation(move.source, "LEFT", { split });
};

// A row holds at most one piece of each kind per lane (`buildLaneTable` dedupes), but a group's
// arrow can end on a row its other arrow runs past: an in and a through in one lane.
const pieceSpan = (piece: Exclude<LanePiece, Stub>): ReactNode => (
  <span
    key={`${piece.kind}-${piece.lane}`}
    aria-hidden="true"
    data-move-piece={piece.kind}
    data-dir={piece.dir}
    data-lane={piece.lane}
    data-move-key={piece.key}
  />
);

/** A lane cell with pieces on it: the row's arrows, stubs and the elbows' click target. */
const DrawnLaneCell = ({
  pieces,
  moves,
  frame,
}: {
  pieces: readonly LanePiece[];
  moves: readonly CodeMove[];
  frame?: MoveFrameAttrs;
}): ReactNode => {
  // One handler per file's moves, shared by every drawn cell (the elbow names its kind and move).
  const onClick = useCallback(
    (event: MouseEvent<HTMLTableCellElement>) => onLaneClick(event, moves),
    [moves],
  );
  let hasStub = false;
  for (const piece of pieces) if (piece.kind === "stub") hasStub = true;
  return (
    <td
      data-move-lane=""
      aria-hidden={hasStub ? undefined : "true"}
      {...frame}
      {...laneAttrs(pieces)}
      onClick={onClick}
    >
      {pieces.map((piece, i) =>
        piece.kind === "stub" ? <MoveStub key={`stub-${i}`} stub={piece} /> : pieceSpan(piece),
      )}
    </td>
  );
};

/**
 * The lane cell of display row `k` (the flat row index `buildLaneTable` uses). `frame` is the row's
 * moved-block frame (unified only, where the lane sits inside the frame): the cell carries it on, so
 * the frame's top and bottom edges run unbroken across the lane. A row with no pieces (every row of
 * a file without moves) renders a bare cell and allocates nothing.
 */
export const MoveLaneCell = ({ k, frame }: { k: number; frame?: MoveFrameAttrs }): ReactNode => {
  const fileMoves = useMoveContext()?.fileMoves;
  const pieces = useContext(MoveLanesContext).pieces(k);
  if (!fileMoves || pieces.length === 0) {
    return <td data-move-lane="" aria-hidden="true" {...frame} />;
  }
  return <DrawnLaneCell pieces={pieces} moves={fileMoves.all} frame={frame} />;
};

/** The key of the arrow in `lane` crossing into row k (it has a piece on row k). */
const acrossKey = (lanes: LaneTable, k: number, lane: number): string | undefined => {
  for (const piece of lanes.pieces(k)) if (piece.lane === lane) return piece.key;
  return undefined;
};

/** The vertical runs for the lanes crossing into display row k (`across(k)`). */
const acrossRuns = (lanes: LaneTable, k: number, across: readonly number[]): ReactNode =>
  across.map((lane) => (
    <span
      key={lane}
      aria-hidden="true"
      data-move-piece="through"
      data-lane={lane}
      data-move-key={acrossKey(lanes, k, lane)}
    />
  ));

/**
 * The lane cell of a split row whose halves sit either side of the lane (comment and marker rows),
 * placed just before display row k: it draws the lanes crossing there, so the arrow is unbroken.
 */
export const MoveLaneAcross = ({ k }: { k: number }): ReactNode => {
  const lanes = useContext(MoveLanesContext);
  const across = lanes.across(k);
  if (across.length === 0) return <td data-move-lane="" aria-hidden="true" />;
  return (
    <td data-move-lane="" aria-hidden="true" data-lanes-across={across.join(" ")}>
      {acrossRuns(lanes, k, across)}
    </td>
  );
};

/**
 * The arrows passing a row that spans the whole table (hunk header, unified comment, marker and
 * annotation rows), placed just before display row k. It renders inside the row's one cell, only
 * when an arrow crosses there: a layer over the cell (above cards and text, transparent to clicks
 * but on the strokes) whose lane strip sits at var(--move-lane-x) and, in nowrap unified, sticks
 * where the line rows' lane cells stick, so the arrow stays aligned under horizontal scroll with
 * nothing measured (diff-canvas.css).
 */
export const LanesOverlay = ({ k }: { k: number }): ReactNode => {
  const lanes = useContext(MoveLanesContext);
  const across = lanes.across(k);
  if (across.length === 0) return null;
  return (
    <span data-move-overlay="" data-lanes-across={across.join(" ")} aria-hidden="true">
      <span data-move-overlay-lane="">{acrossRuns(lanes, k, across)}</span>
    </span>
  );
};

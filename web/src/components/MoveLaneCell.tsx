import type { MouseEvent, ReactNode } from "react";
import type { CodeMove } from "@purr/api-types";
import { jumpToMoveLocation } from "../actions.ts";
import { isSplitClick } from "../lib/clicks.ts";
import { moveFrameKey } from "../lib/moveFrames.ts";
import type { LanePiece, LaneTable } from "../lib/moveLanes.ts";
import { useMoveContext, type MoveFrameAttrs } from "./MoveMarkers.tsx";

/**
 * The move lane: where a same-file move's arrow runs between its two ends (`MOVE_LANE_WIDTH`, in
 * DiffPane). Every row draws its own piece of each arrow passing it from the file's lane table
 * (`FileMoves.lanes`, built once per moves/diff/view), so nothing is measured and late moves change
 * no height or width. The drawing is CSS on `[data-move-piece]` (diff-canvas.css); each piece
 * carries its move's `data-move-key`, so hover pairing (`useMoveHoverPairing`) lights it with the
 * move's frames.
 */

type Stub = Extract<LanePiece, { kind: "stub" }>;

const NONE: readonly never[] = Object.freeze([]);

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

const pieceSpan = (piece: Exclude<LanePiece, Stub>): ReactNode => (
  <span
    key={piece.lane}
    aria-hidden="true"
    data-move-piece={piece.kind}
    data-dir={piece.dir}
    data-lane={piece.lane}
    data-move-key={piece.key}
  />
);

/**
 * The lane cell of display row `k` (the flat row index `buildLaneTable` uses). `frame` is the row's
 * moved-block frame (unified only, where the lane sits inside the frame): the cell carries it on, so
 * the frame's top and bottom edges run unbroken across the lane.
 */
export const MoveLaneCell = ({ k, frame }: { k: number; frame?: MoveFrameAttrs }): ReactNode => {
  const fileMoves = useMoveContext()?.fileMoves;
  const pieces = fileMoves ? fileMoves.lanes.pieces(k) : NONE;
  if (pieces.length === 0) return <td data-move-lane="" aria-hidden="true" {...frame} />;
  let hasStub = false;
  for (const piece of pieces) if (piece.kind === "stub") hasStub = true;
  return (
    <td
      data-move-lane=""
      aria-hidden={hasStub ? undefined : "true"}
      {...frame}
      {...laneAttrs(pieces)}
      onClick={(event) => onLaneClick(event, fileMoves!.all)}
    >
      {pieces.map((piece, i) =>
        piece.kind === "stub" ? <MoveStub key={`stub-${i}`} stub={piece} /> : pieceSpan(piece),
      )}
    </td>
  );
};

/** The key of the arrow in `lane` crossing into row k (it has a piece on row k). */
const acrossKey = (lanes: LaneTable, k: number, lane: number): string | undefined => {
  for (const piece of lanes.pieces(k)) if (piece.lane === lane) return piece.key;
  return undefined;
};

/** Lanes whose arrow passes a spanning row placed just before display row k (`across(k)`). */
export const useLanesAcross = (k: number | undefined): readonly number[] => {
  const lanes = useMoveContext()?.fileMoves.lanes;
  return lanes && k !== undefined ? lanes.across(k) : NONE;
};

/** The vertical runs a spanning row draws for the lanes passing it (`useLanesAcross`). */
export const LanesAcross = ({ k, lanes }: { k: number; lanes: readonly number[] }): ReactNode => {
  const table = useMoveContext()?.fileMoves.lanes;
  if (!table || lanes.length === 0) return null;
  return lanes.map((lane) => (
    <span
      key={lane}
      aria-hidden="true"
      data-move-piece="through"
      data-lane={lane}
      data-move-key={acrossKey(table, k, lane)}
    />
  ));
};

/**
 * The lane cell of a row that otherwise spans the table (comment, marker and hunk header rows),
 * placed just before display row k: it draws the lanes crossing there, so the arrow is unbroken.
 */
export const MoveLaneAcross = ({ k }: { k: number }): ReactNode => {
  const lanes = useLanesAcross(k);
  return (
    <td
      data-move-lane=""
      aria-hidden="true"
      data-lanes-across={lanes.length > 0 ? lanes.join(" ") : undefined}
    >
      <LanesAcross k={k} lanes={lanes} />
    </td>
  );
};

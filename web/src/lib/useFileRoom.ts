// A pane's rooms above its hunks (pinRoom.ts), as React has them.
import type { DiffFile, DiffResponse } from "@purr/api-types";
import {
  createContext,
  useCallback,
  useContext,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";

import { effectiveContext, useUi } from "../store.ts";
import { blockTable } from "./blockTable.ts";
import { isGestureActive, onGestureIdle } from "./gesture.ts";
import { MAX_PINS, pinCapacity } from "./hunkPins.ts";
import {
  createFileRoom,
  createRoomDecisions,
  roomFileKey,
  type FileRoom,
  type RoomDecisions,
} from "./pinRoom.ts";
import { ROW_HEIGHT } from "./sectionVirtualizer.ts";
import type { HighlightRepoRef, useFileHighlight } from "./useBlobHighlight.ts";
import { useCachedFileBlocks, type FileBlocks } from "./useFileBlocks.ts";

export interface PaneRooms {
  /** 0 while opening lines aren't pinned. */
  capacity: 0 | 2 | 5;
  /** Everything a file's room is decided again for. */
  layout: string;
  /** Of the document the pane shows: a file that was left and opened again is decided again. */
  decisions: RoomDecisions;
  /**
   * The blocks of the files that have room, by `roomFileKey`: a file that comes back has its room
   * also when the query cache has let them go.
   */
  blocks: Map<string, FileBlocks>;
}

/** Null outside a pane, where no hunk has room. */
export const PaneRoomsContext = createContext<PaneRooms | null>(null);

/** The rooms of the document a pane shows, and what to tell of the pane's height, after layout. */
export const usePaneRooms = (
  documentKey: string,
): { rooms: PaneRooms; onHeight: (px: number) => void } => {
  const view = useUi((state) => state.view);
  const context = useUi(effectiveContext);
  const hideWhitespace = useUi((state) => state.hideWhitespace);
  const pinned = useUi((state) => state.pinOpeningLines);
  const [fitting, setFitting] = useState<2 | 5>(MAX_PINS);
  const keep = () => ({
    documentKey,
    decisions: createRoomDecisions(),
    blocks: new Map<string, FileBlocks>(),
  });
  const [kept, setKept] = useState(keep);
  if (kept.documentKey !== documentKey) setKept(keep());
  const { decisions, blocks } = kept;
  const capacity: PaneRooms["capacity"] = pinned ? fitting : 0;
  const layout = [view, context, hideWhitespace, capacity].join("|");
  const rooms = useMemo(
    (): PaneRooms => ({ decisions, blocks, capacity, layout }),
    [decisions, blocks, capacity, layout],
  );

  const next = useRef<2 | 5>(fitting);
  const stopWaiting = useRef<(() => void) | null>(null);
  useLayoutEffect(() => () => stopWaiting.current?.(), []);
  const onHeight = useCallback((px: number): void => {
    // A pane in a hidden tab has none.
    if (px <= 0) return;
    next.current = pinCapacity(px);
    if (!isGestureActive()) {
      setFitting(next.current);
      return;
    }
    // Not while its edge is being dragged.
    stopWaiting.current ??= onGestureIdle(() => {
      stopWaiting.current = null;
      setFitting(next.current);
    });
  }, []);
  return { rooms, onHeight };
};

type Highlighted = ReturnType<typeof useFileHighlight>;

/** What a file's room is made of, as its rows were last displayed. */
interface Shown {
  key: string;
  capacity: 0 | 2 | 5;
  blocks: FileBlocks | null;
  lines: Highlighted;
}

const NO_BLOCKS: FileBlocks = { left: null, right: null };

/**
 * The room of a file whose rows are being rendered, or null when it has none. Doesn't wait for its
 * blocks, or hear of them: if they aren't there as the rows are first displayed, it has none until
 * the layout changes.
 */
export const useFileRoom = ({
  file,
  revs,
  highlighted,
  placeholder,
  repo,
  isSplit,
}: {
  file: DiffFile;
  revs: DiffResponse["revs"] | null;
  highlighted: Highlighted;
  /** The rows are those of the diff before, until its own are in: they stay as they are. */
  placeholder: boolean;
  repo?: HighlightRepoRef;
  isSplit: boolean;
}): { room: FileRoom | null; capacity: 0 | 2 | 5 } => {
  const pane = useContext(PaneRoomsContext);
  const cachedBlocks = useCachedFileBlocks();
  const shown = useRef<Shown | null>(null);
  const key = roomFileKey(file);

  let next: Shown = { key, capacity: pane?.capacity ?? 0, blocks: null, lines: highlighted };
  if (placeholder) {
    if (shown.current?.key === key) next = shown.current;
  } else if (pane && pane.capacity > 0) {
    const answer = pane.decisions.answer(key, pane.layout);
    if (answer) {
      next.blocks = pane.blocks.get(key) ?? null;
    } else if (answer === undefined && revs) {
      const blocks = cachedBlocks(file, revs, repo);
      const isColoured =
        blocks !== null &&
        (blocks.left === null || highlighted.left !== null) &&
        (blocks.right === null || highlighted.right !== null);
      if (isColoured) next.blocks = blocks;
    }
  }

  // Once displayed: a render that is dropped has shown nothing.
  useLayoutEffect(() => {
    if (placeholder) return;
    shown.current = next;
    if (!pane) return;
    const has = pane.decisions.decide(key, pane.layout, next.blocks !== null);
    if (has && next.blocks) pane.blocks.set(key, next.blocks);
  });

  const hasRoom = next.blocks !== null;
  const { left, right } = next.blocks ?? NO_BLOCKS;
  const capacity = hasRoom ? next.capacity : 0;
  const { hunks } = file;
  const { lines } = next;
  const room = useMemo(
    () =>
      capacity > 0
        ? createFileRoom({
            hunks,
            tables: { left: left && blockTable(left), right: right && blockTable(right) },
            lines,
            capacity,
            isSplit,
          })
        : null,
    [capacity, hunks, left, right, lines, isSplit],
  );
  return { room, capacity };
};

/**
 * For the files that aren't displayed: the blocks of one that has room, or will have once its rows
 * are displayed. Null for the others.
 */
export const useExpectedRoom = (): ((
  file: DiffFile,
  revs: DiffResponse["revs"],
) => FileBlocks | null) => {
  const pane = useContext(PaneRoomsContext);
  const cachedBlocks = useCachedFileBlocks();
  return useCallback(
    (file, revs) => {
      if (!pane || pane.capacity === 0) return null;
      const key = roomFileKey(file);
      const answer = pane.decisions.answer(key, pane.layout);
      if (answer) return pane.blocks.get(key) ?? null;
      return answer === undefined ? cachedBlocks(file, revs) : null;
    },
    [pane, cachedBlocks],
  );
};

/** How many rows of room a file has above all its hunks. */
export const roomRowCount = (
  { hunks }: DiffFile,
  { left, right }: FileBlocks,
  capacity: number,
  isSplit: boolean,
): number => {
  const tables = { left: left && blockTable(left), right: right && blockTable(right) };
  const none = { left: null, right: null };
  const { heights } = createFileRoom({ hunks, tables, lines: none, capacity, isSplit });
  return heights.reduce((sum, px) => sum + px, 0) / ROW_HEIGHT;
};

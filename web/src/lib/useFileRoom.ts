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
  useSyncExternalStore,
} from "react";

import { effectiveContext, useUi } from "../store.ts";
import { blockTable } from "./blockTable.ts";
import { isGestureActive, onGestureIdle } from "./gesture.ts";
import { MAX_PINS, pinCapacity } from "./hunkPins.ts";
import { useOpenerPieces } from "./openerJump.ts";
import {
  createFileRoom,
  createRoomDecisions,
  EVERY_HUNK,
  NO_HUNK,
  roomFileKey,
  type FileRoom,
  type GivenRoom,
  type RoomDecisions,
} from "./pinRoom.ts";
import { ROW_HEIGHT } from "./sectionVirtualizer.ts";
import {
  useCachedFileHighlight,
  type HighlightRepoRef,
  type useFileHighlight,
} from "./useBlobHighlight.ts";
import { useCachedFileBlocks, type SettledBlocks } from "./useFileBlocks.ts";

export interface PaneRooms {
  /** How many lines a hunk has room for; 0 while opening lines aren't pinned. */
  capacity: 0 | 2 | 5;
  /** Everything a file's room is decided again for. */
  layout: string;
  /** Of the document the pane shows: a file that was left and opened again is decided again. */
  decisions: RoomDecisions<SettledBlocks>;
}

/** Null outside a pane, where no hunk has room. */
export const PaneRoomsContext = createContext<PaneRooms | null>(null);

/** The rooms of the document a pane shows, and what to tell of the pane's height, after layout. */
export const usePaneRooms = (
  documentKey: string,
): {
  rooms: PaneRooms;
  /** Whether the pane's height is known. Until then its rows aren't where they will be painted. */
  isFitted: boolean;
  onHeight: (px: number) => void;
} => {
  const view = useUi((state) => state.view);
  const context = useUi(effectiveContext);
  const hideWhitespace = useUi((state) => state.hideWhitespace);
  const pinned = useUi((state) => state.pinOpeningLines);
  const [fitting, setFitting] = useState<2 | 5 | null>(null);
  const [kept, setKept] = useState(() => ({
    documentKey,
    decisions: createRoomDecisions<SettledBlocks>(),
  }));
  if (kept.documentKey !== documentKey) {
    setKept({ documentKey, decisions: createRoomDecisions<SettledBlocks>() });
  }
  const { decisions } = kept;
  const capacity: PaneRooms["capacity"] = pinned ? (fitting ?? MAX_PINS) : 0;
  const layout = [view, context, hideWhitespace, pinned].join("|");
  const rooms = useMemo(
    (): PaneRooms => ({ decisions, capacity, layout }),
    [decisions, capacity, layout],
  );

  const next = useRef<2 | 5 | null>(null);
  const stopWaiting = useRef<(() => void) | null>(null);
  useLayoutEffect(
    () => () => {
      stopWaiting.current?.();
      stopWaiting.current = null;
    },
    [],
  );
  const onHeight = useCallback((px: number): void => {
    const isFirst = next.current === null;
    // A pane in a hidden tab has none: it keeps the last it had.
    if (px > 0) next.current = pinCapacity(px);
    else next.current ??= MAX_PINS;
    if (isFirst || !isGestureActive()) {
      setFitting(next.current);
      return;
    }
    // Not while its edge is being dragged.
    stopWaiting.current ??= onGestureIdle(() => {
      stopWaiting.current = null;
      setFitting(next.current);
    });
  }, []);
  return { rooms, isFitted: fitting !== null, onHeight };
};

export type Highlighted = ReturnType<typeof useFileHighlight>;

/** What a file's room is made of, as its rows were last displayed. */
interface Shown {
  key: string;
  capacity: 0 | 2 | 5;
  given: GivenRoom<SettledBlocks> | null;
  lines: Highlighted;
}

/**
 * The blocks a room can be made from now: with the highlighting its rows are to show. None at all
 * make no room, and can be there later if asking failed.
 */
export const readyBlocks = (
  blocks: SettledBlocks | null,
  lines: Highlighted,
): SettledBlocks | null => {
  if (!blocks || blocks.left.length + blocks.right.length === 0) return null;
  const isReady =
    (blocks.left.length === 0 || lines.left) && (blocks.right.length === 0 || lines.right);
  return isReady ? blocks : null;
};

/** The room of a file that isn't displayed yet, once it is. */
const roomForAll = (blocks: SettledBlocks | null): GivenRoom<SettledBlocks> | null =>
  blocks && { blocks, after: EVERY_HUNK };

const NO_ROOM = { left: null, right: null };
const neverSettled = (): (() => void) => () => undefined;

/**
 * The room of a file whose rows are being rendered, or null when it has none. Doesn't wait for its
 * blocks, or hear of them: `useLateRooms` gives it room if they come later.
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
}): FileRoom | null => {
  const pane = useContext(PaneRoomsContext);
  const cachedBlocks = useCachedFileBlocks();
  const shown = useRef<Shown | null>(null);
  const key = roomFileKey(file);
  useSyncExternalStore(
    pane?.decisions.subscribe ?? neverSettled,
    () => pane?.decisions.settledCount(key) ?? 0,
  );

  let next: Shown = { key, capacity: pane?.capacity ?? 0, given: null, lines: highlighted };
  if (placeholder) {
    if (shown.current?.key === key) next = shown.current;
  } else if (pane && pane.capacity > 0) {
    const answer = pane.decisions.answer(key, pane.layout);
    next.given =
      answer === undefined && revs
        ? roomForAll(readyBlocks(cachedBlocks(file, revs, repo), highlighted))
        : (answer ?? null);
  }

  // Once displayed: a render that is dropped has shown nothing.
  useLayoutEffect(() => {
    if (placeholder) return;
    shown.current = next;
    pane?.decisions.decide(key, pane.layout, next.given);
  });

  const after = next.given?.after ?? NO_HUNK;
  const { left, right } = next.given?.blocks ?? NO_ROOM;
  const capacity = after === NO_HUNK ? 0 : next.capacity;
  const { hunks } = file;
  const { failed } = useOpenerPieces(file, hunks);
  const { lines } = next;
  return useMemo(
    () =>
      capacity > 0
        ? createFileRoom({
            hunks,
            tables: { left: left && blockTable(left), right: right && blockTable(right) },
            lines,
            capacity,
            after,
            isSplit,
            failed,
          })
        : null,
    [capacity, after, hunks, left, right, lines, isSplit, failed],
  );
};

/**
 * For the files that aren't displayed: the room one has, or will have once its rows are displayed.
 * Null for the others.
 */
export const useExpectedRoom = (): ((
  file: DiffFile,
  revs: DiffResponse["revs"],
) => GivenRoom<SettledBlocks> | null) => {
  const pane = useContext(PaneRoomsContext);
  const cachedBlocks = useCachedFileBlocks();
  const cachedLines = useCachedFileHighlight();
  return useCallback(
    (file, revs) => {
      if (!pane || pane.capacity === 0) return null;
      const answer = pane.decisions.answer(roomFileKey(file), pane.layout);
      return answer === undefined
        ? roomForAll(readyBlocks(cachedBlocks(file, revs), cachedLines(file, revs)))
        : answer;
    },
    [pane, cachedBlocks, cachedLines],
  );
};

/** How many rows of room a file has above all its hunks. */
export const roomRowCount = (
  { hunks }: DiffFile,
  { blocks: { left, right }, after }: GivenRoom<SettledBlocks>,
  capacity: number,
  isSplit: boolean,
): number => {
  const tables = { left: blockTable(left), right: blockTable(right) };
  const none = { left: null, right: null };
  const { heights } = createFileRoom({ hunks, tables, lines: none, capacity, after, isSplit });
  return heights.reduce((sum, px) => sum + px, 0) / ROW_HEIGHT;
};

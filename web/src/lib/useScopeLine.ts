// Wires the scope line (scopeLine.ts) to a diff pane: the blocks its files' rows have, the pointer,
// the focused line and scrolling. Imperative throughout, so following any of them renders nothing.
import type { CodeBlock, DiffFile, DiffResponse, Side } from "@purr/api-types";
import {
  createContext,
  useContext,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  type RefObject,
} from "react";

import { useUi, type UiState } from "../store.ts";
import { blockTable, builtBlockTable, type BlockTable } from "./blockTable.ts";
import { onGestureIdle } from "./gesture.ts";
import { hunkPins } from "./hunkPins.ts";
import { useOpenerPieces } from "./openerJump.ts";
import { decodeHtmlText } from "./markRanges.ts";
import { pinContents, roomFileKey, type FileRoom, type PinnedHunk } from "./pinRoom.ts";
import type { PinColumns } from "./pinRow.ts";
import { createScopeLine, pointedAt, type ScopeSpot } from "./scopeLine.ts";
import type { OpenerPiece } from "./threadPlacement.ts";
import type { HighlightRepoRef } from "./useBlobHighlight.ts";
import { settledBlocks, useFileBlocks, type SettledBlocks } from "./useFileBlocks.ts";
import { useLateRoom } from "./useLateRooms.ts";

/** A file's sides as its rows have them: every line's HTML, and the blocks. */
interface FileSides {
  lines: Record<Side, readonly string[] | null>;
  blocks: Record<Side, readonly CodeBlock[] | null>;
}

interface PublishedFile extends FileSides {
  file: DiffFile;
  room: FileRoom | null;
  columns: PinColumns;
  failed: readonly OpenerPiece[];
}

/** Whether the tables of the file's blocks are built, by this pane or another showing it. */
const isBuilt = ({ blocks }: FileSides): boolean =>
  [blocks.LEFT, blocks.RIGHT].every((side) => side === null || builtBlockTable(side) !== null);

/** The blocks to pin: once both sides' are settled, and their tables built. */
const pinnedBlocks = (file: FileSides): SettledBlocks | null =>
  isBuilt(file) ? settledBlocks({ left: file.blocks.LEFT, right: file.blocks.RIGHT }) : null;

/** The blocks of the files a pane shows, by the path their tables have. */
export interface PaneBlocks {
  /** Returns the withdrawal. */
  publish: (path: string, file: PublishedFile) => () => void;
  /** Builds the tables of the blocks published for a file, if they weren't when it was. */
  prepare: (path: string) => void;
  /** Null until `prepare` has built it. */
  tableOf: (path: string, side: Side) => BlockTable | null;
  textOf: (path: string, side: Side, line: number) => string | null;
  /** Whether any file can have something pinned. */
  hasPins: () => boolean;
  /** What is pinned in a file's hunk; null until its blocks are settled, which is after its lines. */
  pinsOf: (path: string, hunk: number) => PinnedHunk | null;
  /** Called with a file's path when its blocks or rows changed. Returns the unsubscription. */
  onChange: (listener: (path: string) => void) => () => void;
}

const createPaneBlocks = (): PaneBlocks => {
  const files = new Map<string, PublishedFile>();
  const contents = new WeakMap<PublishedFile, PinnedHunk["content"]>();
  /**
   * What was published before its tables were built, so has yet to be painted. Kept here, as the
   * tables are shared: another pane can build them in between.
   */
  const unpainted = new WeakSet<FileSides>();
  const listeners = new Set<(path: string) => void>();
  const notify = (path: string): void => {
    for (const listener of listeners) listener(path);
  };
  const tableOf = (path: string, side: Side): BlockTable | null => {
    const blocks = files.get(path)?.blocks[side];
    return blocks ? builtBlockTable(blocks) : null;
  };
  return {
    publish: (path, sides) => {
      files.set(path, sides);
      if (!isBuilt(sides)) unpainted.add(sides);
      notify(path);
      return () => {
        if (files.get(path) === sides) files.delete(path);
      };
    },
    prepare: (path) => {
      const sides = files.get(path);
      if (!sides || !unpainted.delete(sides)) return;
      for (const blocks of [sides.blocks.LEFT, sides.blocks.RIGHT]) if (blocks) blockTable(blocks);
      notify(path);
    },
    tableOf,
    textOf: (path, side, line) => {
      const html = files.get(path)?.lines[side]?.[line - 1];
      return html === undefined ? null : decodeHtmlText(html);
    },
    hasPins: () =>
      [...files.values()].some((file) => {
        const blocks = pinnedBlocks(file);
        return blocks !== null && blocks.left.length + blocks.right.length > 0;
      }),
    pinsOf: (path, index) => {
      const published = files.get(path);
      const hunk = published?.file.hunks[index];
      if (!hunk || !pinnedBlocks(published)) return null;
      const { file, room, columns, lines, failed } = published;
      const tables = { left: tableOf(path, "LEFT"), right: tableOf(path, "RIGHT") };
      let content = contents.get(published);
      if (!content) {
        const sides = { left: lines.LEFT, right: lines.RIGHT };
        content = pinContents(file.hunks, tables, sides, failed);
        contents.set(published, content);
      }
      const isSplit = columns.view === "split";
      return {
        hunkCount: file.hunks.length,
        left: isSplit ? hunkPins(hunk, tables, "LEFT") : null,
        right: hunkPins(hunk, tables, isSplit ? "RIGHT" : null),
        content,
        room: (room?.heights[index] ?? 0) > 0,
        columns,
      };
    },
    onChange: (listener) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
  };
};

/** The pane's blocks; null outside one, where rows ask for none. */
export const PaneBlocksContext = createContext<PaneBlocks | null>(null);

/** Whether any feature that uses blocks is on: with none, they are never asked for. */
const blocksWanted = (state: UiState): boolean => state.showCurrentBlock || state.pinOpeningLines;

/**
 * Hands the pane the blocks of the rows it is rendered beside. A component of its own, so that
 * their arrival doesn't render the rows.
 */
export const FileBlocksSource = ({
  path,
  file,
  revs,
  highlighted,
  placeholder,
  repo,
  room,
  columns: { view, blame, moveLane },
}: {
  /** The table's `data-path`. */
  path: string;
  file: DiffFile;
  revs: DiffResponse["revs"] | null;
  highlighted: { left: readonly string[] | null; right: readonly string[] | null };
  placeholder: boolean;
  repo?: HighlightRepoRef;
  room: FileRoom | null;
  columns: PinColumns;
}): null => {
  const pane = useContext(PaneBlocksContext);
  const enabled = useUi(blocksWanted) && pane !== null;
  const blocks = useFileBlocks(file, revs, highlighted, { placeholder, enabled, repo });
  const { left, right } = blocks;
  useLateRoom({ path, file, revs, highlighted, placeholder, repo, blocks });
  const { failed } = useOpenerPieces(file, file.hunks);
  const key = roomFileKey(file);
  const known = useRef<(FileSides & { key: string }) | null>(null);
  // `file` too: other rows in the same cells need painting again, whatever the blocks.
  useLayoutEffect(() => {
    // The rows stay until another diff of the file is in, and so does what is known of them.
    if (!placeholder || known.current?.key !== key) {
      known.current = {
        key,
        lines: { LEFT: highlighted.left, RIGHT: highlighted.right },
        blocks: { LEFT: left, RIGHT: right },
      };
    }
    const { lines, blocks: shown } = known.current;
    const columns = { view, blame, moveLane };
    return pane?.publish(path, { lines, blocks: shown, file, room, columns, failed });
  }, [
    pane,
    path,
    key,
    file,
    placeholder,
    highlighted,
    left,
    right,
    room,
    view,
    blame,
    moveLane,
    failed,
  ]);
  // Not in the layout effect, which the rows' paint waits for, nor in the first pointer event.
  useEffect(() => pane?.prepare(path), [pane, path, left, right]);
  return null;
};

interface PaneFocus {
  active: boolean;
  /** The pane's file, and its folder in folder view. */
  path: string | null;
  dir: string | null;
}

const LINE_KEY = /^(LEFT|RIGHT):(\d+)$/;

/** The focused line, if it is in this pane. */
const focusedSpot = (
  root: HTMLElement,
  { focusLine, path: focusPath }: UiState,
  { active, path, dir }: PaneFocus,
): ScopeSpot | null => {
  const [, side, line] = (active && focusLine && LINE_KEY.exec(focusLine)) || [];
  if (side !== "LEFT" && side !== "RIGHT") return null;
  // In a folder the focused line's file is the store's. A pane of one file has one table, whose
  // path can differ from the pane's (a renamed file in a commit).
  const file =
    dir === null
      ? (root.querySelector<HTMLElement>("table[data-path]")?.dataset.path ?? path)
      : focusPath;
  return file === null ? null : { path: file, side, line: Number(line) };
};

/** Draws the scope line in a pane while its setting is on. Returns what its rows publish to. */
export const useScopeLine = (
  container: RefObject<HTMLElement | null>,
  { active, path, dir }: PaneFocus,
): PaneBlocks => {
  const blocks = useMemo(createPaneBlocks, []);
  const enabled = useUi((state) => state.showCurrentBlock);
  const focusRef = useRef<PaneFocus>({ active, path, dir });
  focusRef.current = { active, path, dir };
  const refocusRef = useRef<(() => void) | null>(null);

  useEffect(() => {
    const root = container.current;
    if (!root || !enabled) return undefined;
    const line = createScopeLine(root, blocks.tableOf, blocks.textOf);

    /** Where the pointer is, while it is over the pane. */
    let pointer: { x: number; y: number } | null = null;
    /** The focused line moved after it did: rows passing under it are no pointing. */
    let resting = false;
    let focused: ScopeSpot | null = null;
    const refocus = (): void => {
      const next = focusedSpot(root, useUi.getState(), focusRef.current);
      if (
        next?.path === focused?.path &&
        next?.side === focused?.side &&
        next?.line === focused?.line
      )
        return;
      focused = next;
      resting = true;
      line.focusOn(next);
    };
    refocusRef.current = refocus;

    const onOver = ({ clientX, clientY, target }: PointerEvent): void => {
      const moved = clientX !== pointer?.x || clientY !== pointer.y;
      pointer = { x: clientX, y: clientY };
      if (resting && !moved) return;
      resting = false;
      if (target instanceof Element) line.pointAt(pointedAt(target));
    };
    // Only where it is, except for the first move after a rest, which may be within one element.
    const onMove = (event: PointerEvent): void => {
      if (resting) onOver(event);
      else pointer = { x: event.clientX, y: event.clientY };
    };
    const onLeave = (): void => {
      pointer = null;
      line.pointAt(null);
    };

    let stopWaiting: (() => void) | null = null;
    const onScroll = (): void => {
      if (stopWaiting) return;
      line.scrollStarted();
      stopWaiting = onGestureIdle(() => {
        stopWaiting = null;
        const under =
          pointer && typeof document.elementFromPoint === "function"
            ? document.elementFromPoint(pointer.x, pointer.y)
            : null;
        const pointed = under && root.contains(under) ? pointedAt(under) : null;
        line.scrollSettled(pointed);
        // Moved during a scroll that began with the focused line in charge.
        if (pointed && !resting) line.pointAt(pointed);
      });
    };

    const observer = new MutationObserver((records) => line.changed(records));
    observer.observe(root, { childList: true, subtree: true });
    const stopBlocks = blocks.onChange((changed) => {
      refocus();
      line.published(changed);
    });
    const stopFocus = useUi.subscribe((state, prev) => {
      if (state.focusLine !== prev.focusLine || state.path !== prev.path) refocus();
    });
    root.addEventListener("pointermove", onMove, { passive: true });
    root.addEventListener("pointerover", onOver);
    root.addEventListener("pointerleave", onLeave);
    root.addEventListener("scroll", onScroll, { passive: true });
    refocus();
    return () => {
      root.removeEventListener("pointermove", onMove);
      root.removeEventListener("pointerover", onOver);
      root.removeEventListener("pointerleave", onLeave);
      root.removeEventListener("scroll", onScroll);
      stopFocus();
      stopBlocks();
      stopWaiting?.();
      observer.disconnect();
      refocusRef.current = null;
      line.dispose();
    };
  }, [container, enabled, blocks]);

  // Another panel became the active one, or the pane shows another file.
  useEffect(() => refocusRef.current?.(), [active, path, dir]);

  return blocks;
};

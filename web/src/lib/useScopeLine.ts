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
import { blockTable, type BlockTable } from "./blockTable.ts";
import { onGestureIdle } from "./gesture.ts";
import { decodeHtmlText } from "./markRanges.ts";
import { createScopeLine, spotAt, type ScopeSpot } from "./scopeLine.ts";
import type { HighlightRepoRef } from "./useBlobHighlight.ts";
import { useFileBlocks } from "./useFileBlocks.ts";

/** A file's sides as its rows have them: every line's HTML, and the blocks. */
interface FileSides {
  lines: Record<Side, readonly string[] | null>;
  blocks: Record<Side, readonly CodeBlock[] | null>;
}

/** The blocks of the files a pane shows, by the path their tables have. */
export interface PaneBlocks {
  /** Returns the withdrawal. */
  publish: (path: string, sides: FileSides) => () => void;
  tableOf: (path: string, side: Side) => BlockTable | null;
  textOf: (path: string, side: Side, line: number) => string | null;
  /** Called when a file's blocks or rows changed. Returns the unsubscription. */
  onChange: (listener: () => void) => () => void;
}

const createPaneBlocks = (): PaneBlocks => {
  const files = new Map<string, FileSides>();
  const listeners = new Set<() => void>();
  return {
    publish: (path, sides) => {
      files.set(path, sides);
      for (const listener of listeners) listener();
      return () => {
        if (files.get(path) === sides) files.delete(path);
      };
    },
    tableOf: (path, side) => {
      const blocks = files.get(path)?.blocks[side];
      return blocks ? blockTable(blocks) : null;
    },
    textOf: (path, side, line) => {
      const html = files.get(path)?.lines[side]?.[line - 1];
      return html === undefined ? null : decodeHtmlText(html);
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
const blocksWanted = (state: UiState): boolean => state.showCurrentBlock;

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
}: {
  /** The table's `data-path`. */
  path: string;
  file: DiffFile;
  revs: DiffResponse["revs"] | null;
  highlighted: { left: readonly string[] | null; right: readonly string[] | null };
  placeholder: boolean;
  repo?: HighlightRepoRef;
}): null => {
  const pane = useContext(PaneBlocksContext);
  const enabled = useUi(blocksWanted) && pane !== null;
  const { left, right } = useFileBlocks(file, revs, highlighted, { placeholder, enabled, repo });
  // `file` too: other rows in the same cells need painting again, whatever the blocks.
  useLayoutEffect(
    () =>
      pane?.publish(path, {
        lines: { LEFT: highlighted.left, RIGHT: highlighted.right },
        blocks: { LEFT: left, RIGHT: right },
      }),
    [pane, path, file, highlighted, left, right],
  );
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

/** Whether rows or a line's HTML changed, and not a card, a form or the line actions in a cell. */
const changedCode = ({ target }: MutationRecord): boolean => {
  const cell = target instanceof Element ? target.closest("td") : null;
  return cell === null || cell.hasAttribute("data-code-cell");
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
    /** Where it was when the focused line moved: still there, it is resting, not pointing. */
    let resting: { x: number; y: number } | null = null;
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
      resting = pointer;
      line.focusOn(next);
    };
    refocusRef.current = refocus;

    const onMove = ({ clientX, clientY }: PointerEvent): void => {
      pointer = { x: clientX, y: clientY };
    };
    const onOver = (event: PointerEvent): void => {
      onMove(event);
      if (event.clientX === resting?.x && event.clientY === resting.y) return;
      resting = null;
      // Between lines (a comment, a hunk header) the last one stays pointed at.
      const spot = event.target instanceof Element ? spotAt(event.target) : null;
      if (spot) line.pointAt(spot);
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
        line.scrollSettled(under && root.contains(under) ? spotAt(under) : null);
      });
    };

    const observer = new MutationObserver((records) => {
      if (records.some(changedCode)) line.repaint();
    });
    observer.observe(root, { childList: true, subtree: true });
    const stopBlocks = blocks.onChange(() => {
      refocus();
      line.repaint();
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

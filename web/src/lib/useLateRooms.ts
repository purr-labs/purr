// Room for a file whose blocks came after its rows were displayed: above the hunks the reader hasn't
// reached, where nothing they see can move.
import type { DiffFile, DiffHunk, DiffResponse } from "@purr/api-types";
import { createContext, useCallback, useContext, useEffect, useRef, type RefObject } from "react";

import { isGestureActive, onGestureIdle } from "./gesture.ts";
import { cssEscape } from "./cssEscape.ts";
import { firstEndingBelow } from "./panels.ts";
import { EVERY_HUNK, hunkStart, NO_HUNK, roomFileKey, type GivenRoom } from "./pinRoom.ts";
import type { HighlightRepoRef } from "./useBlobHighlight.ts";
import { useCachedFileBlocks, type FileBlocks, type SettledBlocks } from "./useFileBlocks.ts";
import { PaneRoomsContext, readyBlocks, type Highlighted, type PaneRooms } from "./useFileRoom.ts";

interface LateFile {
  key: string;
  /** Its table's `data-path`. */
  path: string;
  hunks: readonly DiffHunk[];
  blocks: SettledBlocks;
  pane: PaneRooms;
}

/** Leaves a file for the pane to give room to. Returns what takes it back. */
export const LateRoomsContext = createContext<((file: LateFile) => () => void) | null>(null);

/** How long the pane has been still: the steps of a wheel are scrolls of their own. */
const STILL_MS = 150;

/** After which hunk the first one is that starts at or below `bottom`. */
export const roomBelow = (
  root: HTMLElement,
  { path, hunks }: Pick<LateFile, "path" | "hunks">,
  bottom: number,
): number => {
  const heads = root.querySelectorAll(
    `table[data-path="${cssEscape(path)}"] > tbody > tr[data-hunk-head]`,
  );
  // Its rows are another diff's.
  if (heads.length !== hunks.length) return NO_HUNK;
  // The headers themselves stick to the top of the pane.
  const chunks = [...heads].map((head) => head.parentElement!);
  let first = firstEndingBelow(chunks, bottom);
  if (first < chunks.length && chunks[first]!.getBoundingClientRect().top < bottom) first++;
  if (first === chunks.length) return NO_HUNK;
  return first === 0 ? EVERY_HUNK : hunkStart(hunks[first - 1]!);
};

/**
 * Decides the pane's late files, by what is visible once nothing moves the pane. The geometry is
 * read once for all that are waiting, and their rows change in the same task.
 */
export const useLateRooms = (
  container: RefObject<HTMLElement | null>,
  /** Something is about to move the pane, or is holding its place. */
  isBusy: () => boolean,
): { add: (file: LateFile) => () => void; lookAgain: () => void } => {
  const isBusyRef = useRef(isBusy);
  isBusyRef.current = isBusy;
  const waiting = useRef(new Map<string, LateFile>());
  const stopWaiting = useRef<(() => void) | null>(null);

  const lookAgain = useCallback((): void => {
    stopWaiting.current?.();
    stopWaiting.current = null;
    if (waiting.current.size === 0) return;
    const stopListening = onGestureIdle(lookAgain);
    const timer = setTimeout(() => {
      // Its end is listened for.
      if (isGestureActive()) return;
      if (isBusyRef.current()) {
        lookAgain();
        return;
      }
      stopListening();
      stopWaiting.current = null;
      const root = container.current;
      // Behind another tab, it is tried again once shown.
      if (!root || root.clientHeight === 0) return;
      const bottom = root.getBoundingClientRect().top + root.clientTop + root.clientHeight;
      const late = new Map<PaneRooms, Map<string, GivenRoom<SettledBlocks>>>();
      for (const file of waiting.current.values()) {
        const { key, blocks, pane } = file;
        const given = late.get(pane) ?? new Map<string, GivenRoom<SettledBlocks>>();
        late.set(pane, given.set(key, { blocks, after: roomBelow(root, file, bottom) }));
      }
      waiting.current.clear();
      for (const [{ decisions, layout }, given] of late) decisions.settle(layout, given);
    }, STILL_MS);
    stopWaiting.current = () => {
      stopListening();
      clearTimeout(timer);
    };
  }, []);

  const add = useCallback(
    (file: LateFile) => {
      waiting.current.set(file.key, file);
      lookAgain();
      return () => {
        if (waiting.current.get(file.key) === file) waiting.current.delete(file.key);
      };
    },
    [lookAgain],
  );
  useEffect(
    () => () => {
      stopWaiting.current?.();
      stopWaiting.current = null;
    },
    [],
  );
  return { add, lookAgain };
};

/** Leaves a displayed file for `useLateRooms` once its blocks are in, if it has been waiting for them. */
export const useLateRoom = ({
  path,
  file,
  revs,
  highlighted,
  placeholder,
  repo,
  blocks: { left, right },
}: {
  path: string;
  file: DiffFile;
  revs: DiffResponse["revs"] | null;
  highlighted: Highlighted;
  placeholder: boolean;
  repo?: HighlightRepoRef;
  /** As far as they are in: a change is looked into. */
  blocks: FileBlocks;
}): void => {
  const pane = useContext(PaneRoomsContext);
  const add = useContext(LateRoomsContext);
  const cachedBlocks = useCachedFileBlocks();
  // After the layout effect in which the rows' own render decides.
  useEffect(() => {
    if (!pane || !add || placeholder || !revs || pane.capacity === 0) return undefined;
    const key = roomFileKey(file);
    if (pane.decisions.answer(key, pane.layout) !== null) return undefined;
    const blocks = readyBlocks(cachedBlocks(file, revs, repo), highlighted);
    return blocks ? add({ key, path, hunks: file.hunks, blocks, pane }) : undefined;
  }, [pane, add, placeholder, path, file, revs, repo, highlighted, left, right, cachedBlocks]);
};

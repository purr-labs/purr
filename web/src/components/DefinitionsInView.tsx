// Has the definitions of the functions on screen ready before any is
// ⌘-clicked: once the pane is still, the blocks of lines its rows fall in are
// asked for whole (`GET definitions`), one request at a time. A block with no
// line shown is not asked for.
import { useEffect, useId, useState, type ReactNode, type RefObject } from "react";

import { cellLocationOf } from "../lib/cellLocation.ts";
import { isGestureActive, onGestureIdle } from "../lib/gesture.ts";
import { createPrefetchQueue } from "../lib/prefetch.ts";
import { useUi } from "../store.ts";
import {
  blockStartOf,
  useAwaitedCode,
  useDefinitionsBlock,
  type DefinitionsBlock,
} from "../queries/definition.ts";

/** How long rows may keep arriving before the pane is looked at. */
const LOOK_DELAY_MS = 100;

/**
 * One queue for every pane, one request at a time: a browser holds few
 * connections to a server, and what a reader waits for must find one free. A
 * block no pane shows any more is dropped, under way or not.
 */
const queue = createPrefetchQueue<DefinitionsBlock>({
  runBatch: (blocks, signal) => Promise.all(blocks.map((block) => block.fetch(signal))),
  batchSize: 1,
});

/**
 * Those of `elements`, laid out one under the other, that are between `top`
 * and `bottom`: the first is found by halves, so a long file costs few reads.
 */
const between = <T extends Element>(
  elements: HTMLCollectionOf<T>,
  top: number,
  bottom: number,
): T[] => {
  let low = 0;
  let high = elements.length;
  while (low < high) {
    const mid = (low + high) >> 1;
    if (elements[mid]!.getBoundingClientRect().bottom > top) high = mid;
    else low = mid + 1;
  }
  const found: T[] = [];
  for (let i = low; i < elements.length; i++) {
    const element = elements[i]!;
    if (element.getBoundingClientRect().top >= bottom) break;
    found.push(element);
  }
  return found;
};

/** The code cells a reader sees in `pane`. Reads layout: only while nothing moves. */
const cellsInView = (pane: HTMLElement): HTMLElement[] => {
  const { top, bottom } = pane.getBoundingClientRect();
  if (bottom <= top) return [];
  return [...pane.querySelectorAll<HTMLTableElement>("table[data-path]")].flatMap((table) => {
    const rect = table.getBoundingClientRect();
    if (rect.bottom <= top || rect.top >= bottom) return [];
    return between(table.tBodies, top, bottom)
      .flatMap((body) => between(body.rows, top, bottom))
      .flatMap((row) => [...row.querySelectorAll<HTMLElement>("td[data-code-cell]")]);
  });
};

export const DefinitionsInView = ({
  paneRef,
}: {
  paneRef: RefObject<HTMLElement | null>;
}): ReactNode => {
  const owner = useId();
  const blockFor = useDefinitionsBlock();
  const awaitedCode = useAwaitedCode();
  const scope = useUi((state) => state.scope);
  // The pane's element can mount after this, or be swapped.
  const [pane, setPane] = useState<HTMLElement | null>(null);
  useEffect(() => setPane(paneRef.current));

  useEffect(() => {
    if (!pane) return undefined;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let stopWaiting: (() => void) | undefined;
    let isWaitingForCode = false;
    /** When each file in view, at its revision, was first seen there. */
    let shownSince = new Map<string, number>();
    // Rows come by themselves too: a diff that loads, a file opened in the
    // pane, a chunk mounted. Rows a resize alone reveals wait for the next
    // scroll: the reader's place needs the pane's one resize observer to itself.
    const rows = new MutationObserver(() => lookSoon());
    const watch = (): void => rows.observe(pane, { childList: true, subtree: true });
    /** Does nothing more until the reader's hand is still: a scroll mounts rows all the time. */
    const waitForStill = (): void => {
      if (stopWaiting) return;
      clearTimeout(timer);
      timer = undefined;
      rows.disconnect();
      // Asked for again, if still in view, once looked at again.
      queue.dropWaiting(owner);
      stopWaiting = onGestureIdle(() => {
        stopWaiting = undefined;
        watch();
        lookSoon();
      });
    };
    /** Starts nothing more until the code a reader waits for is there: `look` asks again. */
    const waitForCode = (): void => {
      isWaitingForCode = true;
      queue.dropWaiting(owner);
    };
    const look = (): void => {
      timer = undefined;
      if (isGestureActive()) {
        waitForStill();
        return;
      }
      if (awaitedCode.isLoading()) {
        waitForCode();
        return;
      }
      isWaitingForCode = false;
      const blocks = new Map<string, DefinitionsBlock>();
      const shown = new Map<string, number>();
      for (const cell of cellsInView(pane)) {
        const at = cellLocationOf(cell);
        if (!at) continue;
        const { line, surface: _surface, ...file } = at;
        const revision = `${file.commit}\0${file.path}`;
        const since = shown.get(revision) ?? shownSince.get(revision) ?? performance.now();
        shown.set(revision, since);
        const block = blockFor({ ...file, scope, from: blockStartOf(line) }, since);
        if (block) blocks.set(block.id, block);
      }
      shownSince = shown;
      queue.want(owner, [...blocks.values()]);
    };
    const lookSoon = (): void => {
      timer ??= setTimeout(look, LOOK_DELAY_MS);
    };
    const onScroll = (): void => {
      queue.noteScroll();
      if (isGestureActive()) waitForStill();
      else lookSoon();
    };
    pane.addEventListener("scroll", onScroll, { capture: true, passive: true });
    watch();
    const unwatchCode = awaitedCode.watch(waitForCode, () => {
      if (isWaitingForCode) lookSoon();
    });
    lookSoon();
    return () => {
      unwatchCode();
      clearTimeout(timer);
      stopWaiting?.();
      rows.disconnect();
      pane.removeEventListener("scroll", onScroll, true);
      queue.release(owner);
    };
  }, [pane, blockFor, awaitedCode, scope, owner]);

  return null;
};

// The current file goes with a reader who scrolls: once the page is quiet, it is the last one that
// starts in the upper third or above it. Nothing changes while they scroll. That one is current too
// once the stop has lost the file they were at, as more of it is written.
import { useContext, useEffect, useLayoutEffect, useRef, type RefObject } from "react";

import { onReaderScroll } from "../../lib/readerScroll.ts";
import { onNavStart } from "../../navTransaction.ts";
import { useShownWalk } from "../../queries/walkthrough.ts";
import { useUi, type UiState } from "../../store.ts";
import { noteScrolledTo, registerFollower } from "../../walk.ts";
import { DiffScrollerContext } from "../DiffPane.tsx";
import { WalkStopContext } from "../WalkStop.tsx";

/** How long the page is still before the reader is said to be at a file. */
export const QUIET_MS = 100;

/** The part of the page a file has to reach into: all but the lower two thirds. */
const UPPER_THIRD = "0px 0px -66.7% 0px";

/**
 * The section of `page` the reader has before them, as the page lies now; the first one where it is
 * not drawn. The observer below tells of a page that changed only once that is on screen.
 */
export const sectionNow = (page: HTMLElement, sections: Iterable<Element>): Element | null => {
  const own = new Set(sections);
  const inOrder = [...page.querySelectorAll("[data-section-path]")].filter((one) => own.has(one));
  const { top, height } = page.getBoundingClientRect();
  if (height === 0) return inOrder[0] ?? null;
  // They lie one below the other, so only a few are measured, however many there are.
  let [begun, below] = [0, inOrder.length];
  while (below - begun > 1) {
    const middle = Math.floor((begun + below) / 2);
    if (inOrder[middle]!.getBoundingClientRect().top < top + height / 3) begun = middle;
    else below = middle;
  }
  return inOrder[begun] ?? null;
};

export const usePathFollower = ({
  panelId,
  enabled,
  shown,
  sections,
  activate,
}: {
  panelId: string;
  enabled: boolean;
  /** Names the stop and its files: with others there are other sections. */
  shown: string;
  sections: RefObject<Map<string, Element>>;
  /** Makes a file current without moving the page. */
  activate: (path: string) => void;
}): void => {
  const scroller = useContext(DiffScrollerContext);
  const activateRef = useRef(activate);
  activateRef.current = activate;

  const at = useContext(WalkStopContext);
  const { isSettled } = useShownWalk();
  /** Whether the stop goes on without the file that the panel is at; one the filter hides it has. */
  const isLostIn = ({ panels }: Pick<UiState, "panels">): boolean => {
    const panel = panels.panels.find(({ id }) => id === panelId);
    return (
      enabled &&
      isSettled &&
      at?.isCurrent === true &&
      panel?.stop?.id === at.stop.id &&
      panel.path !== null &&
      !at.stop.files.some(({ path }) => path === panel.path)
    );
  };
  const isLost = useUi(isLostIn);
  /** Goes on from that file to the one on screen, which stays where it is. Whether it did. */
  const landRef = useRef((): boolean => false);
  landRef.current = () => {
    const page = scroller?.current;
    if (!page || !isLostIn(useUi.getState())) return false;
    const path = sectionNow(page, sections.current.values())?.getAttribute("data-section-path");
    if (path == null) return false;
    activateRef.current(path);
    noteScrolledTo(panelId, path);
    return true;
  };
  const land = (): (() => void) | undefined => {
    const page = scroller?.current;
    if (!isLost || !page) return undefined;
    // Before the page is drawn, and after its place keeper, whose observer is the older one, put it
    // where it stays without that file.
    const observer = new ResizeObserver(() => {
      observer.disconnect();
      landRef.current();
    });
    observer.observe(page);
    return () => observer.disconnect();
  };
  useLayoutEffect(land, [isLost, shown, scroller, panelId]);
  // In the commit that brings the page as well, there is none to look at before.
  useEffect(land, [isLost, shown, scroller, panelId]);

  useEffect(() => {
    const page = scroller?.current;
    if (!enabled || !page || typeof IntersectionObserver === "undefined") return undefined;
    /** The sections that are in the upper third now, as the browser tells: nothing is measured. */
    const inThird = new Set<Element>();
    let isReaders = false;
    let timer: ReturnType<typeof setTimeout> | null = null;

    const take = (entries: readonly IntersectionObserverEntry[]): void => {
      for (const { target, isIntersecting } of entries) {
        if (isIntersecting) inThird.add(target);
        else inThird.delete(target);
      }
    };
    const observer = new IntersectionObserver(take, { root: page, rootMargin: UPPER_THIRD });
    for (const section of sections.current.values()) observer.observe(section);

    const follow = (): void => {
      if (timer !== null) clearTimeout(timer);
      timer = null;
      if (!isReaders) return;
      take(observer.takeRecords());
      let last: Element | null = null;
      for (const section of inThird) {
        if (!section.isConnected) continue;
        if (
          last === null ||
          (last.compareDocumentPosition(section) & Node.DOCUMENT_POSITION_FOLLOWING) !== 0
        ) {
          last = section;
        }
      }
      const path = last?.getAttribute("data-section-path");
      const ui = useUi.getState();
      const panel = ui.panels.panels.find(({ id }) => id === panelId);
      if (path == null || panel === undefined) return;
      // What is being written or selected belongs to the file it was begun in.
      const isBusy =
        ui.composer !== null ||
        ui.fileComposerPath !== null ||
        ui.lineSelection !== null ||
        ui.noteForm !== null;
      if (panel.path !== path && !isBusy) activateRef.current(path);
      noteScrolledTo(panelId, path);
    };

    const onScroll = (): void => {
      if (!isReaders) return;
      if (timer !== null) clearTimeout(timer);
      timer = setTimeout(follow, QUIET_MS);
    };
    page.addEventListener("scroll", onScroll, { passive: true });
    const stopWatching = onReaderScroll(page, () => {
      isReaders = true;
    });
    // A jump says itself which file it goes to: a reader who does not scroll stays at theirs.
    const stopNav = onNavStart(() => {
      isReaders = false;
      if (timer !== null) clearTimeout(timer);
      timer = null;
    });
    // Nor does one who gives the page another height, as under a picture that they hide.
    const resized =
      typeof ResizeObserver === "undefined"
        ? null
        : new ResizeObserver(() => {
            if (timer !== null) follow();
            isReaders = false;
          });
    resized?.observe(page);
    const unregister = registerFollower(panelId, () => {
      const isLanded = landRef.current();
      if (timer !== null) follow();
      return isLanded;
    });
    return () => {
      if (timer !== null) clearTimeout(timer);
      observer.disconnect();
      resized?.disconnect();
      page.removeEventListener("scroll", onScroll);
      stopWatching();
      stopNav();
      unregister();
    };
  }, [enabled, shown, scroller, sections, panelId]);
};

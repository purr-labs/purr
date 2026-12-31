// The current file goes with a reader who scrolls: once the page is quiet, it is the last one that
// starts in the upper third or above it. Nothing changes while they scroll.
import { useContext, useEffect, useRef, type RefObject } from "react";

import { onReaderScroll } from "../../lib/readerScroll.ts";
import { onNavStart } from "../../navTransaction.ts";
import { useUi } from "../../store.ts";
import { noteScrolledTo, registerFollower } from "../../walk.ts";
import { DiffScrollerContext } from "../DiffPane.tsx";

/** How long the page is still before the reader is said to be at a file. */
export const QUIET_MS = 100;

/** The part of the page a file has to reach into: all but the lower two thirds. */
const UPPER_THIRD = "0px 0px -66.7% 0px";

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
      if (timer !== null) follow();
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

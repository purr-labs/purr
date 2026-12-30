// The current file goes with a reader who scrolls: once the page is quiet, it is the last one that
// starts in the upper third or above it. Nothing changes while they scroll.
import { useContext, useEffect, useRef, type RefObject } from "react";

import { linesInSight } from "../../lib/linesInSight.ts";
import { isPaneScrollKey } from "../../lib/readerPlace.ts";
import { onNavStart } from "../../navTransaction.ts";
import { useUi } from "../../store.ts";
import { noteScrolledTo, registerFollower } from "../../walk.ts";
import { forgetSeen, noteSeen } from "../../walkPictures.ts";
import { DiffScrollerContext } from "../DiffPane.tsx";

/** How long the page is still before the reader is said to be at a file. */
const QUIET_MS = 100;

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
      if (last !== null) noteSeen(panelId, path, linesInSight(page, last));
    };

    const onScroll = (): void => {
      if (!isReaders) return;
      if (timer !== null) clearTimeout(timer);
      timer = setTimeout(follow, QUIET_MS);
    };
    const onGesture = (): void => {
      isReaders = true;
    };
    // On the scrollbar, which is the page's own; a press in a file makes that the current one.
    const onPress = ({ target }: PointerEvent): void => {
      if (target === page) isReaders = true;
    };
    const onKeyDown = (event: KeyboardEvent): void => {
      if (isPaneScrollKey(event.key, event.target instanceof HTMLElement ? event.target : null))
        isReaders = true;
    };
    const options = { passive: true, capture: true } as const;
    page.addEventListener("scroll", onScroll, { passive: true });
    page.addEventListener("wheel", onGesture, options);
    page.addEventListener("touchmove", onGesture, options);
    page.addEventListener("pointerdown", onPress, options);
    // oxlint-disable-next-line purr/shortcut-discipline -- no shortcut: it handles no key, only notes that one scrolled
    document.addEventListener("keydown", onKeyDown, options);
    // A jump says itself which file it goes to.
    const stopNav = onNavStart(() => {
      isReaders = false;
      if (useUi.getState().panels.active === panelId) forgetSeen(panelId);
      if (timer !== null) clearTimeout(timer);
      timer = null;
    });
    const unregister = registerFollower(panelId, () => {
      if (timer !== null) follow();
    });
    return () => {
      if (timer !== null) clearTimeout(timer);
      observer.disconnect();
      page.removeEventListener("scroll", onScroll);
      page.removeEventListener("wheel", onGesture, options);
      page.removeEventListener("touchmove", onGesture, options);
      page.removeEventListener("pointerdown", onPress, options);
      // oxlint-disable-next-line purr/shortcut-discipline -- as above
      document.removeEventListener("keydown", onKeyDown, options);
      stopNav();
      unregister();
    };
  }, [enabled, shown, scroller, sections, panelId]);
};

// Which lines of the current file are on screen, for the pictures that say where the reader is.
// They are read once the page is at rest, after whatever moved them: a scroll, a jump, a fold.
import { useContext, useEffect, type RefObject } from "react";

import { linesInSight } from "../../lib/linesInSight.ts";
import { onReaderScroll } from "../../lib/readerScroll.ts";
import { currentNav, onNavStart } from "../../navTransaction.ts";
import { useUi } from "../../store.ts";
import { forgetSeen, noteSeen } from "../../walkPictures.ts";
import { DiffScrollerContext } from "../DiffPane.tsx";
import { QUIET_MS } from "./usePathFollower.ts";

export const useLinesSeen = ({
  panelId,
  enabled,
  shown,
  sections,
}: {
  panelId: string;
  /** Whether there is a picture to say it in. */
  enabled: boolean;
  /** Names the stop, its files and their versions: with others there are other lines. */
  shown: string;
  sections: RefObject<Map<string, HTMLElement>>;
}): void => {
  const scroller = useContext(DiffScrollerContext);

  useEffect(() => {
    const page = scroller?.current;
    if (!enabled || !page) return undefined;
    let timer: ReturnType<typeof setTimeout> | null = null;
    let isLanded = false;
    let isGone = false;
    const pathNow = (): string | null =>
      useUi.getState().panels.panels.find(({ id }) => id === panelId)?.path ?? null;

    const look = (): void => {
      if (timer !== null) clearTimeout(timer);
      timer = null;
      const path = pathNow();
      const section = path === null ? undefined : sections.current.get(path);
      if (path === null || !section?.isConnected) {
        forgetSeen(panelId);
        return;
      }
      const lines = linesInSight(page, section);
      // Rows come into their own room, which neither scrolls the page nor makes it higher.
      if (lines === null) soon();
      else noteSeen(panelId, path, lines, isLanded);
    };
    const soon = (): void => {
      if (timer !== null) clearTimeout(timer);
      timer = setTimeout(look, QUIET_MS);
    };
    const onceLanded = (): void => {
      const nav = currentNav();
      void nav?.done.then((outcome) => {
        if (isGone || currentNav() !== null) return;
        // One that puts the reader back where they were led them to no line of its own.
        isLanded = outcome === "landed" && nav.kind !== "history";
        look();
      });
    };

    // A pane or rows of another height show other lines, with no scroll.
    const observer = new ResizeObserver(soon);
    observer.observe(page);
    const [first] = sections.current.values();
    if (first?.parentElement) observer.observe(first.parentElement);
    page.addEventListener("scroll", soon, { passive: true });
    const stopWatching = onReaderScroll(page, () => {
      isLanded = false;
    });
    const stopNav = onNavStart(onceLanded);
    const stopPath = useUi.subscribe(({ panels }, before) => {
      if (panels !== before.panels) soon();
    });
    onceLanded();
    soon();
    return () => {
      isGone = true;
      if (timer !== null) clearTimeout(timer);
      observer.disconnect();
      page.removeEventListener("scroll", soon);
      stopWatching();
      stopNav();
      stopPath();
      // What was seen in a file is nothing once it is not on the page.
      forgetSeen(panelId);
    };
  }, [enabled, shown, scroller, sections, panelId]);
};

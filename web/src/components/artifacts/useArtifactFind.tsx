import {
  useCallback,
  useEffect,
  useRef,
  useSyncExternalStore,
  type ReactNode,
  type RefObject,
} from "react";

import { artifactFind, type ArtifactPlace } from "../../lib/artifactFind.ts";
import { createMatchHold } from "../../lib/matchHold.ts";
import { uncollapse, type DisplayedBlock, type Landing } from "../../lib/paneFind.ts";
import { scrollToShow, showSideways } from "../../lib/revealRange.ts";
import { MatchOverlay } from "../MatchOverlay.tsx";

/** The place a search result is about to go to in the version `fingerprint`; null with none. */
export const useAwaitedPlace = (fingerprint: string): ArtifactPlace | null =>
  useSyncExternalStore(
    artifactFind.subscribe,
    useCallback(() => {
      const { destination } = artifactFind.getSnapshot();
      return destination?.id === fingerprint ? destination.to : null;
    }, [fingerprint]),
  );

/** Lets the reader's find search `rootRef`, which shows the version `fingerprint`. */
export const useArtifactFindHost = ({
  rootRef,
  scrollerRef,
  fingerprint,
  locate,
}: {
  rootRef: RefObject<HTMLElement | null>;
  scrollerRef: RefObject<HTMLElement | null>;
  fingerprint: string;
  /** Where a place of the source is in what is shown. */
  locate: (
    place: ArtifactPlace,
    root: Element,
    blocks: readonly DisplayedBlock[],
  ) => Landing | null;
}): void => {
  const latest = useRef(locate);
  latest.current = locate;
  useEffect(() => {
    const root = rootRef.current;
    const scroller = scrollerRef.current;
    if (!root || !scroller) return undefined;
    const hold = createMatchHold(scroller, artifactFind.subscribe);
    const detach = artifactFind.attach({
      id: fingerprint,
      root,
      scroller,
      top: () => scroller.getBoundingClientRect().top,
      reveal: (range, again = () => artifactFind.ranges().current) => {
        if (range.getClientRects().length === 0) return;
        showSideways(range, scroller);
        const { top, bottom } = range.getBoundingClientRect();
        const start = scroller.getBoundingClientRect().top + scroller.clientTop;
        const by = scrollToShow(top, bottom, start, start + scroller.clientHeight);
        if (by !== 0) scroller.scrollTop += by;
        hold.hold(range, () => {
          const found = again();
          // The new text has its details closed again.
          if (found && !found.collapsed) uncollapse(found, root);
          return found;
        });
      },
      release: hold.release,
      locate: (place, blocks) => latest.current(place, root, blocks),
    });
    return () => {
      hold.release();
      detach();
    };
  }, [rootRef, scrollerRef, fingerprint]);
};

/** The marks on what the reader's find matched. Rendered right after `root`. */
export const ArtifactMatches = ({ root }: { root: RefObject<Element | null> }): ReactNode => {
  const ranges = useSyncExternalStore(artifactFind.subscribe, artifactFind.ranges);
  return <MatchOverlay root={root} ranges={ranges} />;
};

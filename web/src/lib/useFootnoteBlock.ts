import { useCallback, useContext, useId } from "react";
import type { MouseEvent } from "react";
import { PlaceKeeperContext } from "./placeKeeper.ts";
import { footnoteHrefTarget } from "./sanitizeHtml.ts";

/**
 * What every surface that shows `markdownBlock` output needs for footnotes, in
 * one place.
 *
 * - `footnoteDocId` names the block's footnote ids (stable while the block is
 *   mounted, unique on the page), so two blocks never collide.
 * - `followFootnote(event, container)` takes a click on a footnote reference or
 *   backlink to its target inside `container` (this block only). The anchor has
 *   no `target`, so left alone the browser sets `location.hash`, which the
 *   router reads as a route to no PR and closes the one being read. This never
 *   touches the hash or history. Returns whether the click was a footnote link.
 */
export const useFootnoteBlock = (): {
  footnoteDocId: string;
  followFootnote: (event: MouseEvent<HTMLElement>, container: HTMLElement | null) => boolean;
} => {
  const footnoteDocId = useId();
  const keeper = useContext(PlaceKeeperContext);
  const followFootnote = useCallback(
    (event: MouseEvent<HTMLElement>, container: HTMLElement | null): boolean => {
      if (event.button !== 0 || container === null) return false;
      const anchor = event.target instanceof HTMLElement ? event.target.closest("a") : null;
      if (!anchor || !container.contains(anchor)) return false;
      const id = footnoteHrefTarget(anchor.getAttribute("href") ?? "");
      if (id === null) return false;
      event.preventDefault();
      // Ids contain `:`, so compare rather than build a selector.
      const target = [...container.querySelectorAll("[id]")].find((node) => node.id === id);
      // Through the pane's place keeper, so the move is not a drift the keeper has not seen.
      if (target) keeper.revealInPane(target, { block: "center" });
      return true;
    },
    [keeper],
  );
  return { footnoteDocId, followFootnote };
};

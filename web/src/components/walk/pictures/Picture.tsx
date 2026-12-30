import { memo, useLayoutEffect, useRef, type FocusEvent, type ReactNode } from "react";
import type { WalkPicture } from "@purr/api-types";
import { ChevronRight } from "lucide-react";
import { css } from "styled-system/css";
import { CUE_WIDTH, revealInPicture } from "../../../lib/pictureScroll.ts";
import { FlowPicture } from "./FlowPicture.tsx";
import type { MarksProps } from "./Mark.tsx";
import { StripPicture } from "./StripPicture.tsx";
import { TablePicture } from "./TablePicture.tsx";
import { TimePicture } from "./TimePicture.tsx";

const frameClass = css({ position: "relative", background: "bg", color: "text" });

const scrollerClass = css({
  // What does not fit scrolls in here, never the page. Its own stack, for the names that stay.
  overflowX: "auto",
  overflowY: "hidden",
  isolation: "isolate",
  // Room for what stands over the edge of a mark.
  paddingBlock: "3",
});

/** Over the edge where the picture goes on: a cut that looked like its end would mislead. */
const moreClass = css({
  position: "absolute",
  insetBlock: "0",
  insetInlineEnd: "0",
  display: "none",
  alignItems: "center",
  justifyContent: "flex-end",
  background: "[linear-gradient(to right, transparent, {colors.bg} 75%)]",
  color: "text",
  pointerEvents: "none",
  "[data-more] > &": { display: "flex" },
  "[data-more]:has(:focus-visible) > &": { display: "none" },
});

/** Marks the frame while there is more of the picture to the right. No state: this runs in a scroll. */
const useMoreCue = (picture: WalkPicture) => {
  const ref = useRef<HTMLDivElement>(null);
  const update = (): void => {
    const scroller = ref.current;
    scroller?.parentElement?.toggleAttribute(
      "data-more",
      scroller.scrollLeft + scroller.clientWidth < scroller.scrollWidth - 1,
    );
  };
  useLayoutEffect(() => {
    const scroller = ref.current;
    if (!scroller) return undefined;
    update();
    // A narrower pane, or a layout made for it, can leave the keyboard's mark out of view.
    const observer = new ResizeObserver(() => {
      const focused = scroller.querySelector(":focus-visible");
      if (focused) revealInPicture(focused);
      update();
    });
    observer.observe(scroller);
    if (scroller.firstElementChild) observer.observe(scroller.firstElementChild);
    return () => observer.disconnect();
  }, [picture]);
  return { ref, onScroll: update };
};

/** The browser leaves a mark that is partly in view where it is, under the names or cut off. */
const revealFocused = ({ target }: FocusEvent): void => {
  if (target.matches(":focus-visible")) revealInPicture(target);
};

/**
 * A picture of a walkthrough. What opens code is a button, everything else is only drawn. In the
 * page it is a table or a list, in the order it is read in, so a screen reader and the keyboard go
 * through the same thing the eye does and no second version of it is needed.
 */
export const Picture = memo(
  ({ picture, ...marks }: { picture: WalkPicture } & MarksProps): ReactNode => {
    const { drawing } = picture;
    const { ref, onScroll } = useMoreCue(picture);
    return (
      <div className={frameClass}>
        <div
          ref={ref}
          role="group"
          aria-label={picture.name}
          data-picture=""
          className={scrollerClass}
          onScroll={onScroll}
          onFocus={revealFocused}
        >
          {drawing.kind === "table" ? (
            <TablePicture drawing={drawing} {...marks} />
          ) : drawing.kind === "timeline" ? (
            <TimePicture drawing={drawing} {...marks} />
          ) : drawing.kind === "flow" ? (
            <FlowPicture drawing={drawing} {...marks} />
          ) : (
            <StripPicture drawing={drawing} {...marks} />
          )}
        </div>
        <div aria-hidden="true" data-cue="" className={moreClass} style={{ width: CUE_WIDTH }}>
          <ChevronRight size={18} strokeWidth={2.5} />
        </div>
      </div>
    );
  },
);

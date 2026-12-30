import { memo, type ReactNode } from "react";
import type { WalkPicture } from "@purr/api-types";
import { css } from "styled-system/css";
import { FlowPicture } from "./FlowPicture.tsx";
import type { MarksProps } from "./Mark.tsx";
import { StripPicture } from "./StripPicture.tsx";
import { TablePicture } from "./TablePicture.tsx";
import { TimePicture } from "./TimePicture.tsx";

const scrollerClass = css({
  // What does not fit scrolls in here, never the page. Its own stack, for the names that stay.
  overflowX: "auto",
  overflowY: "hidden",
  isolation: "isolate",
  // The keyboard brings a mark into view beside the names, not under them.
  // oxlint-disable-next-line @pandacss/prefer-token -- about the widest the names get
  scrollPaddingInlineStart: "[140px]",
  // Room for what stands over the edge of a mark.
  paddingBlock: "3",
  background: "bg",
  color: "text",
});

/**
 * A picture of a walkthrough. What opens code is a button, everything else is only drawn. In the
 * page it is a table or a list, in the order it is read in, so a screen reader and the keyboard go
 * through the same thing the eye does and no second version of it is needed.
 */
export const Picture = memo(
  ({ picture, ...marks }: { picture: WalkPicture } & MarksProps): ReactNode => {
    const { drawing } = picture;
    return (
      <div role="group" aria-label={picture.name} data-picture="" className={scrollerClass}>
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
    );
  },
);

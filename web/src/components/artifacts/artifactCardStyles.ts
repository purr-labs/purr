// The reader card's toolbar row (spec §5.4, F10), shared by the contents that have view
// controls: an HTML artifact's Source / Preview and a Markdown artifact's Markdown / Compare.
// Each renders its own row, so the row exists exactly when the controls do.

import { css } from "styled-system/css";

/** The row's block: under the card's head and notices, a hairline seam under it. */
export const cardToolbarClass = css({
  display: "flex",
  flexDirection: "column",
  gap: "1",
  paddingInline: "3",
  paddingBlock: "1.5",
  borderBottomWidth: "1px",
  borderBottomStyle: "solid",
  borderBottomColor: "hairline",
});

/** The controls, in one line where they fit. */
export const cardToolbarRowClass = css({
  display: "flex",
  flexWrap: "wrap",
  alignItems: "center",
  gap: "2",
  minHeight: "controlSm",
});

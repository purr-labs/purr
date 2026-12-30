import type { ReactNode } from "react";
import { css } from "styled-system/css";
import { countOf, stripLayout, type StripDrawing } from "../../../lib/walkPicture.ts";
import type { MarksProps } from "./Mark.tsx";
import { RowsPicture } from "./RowsPicture.tsx";

const countsClass = css({
  display: "flex",
  justifyContent: "space-between",
  gap: "4",
  paddingInline: "2",
  fontSize: "small",
  lineHeight: "[16px]",
  color: "text.muted",
  fontVariantNumeric: "tabular-nums",
  whiteSpace: "nowrap",
});

export const StripPicture = ({
  drawing,
  ...marks
}: { drawing: StripDrawing } & MarksProps): ReactNode => (
  <RowsPicture
    layout={stripLayout(drawing)}
    corner={drawing.unit}
    head={(from, to, isLast) => (
      <span className={countsClass}>
        <span>{countOf(from)}</span>
        {isLast && <span>{countOf(to)}</span>}
      </span>
    )}
    {...marks}
  />
);

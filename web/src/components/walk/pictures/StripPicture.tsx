import type { ReactNode } from "react";
import { css } from "styled-system/css";
import { stripLayout, type StripDrawing } from "../../../lib/walkPicture.ts";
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
}: { drawing: StripDrawing } & MarksProps): ReactNode => {
  const { counts, ...layout } = stripLayout(drawing);
  return (
    <RowsPicture
      layout={layout}
      corner={counts && drawing.unit}
      head={(column) =>
        counts && (
          <span className={countsClass}>
            <span>{counts[column]}</span>
            {column === counts.length - 2 && <span>{counts.at(-1)}</span>}
          </span>
        )
      }
      {...marks}
    />
  );
};

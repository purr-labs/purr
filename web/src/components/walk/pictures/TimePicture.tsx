import type { ReactNode } from "react";
import { MoveRight } from "lucide-react";
import { css } from "styled-system/css";
import { timeLayout, type TimeDrawing } from "../../../lib/walkPicture.ts";
import type { MarksProps } from "./Mark.tsx";
import { RowsPicture } from "./RowsPicture.tsx";

const timeClass = css({
  display: "inline-flex",
  alignItems: "center",
  gap: "2",
  paddingInline: "2",
  fontSize: "small",
  lineHeight: "[16px]",
  color: "text.muted",
});

export const TimePicture = ({
  drawing,
  ...marks
}: { drawing: TimeDrawing } & MarksProps): ReactNode => (
  <RowsPicture
    layout={timeLayout(drawing)}
    head={(column) =>
      column === 0 ? (
        <span className={timeClass}>
          time <MoveRight size={14} />
        </span>
      ) : null
    }
    {...marks}
  />
);

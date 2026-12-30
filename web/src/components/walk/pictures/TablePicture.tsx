import type { ReactNode } from "react";
import { css, cx } from "styled-system/css";
import { widthFor, type TableDrawing } from "../../../lib/walkPicture.ts";
import { Mark, type MarksProps } from "./Mark.tsx";

const tableClass = css({
  borderCollapse: "separate",
  borderSpacing: "0",
  fontSize: "caption",
  maxWidth: "full",
});

const headClass = css({
  paddingBlock: "2",
  paddingInline: "5.5",
  textAlign: "start",
  verticalAlign: "bottom",
  fontWeight: "medium",
  lineHeight: "[16px]",
  color: "text.muted",
});

const cellClass = css({
  // A height for the mark in it to fill; a table cell grows to its content all the same.
  height: "[1px]",
  paddingBlock: "3",
  paddingInline: "2",
  borderTopWidth: "1px",
  borderTopStyle: "solid",
  borderTopColor: "hairline",
  verticalAlign: "middle",
  textAlign: "start",
  fontWeight: "normal",
});

/** The first column stays while the others scroll by, unless it would leave them no room. */
const staysClass = css({ position: "sticky", left: "0", zIndex: "canvasCard", background: "bg" });
const MOST_THAT_STAYS = 190;

/** A cell's words wrap to about three lines before the table scrolls. */
const columnWidth = (texts: readonly string[]): number =>
  Math.max(84, ...texts.map((text) => widthFor(text, 3))) + 36;

export const TablePicture = ({
  drawing,
  ...marks
}: { drawing: TableDrawing } & MarksProps): ReactNode => {
  const widths = drawing.columns.map((column, x) =>
    columnWidth([column, ...drawing.rows.map((row) => row[x]?.text ?? "")]),
  );
  const classFor = (x: number, own: string): string =>
    cx(own, x === 0 && widths[0]! <= MOST_THAT_STAYS && staysClass);
  return (
    <table className={tableClass}>
      <thead>
        <tr>
          {drawing.columns.map((column, x) => (
            <th
              // oxlint-disable-next-line react/no-array-index-key -- a cell is known by where it is
              key={x}
              scope="col"
              className={classFor(x, headClass)}
              style={{ minWidth: widths[x] }}
            >
              {column}
            </th>
          ))}
        </tr>
      </thead>
      <tbody>
        {drawing.rows.map((row, y) => (
          // oxlint-disable-next-line react/no-array-index-key -- as above
          <tr key={y}>
            {row.map((mark, x) => {
              const Cell = x === 0 ? "th" : "td";
              return (
                // oxlint-disable-next-line react/no-array-index-key -- as above
                <Cell
                  key={x}
                  scope={x === 0 ? "row" : undefined}
                  className={classFor(x, cellClass)}
                >
                  <Mark mark={mark} shape="cell" {...marks} />
                </Cell>
              );
            })}
          </tr>
        ))}
      </tbody>
    </table>
  );
};

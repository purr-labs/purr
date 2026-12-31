import type { ReactNode } from "react";
import { css, cva } from "styled-system/css";
import { Words } from "@/ui";
import {
  SMALL_PX,
  widthFor,
  wrapped,
  type RowMark,
  type RowsLayout,
} from "../../../lib/walkPicture.ts";
import { Mark, type MarksProps } from "./Mark.tsx";

const gridClass = css({
  display: "grid",
  minWidth: "full",
  width: "[max-content]",
  maxWidth: "full",
  listStyle: "none",
  padding: "0",
  // oxlint-disable-next-line @pandacss/no-margin-properties -- a list has margins of its own
  margin: "0",
});

const bandClass = css({
  background: "bg.sunken",
  borderRadius: "card",
  // oxlint-disable-next-line @pandacss/no-margin-properties -- the gap between the lanes
  marginBlock: "1",
});

/** Where something starts or ends, down through all rows: what overlaps can be seen. */
const edgeClass = css({
  borderInlineStartWidth: "1px",
  borderInlineStartStyle: "solid",
  borderInlineStartColor: "hairline",
  pointerEvents: "none",
});

const cornerClass = css({
  gridColumn: "1",
  gridRow: "1",
  position: "sticky",
  left: "0",
  zIndex: "canvasCard",
  paddingInlineStart: "4.5",
  background: "bg",
  fontSize: "small",
  lineHeight: "[16px]",
  color: "text.muted",
});

const nameRecipe = cva({
  base: {
    position: "sticky",
    left: "0",
    zIndex: "canvasCard",
    display: "flex",
    alignItems: "center",
    justifyContent: "space-between",
    gap: "4",
    minHeight: "[34px]",
    paddingInlineStart: "4.5",
    paddingInlineEnd: "4",
    background: "bg.sunken",
    // The ring of a mark beside it is not cut off.
    // oxlint-disable-next-line @pandacss/no-margin-properties -- the band behind it goes on
    marginInlineEnd: "1",
    fontSize: "caption",
    lineHeight: "[16px]",
    color: "text.muted",
  },
  variants: {
    isFirst: {
      true: {
        borderTopLeftRadius: "card",
        // oxlint-disable-next-line @pandacss/no-margin-properties -- as the band behind it
        marginBlockStart: "1",
      },
      false: {},
    },
    isLast: {
      true: {
        borderBottomLeftRadius: "card",
        // oxlint-disable-next-line @pandacss/no-margin-properties -- as the band behind it
        marginBlockEnd: "1",
      },
      false: {},
    },
  },
});

const whenRecipe = cva({
  base: { fontSize: "small" },
  variants: { when: { before: { color: "red" }, now: { color: "green" } } },
});

const itemRecipe = cva({
  base: { display: "flex", paddingInline: "1", zIndex: "local" },
  variants: {
    isFirst: { true: { paddingBlockStart: "5" }, false: { paddingBlockStart: "3" } },
    isLast: { true: { paddingBlockEnd: "4.5" }, false: { paddingBlockEnd: "3" } },
  },
});

/** The words of a mark may take this many lines before the picture gets wider. */
const LINES = 3;
/** The least a mark that opens code is wide: "you are here" fits on it. */
const LEAST = 84;

/**
 * A share of the width that grows with what the column stands for. In hundreds: shares that add up
 * to less than 1 would leave room over.
 */
const shareOf = (part: number): string =>
  `minmax(min-content, ${Math.max(2, part * 100).toFixed(2)}fr)`;

/** The room the words and the note of a mark need, with its padding and the gap to the next one. */
const leastWidth = ({ mark, note = "" }: RowMark): number =>
  Math.max(
    LEAST,
    widthFor(mark.text, LINES) + (mark.tone ? 17 : 0) + 20,
    wrapped(note, 0, SMALL_PX).width + 22,
  ) + 4;

/**
 * Marks in rows over columns they share. The browser gives each column the room its words need, so
 * no word is cut however short what it stands for is, and the rest by how long that is.
 */
export const RowsPicture = ({
  layout,
  corner,
  head,
  ...marks
}: {
  layout: RowsLayout;
  /** What stands over the names, and over each column. */
  corner?: ReactNode;
  head: (column: number) => ReactNode;
} & MarksProps): ReactNode => {
  const { columns, rows } = layout;
  const isFirstOf = (row: number): boolean => rows[row - 1]?.lane !== rows[row]!.lane;
  const isLastOf = (row: number): boolean => rows[row + 1]?.lane !== rows[row]!.lane;
  return (
    <ul
      role="list"
      className={gridClass}
      // The last two pixels are for the ring of the last mark.
      style={{ gridTemplateColumns: `auto ${columns.map(shareOf).join(" ")} 2px` }}
    >
      {rows.map(({ lane }, row) =>
        isFirstOf(row) ? (
          <li
            key={`band:${String(lane)}`}
            aria-hidden="true"
            className={bandClass}
            style={{
              gridColumn: "1 / -1",
              gridRow: `${String(row + 2)} / span ${isLastOf(row) ? "1" : "2"}`,
            }}
          />
        ) : null,
      )}
      {corner && (
        <li aria-hidden="true" data-stays="" className={cornerClass}>
          {corner}
        </li>
      )}
      {columns.map((_, column) => (
        <li
          // oxlint-disable-next-line react/no-array-index-key -- a column is known by where it is
          key={`column:${String(column)}`}
          aria-hidden="true"
          style={{ gridColumn: column + 2, gridRow: 1 }}
        >
          {head(column)}
        </li>
      ))}
      {columns.slice(1).map((_, column) => (
        <li
          // oxlint-disable-next-line react/no-array-index-key -- as above
          key={`edge:${String(column)}`}
          aria-hidden="true"
          className={edgeClass}
          style={{ gridColumn: column + 3, gridRow: `1 / ${String(rows.length + 2)}` }}
        />
      ))}
      {rows.map(({ name, when, lane }, row) => (
        <li
          key={`name:${String(lane)}:${when ?? ""}`}
          aria-hidden="true"
          data-name=""
          data-stays=""
          className={nameRecipe({ isFirst: isFirstOf(row), isLast: isLastOf(row) })}
          style={{ gridColumn: 1, gridRow: row + 2 }}
        >
          <span>
            <Words>{name}</Words>
          </span>
          {when && <span className={whenRecipe({ when })}>{when}</span>}
        </li>
      ))}
      {layout.marks.map((it) => (
        <li
          key={it.key}
          className={itemRecipe({
            isFirst: isFirstOf(it.row),
            isLast: isLastOf(it.row + it.rows - 1),
          })}
          style={{
            gridColumn: `${String(it.from + 2)} / ${String(it.to + 2)}`,
            gridRow: `${String(it.row + 2)} / span ${String(it.rows)}`,
            minWidth: leastWidth(it),
          }}
        >
          <Mark mark={it.mark} shape="box" context={it.context} note={it.note} {...marks} />
        </li>
      ))}
    </ul>
  );
};

import type { ReactNode } from "react";
import { css, cva } from "styled-system/css";
import { widthFor, type RowsLayout } from "../../../lib/walkPicture.ts";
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

const whenClass = css({ fontSize: "small", color: "text", fontWeight: "medium" });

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
const shareOf = (length: number, total: number): string =>
  `minmax(min-content, ${Math.max(2, (length / total) * 100).toFixed(2)}fr)`;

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
  head: (from: number, to: number, isLast: boolean) => ReactNode;
} & MarksProps): ReactNode => {
  const { edges, rows } = layout;
  const total = edges.at(-1)! - edges[0]!;
  const isFirstOf = (row: number): boolean => rows[row - 1]?.lane !== rows[row]!.lane;
  const isLastOf = (row: number): boolean => rows[row + 1]?.lane !== rows[row]!.lane;
  return (
    <ul
      role="list"
      className={gridClass}
      style={{
        gridTemplateColumns: `auto ${edges
          .slice(1)
          .map((edge, index) => shareOf(edge - edges[index]!, total))
          .join(" ")}`,
      }}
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
      {corner !== undefined && (
        <li aria-hidden="true" className={cornerClass}>
          {corner}
        </li>
      )}
      {edges.slice(1).map((edge, index) => (
        <li
          key={`column:${String(edge)}`}
          aria-hidden="true"
          style={{ gridColumn: index + 2, gridRow: 1 }}
        >
          {head(edges[index]!, edge, index === edges.length - 2)}
        </li>
      ))}
      {edges.slice(1, -1).map((edge, index) => (
        <li
          key={`edge:${String(edge)}`}
          aria-hidden="true"
          className={edgeClass}
          style={{ gridColumn: index + 3, gridRow: `1 / ${String(rows.length + 2)}` }}
        />
      ))}
      {rows.map(({ name, when, lane }, row) => (
        <li
          key={`name:${String(lane)}:${when ?? ""}`}
          aria-hidden="true"
          data-name=""
          className={nameRecipe({ isFirst: isFirstOf(row), isLast: isLastOf(row) })}
          style={{ gridColumn: 1, gridRow: row + 2 }}
        >
          <span>{name}</span>
          {when && <span className={whenClass}>{when}</span>}
        </li>
      ))}
      {layout.marks.map(({ key, mark, row, rows: span, from, to, context, when }) => (
        <li
          key={key}
          className={itemRecipe({ isFirst: isFirstOf(row), isLast: isLastOf(row + span - 1) })}
          style={{
            gridColumn: `${String(from + 2)} / ${String(to + 2)}`,
            gridRow: `${String(row + 2)} / span ${String(span)}`,
            minWidth: Math.max(LEAST, widthFor(mark.text, LINES) + (mark.tone ? 17 : 0) + 20) + 4,
          }}
        >
          <Mark mark={mark} shape="box" context={context} when={when} {...marks} />
        </li>
      ))}
    </ul>
  );
};

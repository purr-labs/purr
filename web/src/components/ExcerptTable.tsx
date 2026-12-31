import { memo, useMemo, type ReactNode } from "react";
import type { DiffFile, DiffLine, DiffResponse } from "@purr/api-types";
import { escapeHtml } from "@purr/highlight";
import { css, cva } from "styled-system/css";

import type { Excerpt } from "../lib/inbox.ts";
import { sanitizeHtml } from "../lib/sanitizeHtml.ts";
import type { SessionWithRanges } from "../lib/scope.ts";
import { lineHtml, useFileHighlight } from "../lib/useBlobHighlight.ts";

const excerptTableClass = css({
  width: "full",
  borderCollapse: "collapse",
  fontFamily: "mono",
  fontSize: "small",
  lineHeight: "[1.5]",
  background: "bg",
  borderWidth: "1px",
  borderStyle: "solid",
  borderColor: "border.muted",
  borderRadius: "control",
  "& .hl-section, & .hl-strong, & .hl-emphasis": {
    fontWeight: "normal",
    fontStyle: "normal",
  },
});

const excerptCellRecipe = cva({
  base: {
    paddingBlock: "0",
    paddingInline: "3",
    whiteSpace: "pre",
    borderWidth: "0",
  },
  variants: {
    role: {
      num: {
        color: "text.muted",
        textAlign: "right",
        userSelect: "none",
        minWidth: "[2.5em]",
      },
      sign: {
        userSelect: "none",
        width: "[1em]",
        paddingBlock: "0",
        paddingInline: "1",
      },
      code: {
        width: "full",
        overflow: "hidden",
        textOverflow: "ellipsis",
      },
    },
    rowType: {
      context: {},
      add: {},
      del: {},
      meta: {},
    },
    anchor: {
      true: {},
      false: {},
    },
  },
  compoundVariants: [
    {
      rowType: "add",
      role: "num",
      anchor: false,
      css: { background: "add.gutter" },
    },
    {
      rowType: "add",
      role: "sign",
      anchor: false,
      css: { background: "add.gutter" },
    },
    {
      rowType: "add",
      role: "code",
      anchor: false,
      css: { background: "add.bg" },
    },
    {
      rowType: "del",
      role: "num",
      anchor: false,
      css: { background: "del.gutter" },
    },
    {
      rowType: "del",
      role: "sign",
      anchor: false,
      css: { background: "del.gutter" },
    },
    {
      rowType: "del",
      role: "code",
      anchor: false,
      css: { background: "del.bg" },
    },
    {
      anchor: true,
      css: {
        background: "[color-mix(in srgb, {colors.yellow} 22%, transparent)]",
      },
    },
  ],
  defaultVariants: {
    rowType: "context",
    anchor: false,
  },
});

const ExcerptRow = memo(function ExcerptRow({
  row,
  anchor,
  html,
}: {
  row: DiffLine;
  anchor: boolean;
  html: string;
}): ReactNode {
  const innerHtml = useMemo(() => ({ __html: html }), [html]);
  return (
    <tr data-excerpt-type={row.type} data-excerpt-anchor={anchor ? "true" : undefined}>
      <td
        data-excerpt-num=""
        className={excerptCellRecipe({ role: "num", rowType: row.type, anchor })}
      >
        {row.oldNumber ?? ""}
      </td>
      <td
        data-excerpt-num=""
        className={excerptCellRecipe({ role: "num", rowType: row.type, anchor })}
      >
        {row.newNumber ?? ""}
      </td>
      <td
        data-excerpt-sign=""
        className={excerptCellRecipe({ role: "sign", rowType: row.type, anchor })}
      >
        {row.type === "add" ? "+" : row.type === "del" ? "−" : ""}
      </td>
      {/* Never markdown: escaped text first, then sanitized server highlight spans. */}
      <td
        data-excerpt-code=""
        className={excerptCellRecipe({ role: "code", rowType: row.type, anchor })}
        dangerouslySetInnerHTML={innerHtml}
      />
    </tr>
  );
});

/** The lines of `excerpt`, to be read only; `htmls` is each as sanitized HTML. */
export const ExcerptRows = ({
  excerpt,
  htmls,
}: {
  excerpt: Excerpt;
  htmls: readonly string[];
}): ReactNode => (
  <table data-excerpt-table="" className={excerptTableClass}>
    <tbody>
      {excerpt.lines.map((row, index) => {
        const anchor = index >= excerpt.anchorStart && index <= excerpt.anchorEnd;
        return <ExcerptRow key={index} row={row} anchor={anchor} html={htmls[index]!} />;
      })}
    </tbody>
  </table>
);

export interface ExcerptTableProps {
  excerpt: Excerpt;
  /** Diff file + revs + session when the excerpt was sliced from a live `DiffResponse`. */
  file?: DiffFile | null;
  revs?: DiffResponse["revs"] | null;
  session?: SessionWithRanges;
  scope?: string;
}

export const ExcerptTable = ({
  excerpt,
  file = null,
  revs = null,
  session,
  scope = "head",
}: ExcerptTableProps): ReactNode => {
  const needLeft = useMemo(() => excerpt.lines.some((row) => row.type === "del"), [excerpt.lines]);
  const needRight = useMemo(
    () => excerpt.lines.some((row) => row.type === "add" || row.type === "context"),
    [excerpt.lines],
  );
  const highlighted = useFileHighlight(file, revs, false, session, null, {
    scope,
    needLeft,
    needRight,
  });

  const rowHtmls = useMemo(() => {
    const leftPath = file?.oldPath ?? file?.displayPath ?? null;
    const rightPath = file?.path ?? file?.displayPath ?? null;
    return excerpt.lines.map((row) => {
      if (!file || row.type === "meta") {
        return sanitizeHtml(escapeHtml(row.text));
      }
      return sanitizeHtml(
        row.type === "del"
          ? lineHtml(highlighted.left, row.oldNumber, row.text, leftPath)
          : lineHtml(highlighted.right, row.newNumber, row.text, rightPath),
      );
    });
  }, [excerpt.lines, file, highlighted.left, highlighted.right]);

  return <ExcerptRows excerpt={excerpt} htmls={rowHtmls} />;
};

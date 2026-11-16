import type { ReactNode } from "react";
import { css, cva } from "styled-system/css";

import type { Excerpt } from "../lib/inbox.ts";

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

export const ExcerptTable = ({ excerpt }: { excerpt: Excerpt }): ReactNode => {
  return (
    <table data-excerpt-table="" className={excerptTableClass}>
      <tbody>
        {excerpt.lines.map((row, index) => {
          const anchor = index >= excerpt.anchorStart && index <= excerpt.anchorEnd;
          return (
            <tr
              key={index}
              data-excerpt-type={row.type}
              data-excerpt-anchor={anchor ? "true" : undefined}
            >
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
              <td
                data-excerpt-code=""
                className={excerptCellRecipe({ role: "code", rowType: row.type, anchor })}
              >
                {row.text}
              </td>
            </tr>
          );
        })}
      </tbody>
    </table>
  );
};

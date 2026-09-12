import type { ReactNode } from "react";
import type { Excerpt } from "../lib/inbox.ts";

export const ExcerptTable = ({ excerpt }: { excerpt: Excerpt }): ReactNode => {
  return (
    <table className="inbox-excerpt">
      <tbody>
        {excerpt.lines.map((row, index) => (
          <tr
            key={index}
            className={`excerpt-${row.type}${
              index >= excerpt.anchorStart && index <= excerpt.anchorEnd ? " excerpt-anchor" : ""
            }`}
          >
            <td className="excerpt-num">{row.oldNumber ?? ""}</td>
            <td className="excerpt-num">{row.newNumber ?? ""}</td>
            <td className="excerpt-sign">
              {row.type === "add" ? "+" : row.type === "del" ? "−" : ""}
            </td>
            <td className="excerpt-code">{row.text}</td>
          </tr>
        ))}
      </tbody>
    </table>
  );
};

import { useEffect, useRef, useState, type ReactNode, type RefObject } from "react";
import { cva } from "styled-system/css";

const boxRecipe = cva({
  base: {
    minWidth: "[0]",
    minHeight: "[0]",
    overflowY: "auto",
    // The first two go with the words, and are over the shade of an end that is reached.
    background:
      "[linear-gradient(to top, transparent, var(--ground) 50%) top / 100% 20px no-repeat local, linear-gradient(to bottom, transparent, var(--ground) 50%) bottom / 100% 20px no-repeat local, linear-gradient(to top, transparent, {colors.hairline}) top / 100% 8px no-repeat scroll, linear-gradient(to bottom, transparent, {colors.hairline}) bottom / 100% 8px no-repeat scroll]",
    // Inside of it: what is around it cuts what stands out.
    _focusVisible: { outlineOffset: "-2" },
  },
  variants: {
    /** Beside a button over the page, under a title there, or under the name of a file. */
    of: {
      part: { "--ground": "{colors.bg}", flex: "1" },
      stop: { "--ground": "{colors.bg}" },
      // As high as three rows of the file leave it, under its name and the heads between its rows,
      // and never less than a line and what shows that there is more. `leastOfCode` counts on both.
      file: {
        "--ground": "{colors.bg.raised}",
        boxSizing: "border-box",
        borderBottomWidth: "1px",
        borderBottomStyle: "solid",
        borderBottomColor: "hairline",
        maxHeight: "[max(36px, 100cqh - var(--file-section-head-h) - 136px)]",
      },
    },
  },
});

/**
 * Words that scroll where not all of them have room. An edge that hides some has a shade, and the
 * keyboard comes to them then.
 */
export const ScrolledWords = ({
  box: given,
  of,
  label,
  children,
}: {
  box?: RefObject<HTMLDivElement | null>;
  of: "part" | "stop" | "file";
  label: string;
  children: ReactNode;
}): ReactNode => {
  const own = useRef<HTMLDivElement>(null);
  const box = given ?? own;
  const [isCut, setIsCut] = useState(false);
  useEffect(() => {
    const [outer, inner] = [box.current, box.current?.firstElementChild];
    if (!outer || !inner || typeof ResizeObserver === "undefined") return undefined;
    const observer = new ResizeObserver(() =>
      setIsCut(outer.scrollHeight > outer.clientHeight + 1),
    );
    for (const one of [outer, inner]) observer.observe(one);
    return () => observer.disconnect();
  }, [box]);
  return (
    <div
      ref={box}
      className={boxRecipe({ of })}
      {...(isCut ? { tabIndex: 0, role: "group", "aria-label": label } : {})}
    >
      <div>{children}</div>
    </div>
  );
};

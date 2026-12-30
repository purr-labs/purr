// Which lines of a file a reader has on screen, for the picture that says where they are.
import { SECTION_HEAD_ATTRIBUTE } from "./panels.ts";

/** Lines with numbers on one side; `middle` is where the middle of the screen is among them. */
export interface LinesInSight {
  from: number;
  to: number;
  middle: number;
}

const numberIn = (row: Element, key: string): number | null => {
  const [, number] = row.getAttribute(key)?.split(":") ?? [];
  return number === undefined ? null : Number(number);
};

/** The first of `rows` that ends below `edge`: they are one below the other. */
const firstBelow = (rows: readonly Element[], edge: number): number => {
  let [low, high] = [0, rows.length];
  while (low < high) {
    const at = (low + high) >> 1;
    if (rows[at]!.getBoundingClientRect().bottom > edge) high = at;
    else low = at + 1;
  }
  return low;
};

const onSide = (rows: readonly Element[], middle: number, key: string): LinesInSight | null => {
  const lines = rows.flatMap((row, index) => {
    const number = numberIn(row, key);
    return number === null ? [] : [{ number, index }];
  });
  const [first, last] = [lines[0], lines.at(-1)];
  if (first === undefined || last === undefined) return null;
  // Between two lines where the middle row has no number on this side: neither is in the middle.
  const before = lines.findLast(({ index }) => index <= middle);
  const at =
    before === undefined
      ? first.number - 0.5
      : before.index === middle
        ? before.number
        : before.number + 0.5;
  return { from: first.number, to: last.number, middle: at };
};

/**
 * The lines of `section` that can be seen in `page`, before the change and after it. It reads where
 * rows are, so it is for a page at rest.
 */
export const linesInSight = (
  page: Element,
  section: Element,
): Record<"before" | "after", LinesInSight | null> => {
  const { top, bottom } = page.getBoundingClientRect();
  const head = section.firstElementChild;
  const start = head?.hasAttribute(SECTION_HEAD_ATTRIBUTE)
    ? Math.max(top, head.getBoundingClientRect().bottom)
    : top;
  const all = [...section.querySelectorAll("tr[data-left-key], tr[data-right-key]")];
  const from = firstBelow(all, start);
  const rows = all.slice(from, firstBelow(all, bottom) + 1);
  const last = rows.at(-1);
  if (last && last.getBoundingClientRect().top >= bottom) rows.pop();
  const middle = Math.min(rows.length - 1, firstBelow(rows, (start + bottom) / 2));
  return {
    before: onSide(rows, middle, "data-left-key"),
    after: onSide(rows, middle, "data-right-key"),
  };
};

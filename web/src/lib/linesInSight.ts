// Which lines of a file a reader has on screen, for the picture that says where they are.
import { rangeOf, rowsInSight } from "./panels.ts";

/** Lines on one side that stand one after the other, with none left out between them. */
export interface LinesInSight {
  from: number;
  to: number;
  /** Where the middle of the screen is among all that can be seen on this side. */
  middle: number;
}

const SIDES = { before: "left", after: "right" } as const;

/** The numbers a row has on one side: more than one where a text is shown as it is read. */
const numbersOf = (row: Element, side: "left" | "right"): [from: number, to: number] | null => {
  const [, number] = row.getAttribute(`data-${side}-key`)?.split(":") ?? [];
  return number === undefined
    ? rangeOf(row, `data-${side}-range`)
    : [Number(number), Number(number)];
};

const onSide = (
  rows: readonly Element[],
  middleRow: number,
  side: "left" | "right",
): LinesInSight[] => {
  const runs: { from: number; to: number }[] = [];
  let middle: number | null = null;
  for (const [index, row] of rows.entries()) {
    const numbers = numbersOf(row, side);
    if (numbers === null) continue;
    const [from, to] = numbers;
    const last = runs.at(-1);
    if (last !== undefined && from <= last.to + 1) last.to = Math.max(last.to, to);
    else runs.push({ from, to });
    // Between two lines where the middle row has no number on this side: neither is in the middle.
    if (index === middleRow) middle = (from + to) / 2;
    else if (index < middleRow) middle = to + 0.5;
    else middle ??= from - 0.5;
  }
  return runs.map((run) => ({ ...run, middle: middle ?? run.from }));
};

/**
 * The lines of `section` that can be seen in `page`, before the change and after it; null while some
 * of their rows are not there yet. It reads where rows are, so it is for a page at rest.
 */
export const linesInSight = (
  page: Element,
  section: HTMLElement,
): Record<keyof typeof SIDES, LinesInSight[]> | null => {
  const { rows, middle, isWhole } = rowsInSight(section, page.getBoundingClientRect());
  if (!isWhole) return null;
  return {
    before: onSide(rows, middle, SIDES.before),
    after: onSide(rows, middle, SIDES.after),
  };
};

// Keeps the row that the reader is at where it is on screen when rows come above it, or grow. The
// list has to be seen as it was before a change, which React has no hook for: hence a class.
import { Component, type ReactNode, type RefObject } from "react";

interface Props {
  list: RefObject<HTMLElement | null>;
  /** The last thing in the list: room to scroll to where the row was, while the list is short. */
  room: RefObject<HTMLElement | null>;
  /** What the rows are of. Only once that is another one is anything looked at. */
  of: unknown;
  children: ReactNode;
}

interface Kept {
  id: string;
  top: number;
}

/** The rows in their order, each below the one before. */
const rowsOf = (list: HTMLElement): HTMLElement[] => [
  ...list.querySelectorAll<HTMLElement>("[data-walk-row]"),
];

const keptAt = (row: HTMLElement, { top }: DOMRect): Kept => ({
  id: row.dataset["walkRow"] ?? "",
  top,
});

/** The first row that ends below `top`, found by halves: a list can be long, and is drawn often. */
const firstBelow = (list: HTMLElement, top: number): Kept | null => {
  const rows = rowsOf(list);
  let found: Kept | null = null;
  let from = 0;
  let to = rows.length;
  while (from < to) {
    const middle = Math.floor((from + to) / 2);
    const row = rows[middle]!;
    const at = row.getBoundingClientRect();
    if (at.bottom > top) {
      found = keptAt(row, at);
      to = middle;
    } else from = middle + 1;
  }
  return found;
};

/** The row the reader is at while that is in sight, or else the first they see of a list they scrolled. */
const rowToKeep = (list: HTMLElement): Kept | null => {
  const view = list.getBoundingClientRect();
  const current = list.querySelector<HTMLElement>("[data-walk-row][data-current]");
  if (current !== null) {
    const at = current.getBoundingClientRect();
    if (at.bottom > view.top && at.top < view.bottom) return keptAt(current, at);
  }
  return list.scrollTop > 0 ? firstBelow(list, view.top) : null;
};

const putBack = (list: HTMLElement, room: HTMLElement, { id, top }: Kept): void => {
  const row = rowsOf(list).find(({ dataset }) => dataset["walkRow"] === id);
  if (row === undefined) return;
  const to = list.scrollTop + row.getBoundingClientRect().top - top;
  const end = list.scrollTop + room.getBoundingClientRect().top - list.getBoundingClientRect().top;
  room.style.height = `${String(Math.max(0, Math.ceil(to + list.clientHeight - end)))}px`;
  list.scrollTop = to;
};

export class KeepRow extends Component<Props> {
  override getSnapshotBeforeUpdate(before: Props): Kept | null {
    const list = this.props.list.current;
    return before.of === this.props.of || list === null ? null : rowToKeep(list);
  }

  override componentDidUpdate(_props: Props, _state: unknown, kept: Kept | null): void {
    const { list, room } = this.props;
    if (kept !== null && list.current !== null && room.current !== null) {
      putBack(list.current, room.current, kept);
    }
  }

  override render(): ReactNode {
    return this.props.children;
  }
}

import { memo, useLayoutEffect, useRef, type ReactNode } from "react";

import { changePins, emptyPinRow, fillPinRow, focusPane, type PinColumns } from "../lib/pinRow.ts";
import type { RoomRow } from "../lib/pinRoom.ts";

/** One row. `fillPinRow` owns what is in it: React only ever sees it empty. */
const PinRoomRow = memo(function PinRoomRow({
  row,
  view,
  blame,
  moveLane,
}: { row: RoomRow } & PinColumns): ReactNode {
  const ref = useRef<HTMLTableRowElement>(null);
  useLayoutEffect(() => {
    const tr = ref.current;
    if (!tr) return;
    changePins(tr, () => {
      for (const content of row) fillPinRow(tr, content, { view, blame, moveLane });
      if (view !== "split") return;
      for (const side of ["LEFT", "RIGHT"] as const)
        if (!row.some((content) => content.side === side)) emptyPinRow(tr, side);
    });
  }, [row, view, blame, moveLane]);
  useLayoutEffect(() => {
    const tr = ref.current!;
    return () => {
      if (tr.contains(document.activeElement)) focusPane(tr);
    };
  }, []);
  return <tr data-pin-row="" data-pin-room="" ref={ref} />;
});

/** The rows above a hunk that starts inside blocks. */
export const PinRoom = ({
  rows,
  ...columns
}: { rows: readonly RoomRow[] } & PinColumns): ReactNode =>
  rows.map((row, slot) => <PinRoomRow key={slot} row={row} {...columns} />);

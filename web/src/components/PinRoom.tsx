import { memo, useLayoutEffect, useRef, type ReactNode } from "react";

import { emptyPinRow, fillPinRow, type PinColumns } from "../lib/pinRow.ts";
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
    for (const content of row) fillPinRow(tr, content, { view, blame, moveLane });
    if (view === "split") {
      for (const side of ["LEFT", "RIGHT"] as const)
        if (!row.some((content) => content.side === side)) emptyPinRow(tr, side);
    }
    // These rows lead nowhere yet, so they aren't offered as buttons.
    for (const button of tr.querySelectorAll("button")) button.disabled = true;
  }, [row, view, blame, moveLane]);
  return <tr data-pin-row="" data-pin-room="" ref={ref} />;
});

/** The rows above a hunk that starts inside blocks. */
export const PinRoom = ({
  rows,
  ...columns
}: { rows: readonly RoomRow[] } & PinColumns): ReactNode =>
  rows.map((row, slot) => <PinRoomRow key={slot} row={row} {...columns} />);

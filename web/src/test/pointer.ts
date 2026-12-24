import { fireEvent } from "@testing-library/react";

/** Where the test pointer rests, in viewport coordinates. */
const pointer = { clientX: 50, clientY: 50 };

/** What the browser sends when a row appears or scrolls under a pointer that did not move. */
export const slideUnderPointer = (row: HTMLElement): void => {
  fireEvent.mouseEnter(row, pointer);
  fireEvent.mouseMove(row, pointer);
};

/** A real pointer movement: onto `row`, then within it. */
export const movePointerOnto = (row: HTMLElement): void => {
  pointer.clientY += 10;
  slideUnderPointer(row);
  pointer.clientY += 1;
  fireEvent.mouseMove(row, pointer);
};

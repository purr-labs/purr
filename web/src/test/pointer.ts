import { fireEvent } from "@testing-library/react";

/** What WebKit sends when a row appears or scrolls under a resting pointer (Chrome omits the move). */
export const slideUnderPointer = (row: HTMLElement): void => {
  fireEvent.mouseEnter(row);
  fireEvent.mouseMove(row, { movementX: 0, movementY: 0 });
};

/** A real pointer movement straight down onto `row`, delivered as one event. */
export const movePointerOnto = (row: HTMLElement): void => {
  fireEvent.mouseEnter(row);
  fireEvent.mouseMove(row, { movementX: 0, movementY: 4 });
};

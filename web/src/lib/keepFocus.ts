import type { MouseEvent } from "react";

/**
 * For `onMouseDown` around buttons: a click on one does its work, and the keys, Space with them,
 * stay with the page the reader reads.
 */
export const keepFocus = (event: MouseEvent): void => {
  if (event.target instanceof Element && event.target.closest("button, input") !== null) {
    event.preventDefault();
  }
};

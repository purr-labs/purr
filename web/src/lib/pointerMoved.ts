import type { MouseEvent } from "react";

/**
 * Whether a `mousemove` is the pointer really moving. For lists where both the
 * arrow keys and hover move the selection: when a row appears or scrolls under
 * a resting pointer, every browser sends `mouseenter`, and WebKit `mousemove`
 * too, but with no movement. Hover selects on `mousemove` through this check,
 * never on `mouseenter`, or a resting pointer takes the selection from the keys.
 */
export const pointerMoved = (event: MouseEvent): boolean =>
  event.movementX !== 0 || event.movementY !== 0;

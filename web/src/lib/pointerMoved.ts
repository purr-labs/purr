import type { MouseEvent } from "react";

/**
 * Whether a `mousemove` reports the pointer moving. For lists where both the
 * arrow keys and hover move the selection: when a row appears or scrolls under
 * a resting pointer, browsers send `mouseenter`, and WebKit can send `mousemove`
 * too, with zero movement. Hover selects on `mousemove` through this check,
 * never on `mouseenter`, or a resting pointer takes the selection from the keys.
 * A real move can also report zero (the first one into the window); the next
 * one selects.
 */
export const pointerMoved = (event: MouseEvent): boolean =>
  event.movementX !== 0 || event.movementY !== 0;

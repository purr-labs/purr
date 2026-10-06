// Waits, frame by frame, for something to exist in the DOM — a row whose chunk
// is still mounting, a section still expanding — then hands it over, or null
// once the deadline passes. One lookup per frame, never a layout read.

export const whenPresent = <T>(
  find: () => T | null,
  deadlineMs: number,
  done: (found: T | null) => void,
): (() => void) => {
  const found = find();
  if (found !== null) {
    done(found);
    return () => {};
  }
  if (typeof requestAnimationFrame === "undefined") {
    done(null);
    return () => {};
  }
  const until = performance.now() + deadlineMs;
  let frame = 0;
  const tick = (): void => {
    const hit = find();
    if (hit !== null) {
      done(hit);
      return;
    }
    if (performance.now() >= until) {
      done(null);
      return;
    }
    frame = requestAnimationFrame(tick);
  };
  frame = requestAnimationFrame(tick);
  return () => cancelAnimationFrame(frame);
};

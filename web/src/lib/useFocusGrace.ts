// Whether the window has been focused for at least `graceMs` — the tab
// indicator's guard against clearing a dot the instant the user switches
// back to purr (design §4.3): "while the tab is active AND the window is
// focused after a 5-second grace from the moment focus was (re)gained".
// Without the grace, alt-tabbing back would advance the watermark before
// anyone actually read the tab strip.

import { useEffect, useState } from "react";

/**
 * True once the window has held focus for `graceMs` continuously; false the
 * instant it loses focus, and false again for `graceMs` after it regains
 * it. Already-focused at mount counts as long since settled (this is a
 * fresh page load, not "coming back to the window") — only a genuine
 * blur→focus transition re-arms the grace.
 */
export const useFocusGrace = (graceMs: number): boolean => {
  const [settled, setSettled] = useState<boolean>(() => document.hasFocus());

  useEffect(() => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const onFocus = (): void => {
      setSettled(false);
      timer = setTimeout(() => setSettled(true), graceMs);
    };
    const onBlur = (): void => {
      clearTimeout(timer);
      setSettled(false);
    };
    window.addEventListener("focus", onFocus);
    window.addEventListener("blur", onBlur);
    return () => {
      window.removeEventListener("focus", onFocus);
      window.removeEventListener("blur", onBlur);
      clearTimeout(timer);
    };
  }, [graceMs]);

  return settled;
};

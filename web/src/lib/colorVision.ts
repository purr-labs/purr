// Color-vision preference resolution — pure logic, no DOM. Mirrors
// lib/theme.ts's split (pure resolution here, DOM/store wiring in
// ../colorVision.ts) so it's trivially unit-testable. Unlike theme there's
// no "system" tier — no standard media query reports color-vision
// deficiency, so this is a plain on/off choice.

export type ColorVisionPref = "default" | "colorblind";

export const isColorVisionPref = (value: string): value is ColorVisionPref =>
  value === "default" || value === "colorblind";

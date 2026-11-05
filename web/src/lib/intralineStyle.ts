// Intraline emphasis style preference resolution — pure logic, no DOM.
// Mirrors lib/colorVision.ts's split (pure validation here, DOM/store wiring
// in ../intralineStyle.ts) so it is trivially unit-testable.

export type IntralineStylePref = "background" | "outline";

export const isIntralineStylePref = (value: string): value is IntralineStylePref =>
  value === "background" || value === "outline";

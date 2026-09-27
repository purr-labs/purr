/** Escapes a value for use inside a CSS attribute selector's quotes. */
export const cssEscape = (s: string): string =>
  typeof CSS !== "undefined" && CSS.escape ? CSS.escape(s) : s.replace(/["\\]/g, "\\$&");

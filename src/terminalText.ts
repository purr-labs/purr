/**
 * Sanitizes untrusted PR-, GitHub-, or git-derived text written to a terminal.
 *
 * Strips C0 controls (tabs become a space; other C0 controls become U+FFFD),
 * DEL (U+007F), C1 controls (U+0080–U+009F), and bidirectional controls:
 * - U+202A–U+202E (embedding and override controls)
 * - U+2066–U+2069 (directional isolate controls)
 *
 * Bidi controls reverse what a reviewer reads in bidi-capable terminals;
 * GitHub warns on them.
 */
export const terminalSafe = (text: string): string =>
  text.replace(
    // oxlint-disable-next-line no-control-regex -- replaces C0, DEL, C1, and bidi controls for safe terminal rendering
    /[\u0000-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/gu,
    (ch) => (ch === "\t" ? " " : "\uFFFD"),
  );

/**
 * Keeps line breaks, sanitizes each line for safe terminal output.
 */
export const terminalSafeLines = (text: string): string =>
  text.split("\n").map(terminalSafe).join("\n");

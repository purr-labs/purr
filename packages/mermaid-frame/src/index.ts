/**
 * The Mermaid render frame's document and policy (external images spec §6, rev 6): every diagram
 * renders in one hidden frame, sandboxed (`allow-scripts`: an opaque origin), whose only script is
 * the self-contained renderer inline, allowed by its own hash, with no network at all. The server
 * serves it (`GET MERMAID_FRAME_PATH`); the browser tests serve the same document.
 */

/** Where purr serves the frame document. */
export const MERMAID_FRAME_PATH = "/api/mermaid-frame";

/** The frame's policy: its one script, inline styles, local images only, and nothing else. */
export const mermaidFrameCsp = (scriptHash: string): string =>
  [
    "default-src 'none'",
    `script-src 'sha256-${scriptHash}'`,
    "style-src 'unsafe-inline'",
    "img-src data: blob:",
    "font-src data:",
    "connect-src 'none'",
    "frame-src 'none'",
    "form-action 'none'",
    "base-uri 'none'",
    "frame-ancestors 'self'",
    "sandbox allow-scripts",
  ].join("; ");

/**
 * The base text Mermaid measures against: the app's own (`web/src/styles/reset.css`, `tokens.css`),
 * so a diagram lays out in the frame as it did in the app document.
 */
const BASE_STYLE =
  "*,*::before,*::after{box-sizing:border-box}" +
  "html,body{margin:0;padding:0}" +
  'body{font-family:-apple-system,BlinkMacSystemFont,"SF Pro Text","Helvetica Neue",sans-serif;font-size:13px;line-height:1.5}';

const sha256Base64 = async (text: string): Promise<string> => {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  let binary = "";
  for (const byte of new Uint8Array(digest)) binary += String.fromCharCode(byte);
  return btoa(binary);
};

/**
 * The frame document around `script`, and its policy. The script is inline, so it may never
 * close its own element; the browser hashes it as parsed (line endings as LF), so it is
 * normalized before both.
 */
export const mermaidFrameDocument = async (
  script: string,
): Promise<{ html: string; csp: string }> => {
  if (/<\/script/i.test(script)) throw new Error("the frame script would close its own element");
  const text = script.replace(/\r\n?/g, "\n");
  const html = `<!doctype html><html><head><meta charset="utf-8"><style>${BASE_STYLE}</style></head><body><script>${text}</script></body></html>`;
  return { html, csp: mermaidFrameCsp(await sha256Base64(text)) };
};

/** The frame document's headers, beside its content type. */
export const mermaidFrameHeaders = (
  csp: string,
  permissionsPolicy: string,
): Record<string, string> => ({
  "Content-Security-Policy": csp,
  "Permissions-Policy": permissionsPolicy,
  "Referrer-Policy": "no-referrer",
  "Cache-Control": "no-cache",
  "X-Content-Type-Options": "nosniff",
  "Cross-Origin-Resource-Policy": "same-origin",
});

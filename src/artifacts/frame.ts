/**
 * The HTML artifact frame document (spec §5.6, §6). An author's stored HTML is served as a real
 * document at `GET /api/pr/<change>/artifact-frame/<token>`, inside three walls: the iframe's
 * `sandbox="allow-scripts"` (an opaque origin), the CSP below (no network, nothing external), and
 * the CSP's own `sandbox` directive (sandboxed even when opened directly).
 *
 * The token is a purr capability token (AGENTS.md §6), never a GitHub credential: signed by this
 * process and bound to the change, its binding incarnation, the artifact and the exact version.
 * The route serves only what the store holds and makes no GitHub request.
 */

/** What a frame URL's token names. */
export interface FrameToken {
  /** The change's key (`changeKey`: GitHub's legacy key, a local change's locator). */
  readonly change: string;
  /** The binding incarnation the content was read under (a local change has none: a constant). */
  readonly incarnation: string;
  /** The artifact's key. */
  readonly key: string;
  /** The exact version's fingerprint. */
  readonly fingerprint: string;
}

export const isFrameToken = (value: unknown): value is FrameToken =>
  typeof value === "object" &&
  value !== null &&
  "change" in value &&
  typeof value.change === "string" &&
  "incarnation" in value &&
  typeof value.incarnation === "string" &&
  "key" in value &&
  typeof value.key === "string" &&
  "fingerprint" in value &&
  typeof value.fingerprint === "string";

/** The frame document's policy: inline script and style only, no network, no frames, sandboxed. */
export const ARTIFACT_FRAME_CSP =
  "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data: blob:; font-src data:; connect-src 'none'; frame-src 'none'; form-action 'none'; base-uri 'none'; frame-ancestors 'self'; sandbox allow-scripts";

/** Every powerful feature off. */
const PERMISSIONS_POLICY = [
  "camera",
  "microphone",
  "geolocation",
  "clipboard-read",
  "clipboard-write",
  "display-capture",
  "fullscreen",
  "payment",
  "usb",
  "serial",
  "hid",
  "bluetooth",
  "midi",
  "xr-spatial-tracking",
]
  .map((feature) => `${feature}=()`)
  .join(", ");

/** The frame document's headers, beside its content type: on its expired page too. */
export const ARTIFACT_FRAME_HEADERS: Readonly<Record<string, string>> = Object.freeze({
  "Content-Security-Policy": ARTIFACT_FRAME_CSP,
  "Permissions-Policy": PERMISSIONS_POLICY,
  "Referrer-Policy": "no-referrer",
  "Cache-Control": "private, no-store",
  "X-Content-Type-Options": "nosniff",
  "Cross-Origin-Resource-Policy": "same-origin",
});

/**
 * The helper purr adds to the document: link clicks (captured before the author's handlers) go to
 * the parent as `purr-artifact-link` instead of navigating the frame; Escape is forwarded as
 * `purr-artifact-escape`, a convenience only. One IIFE: it defines no globals. The parent treats
 * every message as untrusted (spec §5.6, S11).
 */
export const FRAME_HELPER_SCRIPT =
  "<script>(() => {" +
  'addEventListener("click", (event) => {' +
  "const target = event.target;" +
  'const a = target instanceof Element ? target.closest("a[href]") : null;' +
  "if (a === null) return;" +
  "event.preventDefault();" +
  'parent.postMessage({ type: "purr-artifact-link", href: a.href }, "*");' +
  "}, true);" +
  'addEventListener("keydown", (event) => {' +
  'if (event.key === "Escape") parent.postMessage({ type: "purr-artifact-escape" }, "*");' +
  "}, true);" +
  "})();</script>";

const isHtmlSpace = (c: string | undefined): boolean =>
  c === " " || c === "\t" || c === "\n" || c === "\f" || c === "\r";

/**
 * Where a leading doctype ends in `html`, past a BOM, whitespace and comments; -1 when none leads.
 * Comments end as the HTML parser ends them: `-->`, `--!>`, or the abrupt `<!-->` / `<!--->`.
 * An unterminated comment runs to the end, so nothing follows it.
 */
const leadingDoctypeEnd = (html: string): number => {
  let i = html.startsWith("\uFEFF") ? 1 : 0;
  for (;;) {
    while (isHtmlSpace(html[i])) i += 1;
    if (!html.startsWith("<!--", i)) break;
    if (html.startsWith("<!-->", i)) {
      i += 5;
      continue;
    }
    if (html.startsWith("<!--->", i)) {
      i += 6;
      continue;
    }
    const closes = [html.indexOf("-->", i + 4), html.indexOf("--!>", i + 4)].filter(
      (at) => at !== -1,
    );
    if (closes.length === 0) return -1;
    const close = Math.min(...closes);
    i = close + (html.startsWith("-->", close) ? 3 : 4);
  }
  const doctype = /<!doctype[^>]*>/iy;
  doctype.lastIndex = i;
  return doctype.exec(html) === null ? -1 : doctype.lastIndex;
};

/**
 * `html` with the helper added: right after a leading doctype, so a standards-mode document keeps
 * its mode (S10); prepended when none leads. The author's bytes are otherwise unchanged.
 */
export const insertFrameHelper = (html: string): string => {
  const at = leadingDoctypeEnd(html);
  return at === -1
    ? `${FRAME_HELPER_SCRIPT}${html}`
    : `${html.slice(0, at)}${FRAME_HELPER_SCRIPT}${html.slice(at)}`;
};

/** The page a frame whose version left the store answers (410). */
export const ARTIFACT_FRAME_EXPIRED_HTML =
  "<!doctype html><p>This preview expired. Close it and open the artifact again.</p>";

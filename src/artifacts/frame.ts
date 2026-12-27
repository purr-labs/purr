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
  /** The change's `changeKey`, as signed: compared with a request's own, never used as one. */
  readonly change: string;
  /** The binding incarnation the content was read under (`LOCAL_FRAME_INCARNATION`: none). */
  readonly incarnation: string;
  /** The artifact's key. */
  readonly key: string;
  /** The exact version's fingerprint. */
  readonly fingerprint: string;
}

/** A local change's frame tokens' incarnation: it has no binding. */
export const LOCAL_FRAME_INCARNATION = "local";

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
export const PERMISSIONS_POLICY = [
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
 *
 * The link is the first one on the click's composed path, so a link inside an open shadow root
 * counts (a window listener sees the target retargeted to the host). An SVG `<a>`'s `href` is an
 * `SVGAnimatedString`, which `postMessage` can't clone: its `baseVal` (else its `href` or
 * `xlink:href` attribute) is resolved against the document's base and posted as a string.
 *
 * A page that re-inserts its scripts runs the helper again in the same document, whose listeners
 * then all see each event. The first to see one marks it (`once`), and the others leave it, so a
 * press is still posted once: a second Escape would close the reader behind the Expand sheet. The
 * mark is on the event, not the page: `document.open()` drops the listeners but keeps the globals.
 *
 * An empty href names the frame's own document (its token URL): the click is cancelled and
 * nothing is posted. A fragment-only href (`#part`, after stripping what the URL parser strips: C0
 * controls and space, never NBSP) is a same-document scroll, which loads nothing,
 * so it is left to the frame. `hrefOf` answers null for no link, "" for cancel-only, and
 * `undefined` for a link the frame keeps.
 *
 * Once the document is parsed, the helper reports what decides its colour scheme as
 * `purr-artifact-scheme`: its root's computed `color-scheme`, the content of every
 * `color-scheme` meta in tree order (no computed style shows a meta; the parent picks the first
 * valid one, so the grammar lives in one place), and whether it prefers dark. It reports again,
 * at most once per animation frame and only when that value changed, after a change to the
 * root's or body's attributes or to anything in the head (an author's theme toggle, a style or
 * meta edit), a resize (a `@media` width rule) or a `prefers-color-scheme` change: one
 * MutationObserver and two listeners, all dropped at `pagehide`. Errors never reach the page.
 * The parent paints Chrome's backdrop behind a frame whose used scheme differs from purr's theme,
 * in every engine (WebKit paints none). Author styles are never touched.
 *
 * Liveness, for the parent's navigate-away guard: WebKit fires the frame's `load` for a
 * same-document navigation (a `#part` link, `location.hash`), so a second `load` alone doesn't
 * say the document changed. The helper makes a random nonce as it runs, before any author script,
 * and posts it as `purr-artifact-hello`; it answers a `purr-artifact-ping` from its parent (`n`, a
 * string) with `purr-artifact-pong` carrying that `n` and the nonce. A page the frame navigated to
 * can't know the nonce. `parent` is captured first too: it is a replaceable global, so an author
 * script could otherwise point the pong elsewhere.
 */
export const FRAME_HELPER_SCRIPT =
  "<script>(() => {" +
  "const up = parent;" +
  'const nonce = Array.from(crypto.getRandomValues(new Uint8Array(16)), (b) => b.toString(16).padStart(2, "0")).join("");' +
  'up.postMessage({ type: "purr-artifact-hello", nonce }, "*");' +
  'addEventListener("message", (event) => {' +
  "const data = event.data;" +
  'if (event.source !== up || typeof data !== "object" || data === null) return;' +
  'if (data.type !== "purr-artifact-ping" || typeof data.n !== "string") return;' +
  'up.postMessage({ type: "purr-artifact-pong", n: data.n, nonce }, "*");' +
  "});" +
  "const hrefOf = (node) => {" +
  "let raw = null;" +
  "if (node instanceof HTMLAnchorElement || node instanceof HTMLAreaElement) {" +
  'raw = node.getAttribute("href");' +
  '} else if (node instanceof Element && node.localName === "a" && node.namespaceURI === "http://www.w3.org/2000/svg") {' +
  "const animated = node.href;" +
  'raw = animated && typeof animated.baseVal === "string" && animated.baseVal !== ""' +
  " ? animated.baseVal" +
  ' : (node.getAttribute("href") ?? node.getAttributeNS("http://www.w3.org/1999/xlink", "href"));' +
  "}" +
  "if (raw === null) return null;" +
  // What the URL parser strips (C0 controls and space), not JS trim's Unicode whitespace.
  'const trimmed = raw.replace(/^[\\u0000-\\u0020]+|[\\u0000-\\u0020]+$/g, "");' +
  'if (trimmed === "") return "";' +
  'if (trimmed.startsWith("#")) return undefined;' +
  'try { return new URL(trimmed, document.baseURI).href; } catch { return ""; }' +
  "};" +
  'const seen = Symbol.for("purr-artifact-seen");' +
  "const once = (event) => !event[seen] && (event[seen] = true);" +
  'addEventListener("click", (event) => {' +
  "if (!once(event)) return;" +
  "for (const node of event.composedPath()) {" +
  "const href = hrefOf(node);" +
  "if (href === null) continue;" +
  "if (href === undefined) return;" +
  "event.preventDefault();" +
  'if (href !== "") parent.postMessage({ type: "purr-artifact-link", href }, "*");' +
  "return;" +
  "}" +
  "}, true);" +
  'addEventListener("keydown", (event) => {' +
  'if (event.key === "Escape" && once(event)) parent.postMessage({ type: "purr-artifact-escape" }, "*");' +
  "}, true);" +
  'const dark = matchMedia("(prefers-color-scheme: dark)");' +
  "let last = null;" +
  "let frame = 0;" +
  "const report = () => {" +
  "frame = 0;" +
  "try {" +
  "const root = document.documentElement;" +
  "const message = {" +
  ' type: "purr-artifact-scheme",' +
  " scheme: getComputedStyle(root).colorScheme," +
  " metas: Array.from(document.querySelectorAll('meta[name=\"color-scheme\" i]'), (meta) => meta.content)," +
  " prefersDark: dark.matches," +
  " };" +
  "const key = JSON.stringify(message);" +
  "if (key === last) return;" +
  "last = key;" +
  'parent.postMessage(message, "*");' +
  "} catch {}" +
  "};" +
  "const schedule = () => { try { if (frame === 0) frame = requestAnimationFrame(report); } catch {} };" +
  "const observer = new MutationObserver(schedule);" +
  "const start = () => {" +
  "report();" +
  "const { documentElement: root, head, body } = document;" +
  "if (root) observer.observe(root, { attributes: true });" +
  "if (body) observer.observe(body, { attributes: true });" +
  "if (head) observer.observe(head, { childList: true, subtree: true, characterData: true, attributes: true });" +
  'addEventListener("resize", schedule);' +
  'dark.addEventListener("change", schedule);' +
  "};" +
  'if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", start, { once: true });' +
  " else start();" +
  'addEventListener("pagehide", () => {' +
  "observer.disconnect();" +
  'removeEventListener("resize", schedule);' +
  'dark.removeEventListener("change", schedule);' +
  "cancelAnimationFrame(frame);" +
  "frame = 0;" +
  "}, { once: true });" +
  "})();</script>";

/** HTML whitespace: tab, LF, FF, CR, space. */
const isHtmlSpace = (c: number): boolean =>
  c === 0x09 || c === 0x0a || c === 0x0c || c === 0x0d || c === 0x20;

const DASH = 0x2d;
const GT = 0x3e;
const BANG = 0x21;
const BOM = 0xfeff;
const DOCTYPE = "<!doctype";

/**
 * Where a leading doctype ends in `html`, past a BOM, whitespace and comments; -1 when none leads.
 * Comments end as the HTML parser ends them: `-->`, `--!>`, or the abrupt `<!-->` / `<!--->`.
 * An unterminated comment runs to the end, so nothing follows it.
 *
 * One forward pass: every character is read through `at` a bounded number of times, so a body
 * of many comments costs linear time (an author controls it, up to `MAX_ARTIFACT_BODY_BYTES`).
 * `at` is the character reader; tests pass a counting one to check that bound.
 */
export const leadingDoctypeEnd = (
  html: string,
  at: (index: number) => number = (index) => html.charCodeAt(index),
): number => {
  const n = html.length;
  /** Whether `text` (lower case) is at `index`, ASCII case folded. */
  const isAt = (text: string, index: number): boolean => {
    if (index + text.length > n) return false;
    for (let k = 0; k < text.length; k += 1) {
      const c = at(index + k);
      const folded = c >= 0x41 && c <= 0x5a ? c + 0x20 : c;
      if (folded !== text.charCodeAt(k)) return false;
    }
    return true;
  };
  let i = n > 0 && at(0) === BOM ? 1 : 0;
  for (;;) {
    while (i < n && isHtmlSpace(at(i))) i += 1;
    if (!isAt("<!--", i)) break;
    if (isAt("<!-->", i)) {
      i += 5;
      continue;
    }
    if (isAt("<!--->", i)) {
      i += 6;
      continue;
    }
    // The comment's end: the first `--` followed by `>` or `!>`.
    let j = i + 4;
    let end = -1;
    while (j + 2 < n) {
      if (at(j) === DASH && at(j + 1) === DASH) {
        const next = at(j + 2);
        if (next === GT) {
          end = j + 3;
          break;
        }
        if (next === BANG && j + 3 < n && at(j + 3) === GT) {
          end = j + 4;
          break;
        }
      }
      j += 1;
    }
    if (end === -1) return -1;
    i = end;
  }
  if (!isAt(DOCTYPE, i)) return -1;
  for (let j = i + DOCTYPE.length; j < n; j += 1) if (at(j) === GT) return j + 1;
  return -1;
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

/**
 * The page a frame whose version left the store answers (410). It tells the parent as
 * `purr-artifact-expired`, and the parent puts its own notice and Reload in its place: Reload
 * reads the version's content again, which stores it again (spec §5.6).
 */
export const ARTIFACT_FRAME_EXPIRED_HTML =
  "<!doctype html><p>This preview expired.</p>" +
  '<script>parent.postMessage({ type: "purr-artifact-expired" }, "*");</script>';

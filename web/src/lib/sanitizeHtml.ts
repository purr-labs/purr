// Unit 3 of the rendering pipeline.
//
// This module replaces the retired escape-everything approach in `markdown.ts`.
// Because it sits LAST in the rendering sequence (markdown source -> parser ->
// githubPipeline -> sanitizeHtml), it is purr's definitive security boundary:
// everything emitted by earlier stages, including raw user HTML, markdown-it
// output, and purr's own decoration tags/links, must pass through here.
//
// The policy is strictly deny-by-default:
//   - A fixed, conservative allowlist of elements and attributes.
//   - URL schemes restricted to http, https, mailto, plus purr-internal relative
//     paths starting with `/` (purr's own scoped asset and raw image routes).
//   - data: URIs are explicitly refused even on <img>, overriding DOMPurify's
//     permissive default for images to avoid script smuggling or payload injection.
//   - Class names are filtered by value: only classes emitted by purr or role classes
//     are kept. An attacker cannot borrow purr interface classes (e.g. `toolbar-btn`
//     or `danger-zone`) to spoof host UI chrome in rendered comment bodies.
//   - Inputs are restricted to task-list checkboxes: any non-checkbox input is dropped.

import { ROLE_CLASSES, SWATCH_CLASS, SWATCH_STYLE_RE } from "@purr/highlight";
import DOMPurify from "dompurify";
import type {
  Config,
  UponSanitizeAttributeHookEvent,
  UponSanitizeElementHookEvent,
} from "dompurify";
import { IMAGE_KEY_ATTR, IMAGE_MARK } from "./heldImage.ts";
import { parseSrcset, serializeSrcset } from "./srcset.ts";

/**
 * Fixed allowlist of HTML elements permitted in rendered markdown bodies.
 *
 * Covers standard GFM output constructs (headings, paragraphs, blockquotes, lists,
 * code blocks, inline formatting, links, images, line breaks, thematic breaks),
 * collapsible blocks (<details>/<summary>), strikethrough (<del>), task-list
 * checkboxes (<input>), and table structures.
 *
 * Elements outside this set (such as `<script>`, `<iframe>`, or unknown custom tags)
 * are stripped. Unknown elements have their tag wrappers dropped while retaining
 * their text content per DOMPurify's default `KEEP_CONTENT` semantics.
 */
const ALLOWED_TAGS: string[] = [
  "a",
  "b",
  "blockquote",
  "br",
  "code",
  "del",
  "details",
  "div",
  "em",
  "h1",
  "h2",
  "h3",
  "h4",
  "h5",
  "h6",
  "hr",
  "i",
  "img",
  "input",
  "ins",
  "kbd",
  "li",
  "mark",
  "ol",
  "p",
  "picture",
  "pre",
  "s",
  "source",
  "span",
  "strike",
  "strong",
  "sub",
  "summary",
  "sup",
  "table",
  "tbody",
  "td",
  "th",
  "thead",
  "tr",
  "ul",
];

/**
 * The ids footnotes carry (`user-content-fn-1-<doc>`, `user-content-fnref-1-<doc>:2`, as on GitHub; `<doc>` is per rendered block), and
 * the in-page links that point at them. Nothing else outside the
 * `user-content-` slug rule may be an id.
 */
const FOOTNOTE_ID = "user-content-fn(?:ref)?-\\d+-[a-z0-9]{1,32}(?::\\d+)?";
const FOOTNOTE_ID_RE = new RegExp(`^${FOOTNOTE_ID}$`);
const FOOTNOTE_HREF_RE = new RegExp(`^#${FOOTNOTE_ID}$`);

/** The id a footnote reference or backlink (`href="#user-content-fn…"`) points at, or null. */
export const footnoteHrefTarget = (href: string): string | null =>
  FOOTNOTE_HREF_RE.test(href) ? href.slice(1) : null;

/**
 * Permitted attributes across all elements.
 *
 * Event handlers (onerror, onload, onclick, etc.) are strictly excluded.
 * `style` is rejected for all elements except empty `<span class="color-swatch">`
 * nodes carrying a canonical `--swatch-color:#rrggbb[aa]` value (`SWATCH_STYLE_RE`).
 */
const ALLOWED_ATTR: string[] = [
  "align",
  "alt",
  "checked",
  "class",
  "colspan",
  "disabled",
  "height",
  "href",
  "id",
  "loading",
  "media",
  "open",
  "rowspan",
  "src",
  "srcset",
  "style",
  "title",
  "type",
  "width",
];

/**
 * Attributes from `ALLOWED_ATTR` that represent non-URI values.
 *
 * By default, DOMPurify subjects any attribute not in its internal
 * `URI_SAFE_ATTRIBUTES` allowlist to URI validation via `ALLOWED_URI_REGEXP`.
 * Registering our non-URI allowed attributes here prevents DOMPurify from
 * erroneously evaluating non-URI tokens (e.g. `align="right"` or
 * `type="checkbox"`) as URL targets and dropping them.
 */
const ADD_URI_SAFE_ATTR: string[] = [
  "align",
  "checked",
  "colspan",
  "disabled",
  "height",
  "id",
  "loading",
  "media",
  "open",
  "rowspan",
  "style",
  "type",
  "width",
];

/**
 * Exact class names purr and its pipeline emit into rendered comment bodies.
 *
 * Accepting classes freely would allow hostile comments to mimic purr's own UI
 * affordances (like destructive buttons or toolbar chrome). Only these exact
 * tokens, `hl-fence`, and syntax role classes from `@purr/highlight` are permitted.
 *
 * `mention-link` is intentionally excluded so comment authors cannot forge
 * hovercard triggers (I2). Genuine mentions have `mention-link` re-applied by
 * markdown.ts's per-element decorator after validating text and href against
 * the mention resolver.
 */
const ALLOWED_EXACT_CLASSES = new Set<string>([
  SWATCH_CLASS,
  "comment-image",
  "comment-image-sourced",
  "task-list-item",
  "task-list-item-checkbox",
  "contains-task-list",
  "hl-fence",
  "markdown-alert",
  "markdown-alert-title",
  "markdown-alert-note",
  "markdown-alert-tip",
  "markdown-alert-important",
  "markdown-alert-warning",
  "markdown-alert-caution",
  "md-intraline-del",
  "md-intraline-add",
  "md-form-badge",
  "md-cell-add",
  "md-cell-del",
  "md-source-meta",
  "md-list-item",
  "md-list-continuation",
  ...ROLE_CLASSES,
]);

/**
 * Checks whether an individual class token is permitted.
 *
 * Allows purr's known semantic classes, `hl-fence`, and the syntax role classes
 * from `@purr/highlight`.
 */
const isAllowedClass = (className: string): boolean => ALLOWED_EXACT_CLASSES.has(className);

/**
 * Validates URLs for `href` and `src` attributes.
 *
 * Denies by SCHEME, never by path shape. A URL carrying a scheme may use only
 * `http`, `https` or `mailto`; a URL with no scheme is relative and is allowed.
 *
 * The distinction matters. An allowlist of path shapes (`/…` and `#…` only)
 * silently strips ordinary relative paths like `docs/a.png` and `./rel.png`,
 * and those genuinely reach this module: `SuggestionDiff.tsx` calls `markdown()`
 * with no image resolver at all, and `useImageUrlResolver` returns a relative
 * path untouched when no PR is routed. The strict form dropped images the
 * retired renderer rendered.
 *
 * Strips ASCII and Unicode whitespace/control characters before testing because
 * browsers tolerate internal control characters (e.g. `java\tscript:`) when
 * resolving schemes.
 */
const isAllowedUrl = (url: string): boolean => {
  // oxlint-disable-next-line no-control-regex -- strips ASCII and Unicode control characters that could bypass scheme validation
  const clean = url.replace(/[\u0000-\u0020\u00A0\u1680\u180E\u2000-\u2029\u205F\u3000]/g, "");
  // A scheme is a leading `name:` appearing BEFORE any `/`, `?` or `#`. A colon
  // later in the string (`a/b:c.png`) is an ordinary path character.
  // A protocol-relative URL ("//host/x") has no scheme but is NOT a relative
  // path: the browser resolves it against the page scheme and fetches from an
  // arbitrary third-party host. Backslashes are normalized first because
  // browsers treat "\\\\host" the same way.
  if (/^[/\\]{2}/.test(clean)) return false;
  const scheme = /^([a-zA-Z][a-zA-Z0-9+.-]*):/.exec(clean.split(/[/?#]/, 1)[0] ?? "");
  if (!scheme) return true;
  return /^(?:https?|mailto)$/i.test(scheme[1] ?? "");
};

// Create an isolated DOMPurify instance for Purr's prose sanitizer so its
// prose-specific hooks (e.g. stripping non-swatch `style` attributes) never
// pollute the default `DOMPurify` singleton used internally by libraries like
// Mermaid.
const purify =
  typeof window !== "undefined" && typeof DOMPurify === "function" ? DOMPurify(window) : DOMPurify;

/**
 * Registers a hook on Purr's dedicated prose DOMPurify instance (used by
 * `markdown.ts` for `<ol start>` and trusted parser-emitted `<img>` tracking).
 */
export const addProseSanitizeHook = (
  entryPoint: "beforeSanitizeAttributes" | "afterSanitizeAttributes",
  hookFunction: (node: Element) => void,
): void => {
  if (typeof purify.addHook === "function") {
    purify.addHook(entryPoint, hookFunction);
  }
};

const isCanonicalColorSwatch = (node: Element): boolean =>
  node.tagName.toLowerCase() === "span" &&
  node.childNodes.length === 0 &&
  node.attributes.length === 2 &&
  node.getAttribute("class") === SWATCH_CLASS &&
  SWATCH_STYLE_RE.test(node.getAttribute("style") ?? "");

/** A comment DOMPurify itself would judge unsafe (its `COMMENT_UNSAFE`): left to it. */
const MARKUP_IN_COMMENT = /<[/\w]|^-?>|--!?>|<!-$/;

/**
 * Removes the comments of an allowlisted HTML element whose children are only
 * text and plain comments. No comment survives sanitizing (`#comment` isn't
 * allowed), but DOMPurify's mutation-XSS probe, which runs after this hook,
 * removes an element with no child elements when its text and its markup both
 * look like tags, and a comment's `<!` alone satisfies the markup side. Text
 * such as `&lt;script>` (GFM's tagfilter) or `&lt;b&gt;` beside a comment then
 * erased the element and every word in it. Anything else (an element child, a
 * comment holding markup, foreign content) is left to DOMPurify as it was.
 * Runs in `uponSanitizeElement`, after DOMPurify's DOM-clobbering check, and
 * only on allowlisted tags, none of which can be clobbered (no `form`).
 */
const dropPlainComments = (node: Node): void => {
  if (!(node instanceof Element) || node.namespaceURI !== "http://www.w3.org/1999/xhtml") return;
  let comments: Comment[] | null = null;
  for (let child = node.firstChild; child; child = child.nextSibling) {
    if (child.nodeType === Node.TEXT_NODE) continue;
    if (!(child instanceof Comment) || MARKUP_IN_COMMENT.test(child.data)) return;
    (comments ??= []).push(child);
  }
  if (comments) for (const comment of comments) node.removeChild(comment);
};

// Attribute hook: enforces URL scheme restrictions and class token allowlists.
if (typeof purify.addHook === "function") {
  purify.addHook(
    "uponSanitizeAttribute",
    (_currentNode: Element, hookEvent: UponSanitizeAttributeHookEvent) => {
      // Enforce URL restrictions on link destinations and media sources.
      // DOMPurify allows data: URLs on <img> by default; rejecting here closes that bypass.
      if (hookEvent.attrName === "src" || hookEvent.attrName === "href") {
        if (!isAllowedUrl(hookEvent.attrValue)) {
          hookEvent.keepAttr = false;
        }
      }

      if (hookEvent.attrName === "srcset") {
        const candidates = parseSrcset(hookEvent.attrValue);
        const valid = candidates.length > 0 && candidates.every(({ url }) => isAllowedUrl(url));
        if (!valid) {
          hookEvent.keepAttr = false;
        } else {
          // Only the candidates checked here (a browser drops the rest) stay in the attribute.
          hookEvent.attrValue = serializeSrcset(candidates);
        }
      }

      if (hookEvent.attrName === "id") {
        if (
          !/^user-content-[\p{L}\p{M}\p{N}_-]+$/u.test(hookEvent.attrValue) &&
          !FOOTNOTE_ID_RE.test(hookEvent.attrValue)
        ) {
          hookEvent.keepAttr = false;
        }
      }

      if (hookEvent.attrName === "media") {
        if (!/^\(\s*prefers-color-scheme:\s*(?:dark|light)\s*\)$/i.test(hookEvent.attrValue)) {
          hookEvent.keepAttr = false;
        }
      }

      // Filter class tokens individually. Discard unauthorized classes; if no allowed
      // class remains on the element, drop the class attribute completely.
      if (hookEvent.attrName === "class") {
        const classes = hookEvent.attrValue.trim().split(/\s+/).filter(Boolean);
        const kept = classes.filter(isAllowedClass);
        if (kept.length === 0) {
          hookEvent.keepAttr = false;
        } else {
          hookEvent.attrValue = kept.join(" ");
        }
      }
    },
  );

  // Element hook: restricts <input> elements strictly to task-list checkboxes,
  // and drops plain comments from a text-only element before DOMPurify judges it.
  purify.addHook(
    "uponSanitizeElement",
    (currentNode: Node, hookEvent: UponSanitizeElementHookEvent) => {
      if (hookEvent.tagName === "input" && currentNode instanceof Element) {
        if (currentNode.getAttribute("type")?.toLowerCase() !== "checkbox") {
          currentNode.parentNode?.removeChild(currentNode);
        }
      }
      if (hookEvent.allowedTags[hookEvent.tagName]) dropPlainComments(currentNode);
    },
  );
}

const SANITIZE_CONFIG: Config = {
  ALLOWED_TAGS,
  ALLOWED_ATTR,
  ADD_URI_SAFE_ATTR,
  ALLOW_DATA_ATTR: false,
  ALLOW_ARIA_ATTR: false,
  // Same deny-by-scheme policy as `isAllowedUrl`, expressed for DOMPurify's own
  // pass: an http/https/mailto scheme, OR anything that does not open with a
  // scheme at all (a leading non-letter, or a letter-run not followed by `:`),
  // which is what keeps relative paths like `docs/a.png` intact.
  ALLOWED_URI_REGEXP: /^(?:(?:https?|mailto):|[^a-z]|[a-z+.-]+(?:[^a-z+.:-]|$))/i,
};

/**
 * Sanitizes untrusted HTML into safe HTML for comment bodies and previews.
 *
 * Idempotent: running already-sanitized output through a second time yields
 * identical markup. Empty inputs return empty strings without throwing.
 */
/**
 * A per-element callback invoked during sanitization, after that element's
 * attributes have been cleaned.
 *
 * This exists so a caller can decorate elements WITHOUT parsing the document a
 * second time. `markdown()` needs to resolve image URLs and mark genuine mentions;
 * doing that in its own pass meant parsing and re-serializing the whole document
 * on top of the parse DOMPurify already performs — roughly doubling render cost,
 * and ~2s on a pathological 10k-tag body.
 *
 * Link and image safety attributes (`target="_blank" rel="nofollow noreferrer"` on
 * every `<a>`, `referrerpolicy="no-referrer"` on every `<img>`) are owned solely by
 * the sanitizer's `afterSanitizeAttributes` hook below, not by the decorator.
 *
 * The callback may only set attributes to values the CALLER controls. Anything
 * it writes is not re-validated by the sanitizer, so it must never be used to
 * copy attacker-supplied text into an attribute.
 */
export type ElementDecorator = (element: Element) => void;

export interface SanitizeHtmlOptions {
  /**
   * Rendering mode. Defaults to `"comment"`.
   * In `"file"` mode, in-page `#fragment` links (and inert `<a>` elements with no `href`)
   * omit `target="_blank"` and `rel` so clicking a heading link scrolls within the pane.
   * In `"comment"` mode, every `<a>` carries `target="_blank" rel="nofollow noreferrer"`
   * so clicking a `#fragment` link in a comment never mutates the app window's hash route.
   */
  mode?: "comment" | "file";
  /**
   * Keep an image's mark (`IMAGE_KEY_ATTR`, matching `IMAGE_MARK`, on an `<img>`). Only for markup
   * whose images all came from a first pass, which never lets an authored mark through: never for
   * raw authored HTML.
   */
  keepImageKeys?: true;
}

/**
 * Set for the duration of one synchronous `sanitizeHtml` call. DOMPurify hooks
 * are registered once, globally, so the active decorator has to be reachable
 * from module scope rather than passed through. Safe because `purify.sanitize`
 * is synchronous and the value is always cleared in `finally`.
 */
let activeDecorator: ElementDecorator | null = null;
let activeMode: "comment" | "file" = "comment";
let activeKeepImageKeys = false;
/** The image marks stashed before DOMPurify drops every data-* attribute, put back after. */
const pendingImageMarks = new WeakMap<Element, string>();

if (typeof purify.addHook === "function") {
  purify.addHook("beforeSanitizeAttributes", (node: Node) => {
    if (
      !activeKeepImageKeys ||
      !(node instanceof Element) ||
      node.tagName.toLowerCase() !== "img"
    ) {
      return;
    }
    const key = node.getAttribute(IMAGE_KEY_ATTR);
    if (key !== null && IMAGE_MARK.test(key)) pendingImageMarks.set(node, key);
  });
}

if (typeof purify.addHook === "function") {
  purify.addHook("afterSanitizeAttributes", (node: Node) => {
    if (!(node instanceof Element)) return;
    // Post-condition on `style` and `.color-swatch`: only an empty `<span class="color-swatch"
    // style="--swatch-color:#rrggbb[aa]">` with no other attributes may keep either.
    if (node.hasAttribute("style") || node.classList.contains(SWATCH_CLASS)) {
      if (!isCanonicalColorSwatch(node)) {
        node.removeAttribute("style");
        node.classList.remove(SWATCH_CLASS);
        if (node.classList.length === 0) {
          node.removeAttribute("class");
        }
      }
    }
    // The decorator runs first so a class it adds sits before target/rel.
    activeDecorator?.(node);
    // The sanitizer is the sole owner of link and image safety attributes.
    // Purr sets these, never the author: a raw `rel="opener"` or
    // `target="_self"` would hand the opened page this window, or navigate it.
    const tag = node.tagName.toLowerCase();
    if (tag === "a") {
      const href = node.getAttribute("href");
      if (href !== null && footnoteHrefTarget(href) !== null) {
        // A footnote reference or backlink moves within the page in every mode.
        node.removeAttribute("target");
        node.removeAttribute("rel");
      } else if (activeMode === "file" && (href === null || href.startsWith("#"))) {
        node.removeAttribute("target");
        node.removeAttribute("rel");
      } else {
        node.setAttribute("target", "_blank");
        node.setAttribute("rel", "nofollow noreferrer");
      }
    } else if (tag === "img") {
      node.setAttribute("referrerpolicy", "no-referrer");
      const heldKey = pendingImageMarks.get(node);
      if (heldKey !== undefined) {
        node.setAttribute(IMAGE_KEY_ATTR, heldKey);
        pendingImageMarks.delete(node);
      }
    }
  });
}

export const sanitizeHtml = (
  html: string,
  decorate?: ElementDecorator,
  options?: SanitizeHtmlOptions,
): string => {
  if (!html) return "";
  if (typeof purify.sanitize !== "function") {
    throw new Error("sanitizeHtml requires a DOM window");
  }
  activeDecorator = decorate ?? null;
  activeMode = options?.mode ?? "comment";
  activeKeepImageKeys = options?.keepImageKeys === true;
  try {
    return purify.sanitize(html, SANITIZE_CONFIG);
  } finally {
    activeDecorator = null;
    activeMode = "comment";
    activeKeepImageKeys = false;
  }
};

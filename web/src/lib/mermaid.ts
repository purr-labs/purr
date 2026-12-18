import DOMPurify, { type Config, type DOMPurify as DOMPurifyInstance } from "dompurify";
import type { EffectiveTheme } from "./theme.ts";
import type { FrameThemeVariables } from "./mermaidFrameProtocol.ts";

export interface MermaidThemeKey {
  effective: EffectiveTheme;
  family: string;
}

interface MermaidModule {
  initialize: (config: Record<string, unknown>) => void;
  render: (
    id: string,
    text: string,
    svgContainingElement?: Element,
  ) => Promise<{ svg: string; bindFunctions?: (element: Element) => void }>;
}

const MAX_CACHE_ENTRIES = 128;

/**
 * Returns true when a Markdown fenced code block's info string declares a
 * Mermaid diagram (` ```mermaid `, case-insensitive first token, matching GitHub).
 */
export const isMermaidFenceInfo = (info: string | null | undefined): boolean => {
  if (!info) return false;
  const token = info.trim().split(/\s+/)[0]?.toLowerCase() ?? "";
  return token === "mermaid";
};

/**
 * Isolated DOMPurify instance for Mermaid SVG output.
 *
 * Purr's prose sanitizer (`sanitizeHtml.ts`) registers global hooks on the
 * default `DOMPurify` singleton that strip `style` attributes from every element
 * except `.color-swatch`. Mermaid SVGs rely on inline `style` attributes for
 * layout (`max-width`), fills, strokes, and typography, so we create a dedicated
 * instance with its own SVG-safe hook pipeline.
 */
let svgPurify: DOMPurifyInstance | null = null;

const ALLOWED_LINK_URI_RE = /^https?:\/\//i;
const ALLOWED_FRAGMENT_URI_RE = /^#[a-zA-Z0-9_.:-]+$/;
const CSS_COMMENT_RE = /\/\*[\s\S]*?\*\//g;
const CSS_ESCAPE_RE = /\\([0-9a-fA-F]{1,6})\s?|\\([^\n\r\f0-9a-fA-F])/g;
const DANGEROUS_STYLE_URL_RE = /url\(\s*['"]?\s*(?!#)/i;
const DANGEROUS_STYLE_EXPR_RE = /expression\s*\(|@import|behavior\s*:|-moz-binding\s*:/i;

const decodeCssForCheck = (raw: string): string =>
  raw.replace(CSS_COMMENT_RE, "").replace(CSS_ESCAPE_RE, (_match, hex?: string, ch?: string) => {
    if (hex) {
      const code = Number.parseInt(hex, 16);
      if (Number.isFinite(code) && code > 0 && code <= 0x10ffff) {
        return String.fromCodePoint(code);
      }
      return "";
    }
    return ch ?? "";
  });

const hasDangerousCss = (raw: string): boolean => {
  const normalized = decodeCssForCheck(raw);
  return DANGEROUS_STYLE_URL_RE.test(normalized) || DANGEROUS_STYLE_EXPR_RE.test(normalized);
};

const getSvgPurify = (): DOMPurifyInstance => {
  if (svgPurify) return svgPurify;
  const instance =
    typeof window !== "undefined" && typeof DOMPurify === "function"
      ? DOMPurify(window)
      : DOMPurify;
  if (typeof instance.addHook === "function") {
    instance.addHook("afterSanitizeAttributes", (node: Node) => {
      if (!(node instanceof Element)) return;
      const tag = node.tagName.toLowerCase();
      if (tag === "a") {
        const rawHref = (node.getAttribute("href") ?? node.getAttribute("xlink:href") ?? "").trim();
        node.removeAttribute("xlink:href");
        if (rawHref && ALLOWED_LINK_URI_RE.test(rawHref)) {
          node.setAttribute("href", rawHref);
          node.setAttribute("target", "_blank");
          node.setAttribute("rel", "nofollow noreferrer");
        } else {
          node.removeAttribute("href");
        }
      } else {
        for (const attr of ["href", "xlink:href", "src"] as const) {
          const val = node.getAttribute(attr);
          if (val !== null && !ALLOWED_FRAGMENT_URI_RE.test(val.trim())) {
            node.removeAttribute(attr);
          }
        }
      }
      const style = node.getAttribute("style");
      if (style !== null && hasDangerousCss(style)) {
        node.removeAttribute("style");
      }
    });
  }
  svgPurify = instance;
  return instance;
};

const SVG_SANITIZE_CONFIG: Config = {
  USE_PROFILES: { svg: true, svgFilters: true, html: true },
  ADD_TAGS: ["foreignObject"],
  HTML_INTEGRATION_POINTS: { foreignobject: true },
  FORBID_TAGS: [
    "script",
    "iframe",
    "object",
    "embed",
    "form",
    "input",
    "textarea",
    "select",
    "button",
    "link",
    "meta",
    "base",
    "applet",
    "img",
    "picture",
    "audio",
    "video",
    "source",
    "track",
    "animate",
    "animateMotion",
    "animateTransform",
    "set",
    "mpath",
    "handler",
    "listener",
  ],
  FORBID_ATTR: [
    "onerror",
    "onload",
    "onclick",
    "onmouseover",
    "onfocus",
    "onblur",
    "onmouseenter",
    "onmouseleave",
    "formaction",
    "xlink:actuate",
    "xlink:show",
    "xlink:role",
    "xlink:arcrole",
  ],
  ALLOW_DATA_ATTR: false,
};

const splitCssTopLevel = (input: string, sep: string): string[] => {
  const parts: string[] = [];
  let start = 0;
  let parenDepth = 0;
  let bracketDepth = 0;
  let quote: string | null = null;
  for (let i = 0; i < input.length; i++) {
    const ch = input[i]!;
    if (quote) {
      if (ch === "\\" && i + 1 < input.length) {
        i++;
      } else if (ch === quote) {
        quote = null;
      }
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
    } else if (ch === "(") {
      parenDepth++;
    } else if (ch === ")") {
      parenDepth = Math.max(0, parenDepth - 1);
    } else if (ch === "[") {
      bracketDepth++;
    } else if (ch === "]") {
      bracketDepth = Math.max(0, bracketDepth - 1);
    } else if (ch === sep && parenDepth === 0 && bracketDepth === 0) {
      parts.push(input.slice(start, i));
      start = i + 1;
    }
  }
  parts.push(input.slice(start));
  return parts;
};

const sanitizeCssDeclarations = (body: string): string => {
  const safe: string[] = [];
  for (const rawDecl of splitCssTopLevel(body, ";")) {
    const decl = rawDecl.trim();
    if (!decl) continue;
    if (hasDangerousCss(decl)) continue;
    safe.push(decl);
  }
  return safe.join(";");
};

const scopeSelectorToRoot = (selectorList: string, rootId: string): string => {
  const rootPrefix = `#${rootId}`;
  const alreadyScopedRe = new RegExp(`^#${escapeRegExp(rootId)}(?=[\\s.,:#\\[>+~]|$)`);
  const scoped = splitCssTopLevel(selectorList, ",")
    .map((raw) => raw.trim())
    .filter((sel) => sel.length > 0)
    .map((sel) => {
      if (alreadyScopedRe.test(sel)) return sel;
      // Rewrite document-level selectors (:root, html, body) to the diagram root
      // so they cannot escape the SVG container.
      const normalized = sel.replace(/^(?::root|html|body)(?=$|[\s>+~.:#[])/i, rootPrefix);
      if (alreadyScopedRe.test(normalized)) return normalized;
      return `${rootPrefix} ${normalized}`;
    });
  return scoped.join(", ");
};

const BLOCKED_AT_RULE_RE = /^@(?:import|charset|namespace|font-face|page|property)\b/i;
const NESTED_AT_RULE_RE = /^@(?:media|supports|layer|container)\b/i;
const KEYFRAMES_AT_RULE_RE = /^@(?:-webkit-)?keyframes\b/i;

/**
 * Sanitizes inline `<style>` text inside Mermaid SVGs:
 * - strips CSS comments, `@import`/`@font-face`, external `url(...)` (anything
 *   not targeting a local `#fragment`), `expression()`, `behavior:`, `-moz-binding:`
 * - confines every selector rule to `#<rootId>` so an inline SVG `<style>` can
 *   never restyle Purr's host page chrome.
 */
export const sanitizeSvgStyleText = (cssText: string, rootId: string): string => {
  const cleaned = cssText.replace(CSS_COMMENT_RE, "");
  const out: string[] = [];
  let i = 0;
  const len = cleaned.length;

  const findBlockEnd = (openBraceIdx: number): number => {
    let depth = 0;
    let quote: string | null = null;
    for (let j = openBraceIdx; j < len; j++) {
      const ch = cleaned[j]!;
      if (quote) {
        if (ch === "\\" && j + 1 < len) j++;
        else if (ch === quote) quote = null;
        continue;
      }
      if (ch === '"' || ch === "'") quote = ch;
      else if (ch === "{") depth++;
      else if (ch === "}") {
        depth--;
        if (depth === 0) return j;
      }
    }
    return len;
  };

  while (i < len) {
    while (i < len && /\s/.test(cleaned[i]!)) i++;
    if (i >= len) break;

    // Find next `{` or `;` at top level (respecting quotes)
    let cursor = i;
    let quote: string | null = null;
    while (cursor < len) {
      const ch = cleaned[cursor]!;
      if (quote) {
        if (ch === "\\" && cursor + 1 < len) cursor++;
        else if (ch === quote) quote = null;
      } else if (ch === '"' || ch === "'") {
        quote = ch;
      } else if (ch === "{" || ch === ";") {
        break;
      }
      cursor++;
    }

    if (cursor >= len) break;

    if (cleaned[cursor] === ";") {
      // Statement at-rule (e.g. @import, @charset, @namespace) — always drop.
      i = cursor + 1;
      continue;
    }

    const prelude = cleaned.slice(i, cursor).trim();
    const closeIdx = findBlockEnd(cursor);
    const body = cleaned.slice(cursor + 1, closeIdx);
    i = closeIdx + 1;

    if (!prelude) continue;

    if (prelude.startsWith("@")) {
      if (BLOCKED_AT_RULE_RE.test(prelude) || hasDangerousCss(prelude)) {
        continue;
      }
      if (NESTED_AT_RULE_RE.test(prelude)) {
        const inner = sanitizeSvgStyleText(body, rootId);
        if (inner) out.push(`${prelude}{${inner}}`);
        continue;
      }
      if (KEYFRAMES_AT_RULE_RE.test(prelude)) {
        // Keep keyframes only if their declaration blocks are safe.
        const safeFrames = body.replace(/\{([^{}]*)\}/g, (_m, decls: string) => {
          return `{${sanitizeCssDeclarations(decls)}}`;
        });
        out.push(`${prelude}{${safeFrames}}`);
        continue;
      }
      // Drop any unrecognized at-rule defensively.
      continue;
    }

    const safeDecls = sanitizeCssDeclarations(body);
    if (!safeDecls) continue;
    const scopedSelector = scopeSelectorToRoot(prelude, rootId);
    if (!scopedSelector) continue;
    out.push(`${scopedSelector}{${safeDecls}}`);
  }

  return out.join("\n");
};

/**
 * Sanitizes Mermaid's rendered SVG markup as defense-in-depth on top of
 * `securityLevel: "strict"`. Strips scripts, event handlers, active embeds,
 * external CSS `url(...)` / `@import` subresources, non-fragment resource URIs,
 * and confines `<style>` rules to the diagram's root SVG ID.
 */
export const sanitizeMermaidSvg = (svg: string): string => {
  if (!svg) return "";
  const purified = getSvgPurify().sanitize(svg, SVG_SANITIZE_CONFIG);
  if (!purified || typeof document === "undefined") return purified;

  const host = document.createElement("div");
  host.innerHTML = purified;
  const rootSvg = host.querySelector("svg");
  if (!rootSvg) return purified;

  const styleEls = host.querySelectorAll("style");
  if (styleEls.length === 0) return host.innerHTML;

  let rootId = rootSvg.getAttribute("id")?.trim() ?? "";
  if (!rootId) {
    rootId = "mermaid-root";
    rootSvg.setAttribute("id", rootId);
  }

  for (const styleEl of styleEls) {
    const sanitizedCss = sanitizeSvgStyleText(styleEl.textContent ?? "", rootId);
    if (sanitizedCss) {
      styleEl.textContent = sanitizedCss;
    } else {
      styleEl.remove();
    }
  }

  return host.innerHTML;
};

const escapeRegExp = (value: string): string => value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

const SVG_URL_REF_ATTRS = [
  "style",
  "fill",
  "stroke",
  "marker-start",
  "marker-mid",
  "marker-end",
  "clip-path",
  "mask",
  "filter",
] as const;

/**
 * Rewrites document-wide SVG `id` attributes and their internal references
 * (`#id` in `<style>` elements, `url(#id)` in SVG/style attributes, `href="#id"`,
 * `aria-labelledby`, `aria-describedby`) with a per-mount prefix so multiple
 * instances of a cached diagram (or an open lightbox copy) never collide on DOM
 * IDs — while leaving all text nodes (`<text>`, `<title>`, `<desc>`, labels)
 * completely untouched.
 */
export const scopeSvgIds = (svg: string, rawPrefix: string): string => {
  if (!svg) return svg;
  const prefix = rawPrefix.replace(/[^a-zA-Z0-9_-]/g, "_");
  if (!prefix || typeof document === "undefined") return svg;

  const host = document.createElement("div");
  host.innerHTML = svg;

  const ids = new Set<string>();
  const elementsWithId = host.querySelectorAll("[id]");
  for (const el of elementsWithId) {
    const id = el.getAttribute("id");
    if (id) ids.add(id);
  }
  if (ids.size === 0) return svg;

  const sorted = [...ids].toSorted((a, b) => b.length - a.length);
  const alt = sorted.map(escapeRegExp).join("|");
  const urlRefRe = new RegExp(`(url\\(\\s*['"]?#)(${alt})(['"]?\\s*\\))`, "g");
  const cssSelectorRe = new RegExp(`(#)(${alt})(?=[\\s{.,:#\\[>+~)]|$)`, "g");

  for (const el of elementsWithId) {
    const id = el.getAttribute("id");
    if (id && ids.has(id)) {
      el.setAttribute("id", `${prefix}-${id}`);
    }
  }

  for (const el of host.querySelectorAll("*")) {
    for (const attr of ["href", "xlink:href"] as const) {
      const val = el.getAttribute(attr);
      if (val && val.startsWith("#")) {
        const target = val.slice(1);
        if (ids.has(target)) {
          el.setAttribute(attr, `#${prefix}-${target}`);
        }
      }
    }
    for (const attr of SVG_URL_REF_ATTRS) {
      const val = el.getAttribute(attr);
      if (val && val.includes("#")) {
        el.setAttribute(attr, val.replace(urlRefRe, `$1${prefix}-$2$3`));
      }
    }
    for (const attr of ["aria-labelledby", "aria-describedby"] as const) {
      const val = el.getAttribute(attr);
      if (val) {
        const rewritten = val
          .split(/\s+/)
          .map((tok) => (ids.has(tok) ? `${prefix}-${tok}` : tok))
          .join(" ");
        el.setAttribute(attr, rewritten);
      }
    }
    if (el.tagName.toLowerCase() === "style" && el.textContent) {
      el.textContent = el.textContent
        .replace(urlRefRe, `$1${prefix}-$2$3`)
        .replace(cssSelectorRe, `$1${prefix}-$2`);
    }
  }

  return host.innerHTML;
};

const readCssVar = (name: string, fallback: string): string => {
  if (typeof document === "undefined" || typeof getComputedStyle !== "function") {
    return fallback;
  }
  const value = getComputedStyle(document.documentElement).getPropertyValue(name).trim();
  return value || fallback;
};

export const buildThemeVariables = (effective: EffectiveTheme): FrameThemeVariables => {
  const isDark = effective === "dark";
  const bg = readCssVar("--bg", isDark ? "#0d1117" : "#ffffff");
  const bgSunken = readCssVar("--bg-sunken", isDark ? "#161b22" : "#f6f8fa");
  const bgRaised = readCssVar("--bg-raised", isDark ? "#161b22" : "#ffffff");
  const text = readCssVar("--text", isDark ? "#e6edf3" : "#1f2328");
  const textMuted = readCssVar("--text-muted", isDark ? "#8b949e" : "#59636e");
  const border = readCssVar("--border", isDark ? "#30363d" : "#d1d9e0");
  const accent = readCssVar("--accent", isDark ? "#58a6ff" : "#0969da");
  const fontFamily = readCssVar(
    "--font",
    '-apple-system, BlinkMacSystemFont, "SF Pro Text", "Helvetica Neue", sans-serif',
  );

  return {
    darkMode: isDark,
    background: bg,
    fontFamily,
    fontSize: "13px",
    primaryColor: bgSunken,
    primaryTextColor: text,
    primaryBorderColor: border,
    secondaryColor: bgRaised,
    secondaryTextColor: text,
    secondaryBorderColor: border,
    tertiaryColor: bgSunken,
    tertiaryTextColor: text,
    tertiaryBorderColor: border,
    lineColor: textMuted,
    textColor: text,
    mainBkg: bgSunken,
    nodeBorder: border,
    clusterBkg: bgRaised,
    clusterBorder: border,
    defaultLinkColor: textMuted,
    titleColor: text,
    edgeLabelBackground: bg,
    actorBkg: bgSunken,
    actorBorder: border,
    actorTextColor: text,
    actorLineColor: textMuted,
    signalColor: text,
    signalTextColor: text,
    labelBoxBkgColor: bgRaised,
    labelBoxBorderColor: border,
    labelTextColor: text,
    noteBkgColor: bgSunken,
    noteBorderColor: accent,
    noteTextColor: text,
    activationBkgColor: bgRaised,
    activationBorderColor: accent,
    sectionBkgColor: bgSunken,
    altSectionBkgColor: bgRaised,
    gridColor: border,
    todayLineColor: accent,
  };
};

let mermaidPromise: Promise<MermaidModule> | null = null;

const loadMermaid = (): Promise<MermaidModule> => {
  if (!mermaidPromise) {
    mermaidPromise = import("mermaid")
      .then((mod) => {
        const api = (mod.default ?? mod) as MermaidModule;
        return api;
      })
      .catch((err) => {
        // Allow retry if a transient dynamic import failure occurred.
        mermaidPromise = null;
        throw err;
      });
  }
  return mermaidPromise;
};

const svgCache = new Map<string, string>();
const cacheKeyFor = (source: string, theme: MermaidThemeKey): string =>
  `${theme.effective}:${theme.family}\0${source}`;

export const getCachedMermaidSvg = (source: string, theme: MermaidThemeKey): string | null => {
  const key = cacheKeyFor(source, theme);
  const hit = svgCache.get(key);
  if (hit === undefined) return null;
  // Refresh LRU order.
  svgCache.delete(key);
  svgCache.set(key, hit);
  return hit;
};

const putCachedMermaidSvg = (source: string, theme: MermaidThemeKey, svg: string): void => {
  const key = cacheKeyFor(source, theme);
  if (svgCache.has(key)) svgCache.delete(key);
  svgCache.set(key, svg);
  if (svgCache.size > MAX_CACHE_ENTRIES) {
    const oldest = svgCache.keys().next().value;
    if (oldest !== undefined) svgCache.delete(oldest);
  }
};

export const clearMermaidCache = (): void => {
  svgCache.clear();
  lastInitializedThemeKey = null;
};

let renderSeq = 0;
let renderQueue: Promise<unknown> = Promise.resolve();
let lastInitializedThemeKey: string | null = null;

/**
 * Renders a Mermaid diagram to sanitized SVG markup.
 *
 * - Lazy-loads `mermaid` on first call (zero bundle cost when unused).
 * - Serializes `initialize` + `render` so concurrent renders with different
 *   themes cannot race on Mermaid's global config.
 * - Caches results in a bounded LRU keyed by `(effectiveTheme, family, source)`.
 * - Runs Mermaid with `securityLevel: "strict"` and post-sanitizes with DOMPurify.
 */
export const renderMermaidDiagram = (source: string, theme: MermaidThemeKey): Promise<string> => {
  const trimmed = source.trim();
  if (!trimmed) {
    return Promise.reject(new Error("Empty Mermaid diagram"));
  }
  const cached = getCachedMermaidSvg(trimmed, theme);
  if (cached !== null) {
    return Promise.resolve(cached);
  }

  // Capture CSS custom property values synchronously at schedule time so a
  // theme/family switch occurring while `import("mermaid")` or an earlier
  // queued render is in flight cannot contaminate this theme's cache entry.
  const themeVariables = buildThemeVariables(theme.effective);
  const themeSig = JSON.stringify([theme.effective, theme.family, themeVariables]);

  const task = renderQueue.then(async (): Promise<string> => {
    const again = getCachedMermaidSvg(trimmed, theme);
    if (again !== null) return again;

    const mermaid = await loadMermaid();
    if (lastInitializedThemeKey !== themeSig) {
      mermaid.initialize({
        startOnLoad: false,
        securityLevel: "strict",
        suppressErrorRendering: true,
        theme: "base",
        themeVariables,
      });
      lastInitializedThemeKey = themeSig;
    }

    const id = `purr-mermaid-${++renderSeq}`;
    // Render inside an out-of-flow fixed container so Mermaid's temporary
    // measurement DOM never appends into document.body flow and causes a
    // full-UI layout jump when an uncached diagram renders.
    let scratch: HTMLDivElement | null = null;
    if (typeof document !== "undefined" && document.body) {
      scratch = document.createElement("div");
      scratch.setAttribute("aria-hidden", "true");
      scratch.style.position = "fixed";
      scratch.style.left = "-100000px";
      scratch.style.top = "0";
      scratch.style.visibility = "hidden";
      scratch.style.pointerEvents = "none";
      scratch.style.overflow = "hidden";
      document.body.append(scratch);
    }
    try {
      const { svg } = scratch
        ? await mermaid.render(id, trimmed, scratch)
        : await mermaid.render(id, trimmed);
      const clean = sanitizeMermaidSvg(svg);
      if (!clean.trim()) {
        throw new Error("Mermaid rendered empty output");
      }
      putCachedMermaidSvg(trimmed, theme, clean);
      return clean;
    } finally {
      scratch?.remove();
      // Mermaid can leave an orphaned element in document.body on parse failure.
      if (typeof document !== "undefined") {
        document.getElementById(id)?.remove();
        document.getElementById(`d${id}`)?.remove();
      }
    }
  });

  // Keep the queue advancing even if this render fails.
  renderQueue = task.catch(() => undefined);
  return task;
};

/**
 * Formats a Mermaid parse/render error into a concise, single-line message
 * suitable for inline display without dumping stack traces or raw HTML.
 */
export const formatMermaidError = (error: unknown): string => {
  const raw =
    error instanceof Error
      ? error.message
      : typeof error === "string"
        ? error
        : "Failed to render diagram";
  const firstLine =
    raw
      .split(/\r?\n/)
      .map((line) => line.trim())
      .find((line) => line.length > 0) ?? "Failed to render diagram";
  return firstLine.length > 200 ? `${firstLine.slice(0, 197)}…` : firstLine;
};

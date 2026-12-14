import DOMPurify, { type Config, type DOMPurify as DOMPurifyInstance } from "dompurify";
import type { EffectiveTheme } from "./theme.ts";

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

const ALLOWED_SVG_URI_RE = /^(?:#|https?:\/\/)/i;
const DANGEROUS_STYLE_URL_RE = /url\(\s*['"]?\s*(?!#)/i;
const DANGEROUS_STYLE_EXPR_RE = /expression\s*\(|@import|behavior\s*:/i;

const getSvgPurify = (): DOMPurifyInstance => {
  if (svgPurify) return svgPurify;
  const instance =
    typeof window !== "undefined" && typeof DOMPurify === "function"
      ? DOMPurify(window)
      : DOMPurify;
  if (typeof instance.addHook === "function") {
    instance.addHook("afterSanitizeAttributes", (node: Node) => {
      if (!(node instanceof Element)) return;
      for (const attr of ["href", "xlink:href", "src"]) {
        const val = node.getAttribute(attr);
        if (val !== null && !ALLOWED_SVG_URI_RE.test(val.trim())) {
          node.removeAttribute(attr);
        }
      }
      const style = node.getAttribute("style");
      if (
        style !== null &&
        (DANGEROUS_STYLE_URL_RE.test(style) || DANGEROUS_STYLE_EXPR_RE.test(style))
      ) {
        node.removeAttribute("style");
      }
      if (node.tagName.toLowerCase() === "a") {
        const href = node.getAttribute("href");
        if (href && /^https?:\/\//i.test(href.trim())) {
          node.setAttribute("target", "_blank");
          node.setAttribute("rel", "nofollow noreferrer");
        } else {
          node.removeAttribute("href");
          node.removeAttribute("xlink:href");
        }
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
    "audio",
    "video",
    "source",
    "track",
    "animate",
    "animateMotion",
    "animateTransform",
    "set",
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
  ],
  ALLOW_DATA_ATTR: false,
};

/**
 * Sanitizes Mermaid's rendered SVG markup as defense-in-depth on top of
 * `securityLevel: "strict"`. Strips scripts, event handlers, active embeds,
 * external CSS `url(...)` subresources, and non-HTTP/fragment URIs.
 */
export const sanitizeMermaidSvg = (svg: string): string => {
  if (!svg) return "";
  return getSvgPurify().sanitize(svg, SVG_SANITIZE_CONFIG);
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

const buildThemeVariables = (effective: EffectiveTheme): Record<string, unknown> => {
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
    try {
      const { svg } = await mermaid.render(id, trimmed);
      const clean = sanitizeMermaidSvg(svg);
      if (!clean.trim()) {
        throw new Error("Mermaid rendered empty output");
      }
      putCachedMermaidSvg(trimmed, theme, clean);
      return clean;
    } finally {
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

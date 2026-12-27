import MarkdownIt, {
  type Env,
  type MarkdownIt as MarkdownItInstance,
  type RendererRule,
  type StateBlock,
  type StateCore,
  type Token,
} from "markdown-it";
import {
  IMAGE_KEY,
  IMAGE_KEY_ATTR,
  imageKeyOf,
  imageKeyOfCandidates,
  isHeldImage,
  type ResolvedImage,
} from "./lib/heldImage.ts";
import { addProseSanitizeHook, sanitizeHtml } from "./lib/sanitizeHtml.ts";
import { parseSrcset, serializeSrcset, type SrcsetCandidate } from "./lib/srcset.ts";

const pendingOlStart = new WeakMap<Node, string>();
const trustedParserImages = new WeakSet<Element>();
/** The source line of each task checkbox the parser emitted, put back after sanitizing. */
const pendingTaskLine = new WeakMap<Element, string>();
/**
 * Marks a rendered block with where it came from (`MarkdownBlockOptions.sourceBlocks`):
 * `<number> <first line> <line after the last>`, lines from 0, or -1 for a block without any.
 */
export const SOURCE_BLOCK_ATTR = "data-source-block";
/** How the parser hands it to the sanitizer, after the render's nonce: no other is kept. */
const PARSER_SOURCE_ATTR = "data-purr-source";
const pendingSourceBlock = new WeakMap<Element, string>();
/**
 * The candidate of each image the parser itself emitted, read past the sanitizer by the
 * decorator (every render that marks parser images passes `decorateRawElement`).
 */
const pendingImageCandidate = new WeakMap<Element, ImageCandidate>();
/** Set by the parser beside an image's key when it is held: the key its Load offers. */
const IMAGE_HELD_ATTR = "data-purr-image-held";
/** The current render's nonce: marks the images, checkboxes and source blocks of the parser's own. */
let activeParserImgNonce: string | null = null;
let parserImgNonceSeq = 0;

// Hook into Purr's dedicated prose DOMPurify instance to preserve `start` on <ol> elements,
// which GFM uses for ordered lists starting at numbers > 1, and to record parser-emitted <img>
// elements carrying the current render's nonce before DOMPurify strips data-* attributes.
addProseSanitizeHook("beforeSanitizeAttributes", (node) => {
  if (!(node instanceof Element)) return;
  const tag = node.tagName.toLowerCase();
  const source = node.getAttribute(PARSER_SOURCE_ATTR);
  if (source !== null && activeParserImgNonce !== null) {
    // Taken off here: an attribute left on costs the sanitizer its checks, on every block.
    node.removeAttribute(PARSER_SOURCE_ATTR);
    if (source.startsWith(`${activeParserImgNonce} `)) {
      pendingSourceBlock.set(node, source.slice(activeParserImgNonce.length + 1));
    }
  }
  if (tag === "ol" && node.hasAttribute("start")) {
    pendingOlStart.set(node, node.getAttribute("start") ?? "");
  } else if (
    tag === "img" &&
    activeParserImgNonce !== null &&
    node.getAttribute("data-purr-img") === activeParserImgNonce
  ) {
    trustedParserImages.add(node);
    // The sanitizer drops every data-* attribute: only the parser's own key survives it.
    const key = node.getAttribute(IMAGE_KEY_ATTR);
    if (key !== null && IMAGE_KEY.test(key)) {
      const offered = node.getAttribute(IMAGE_HELD_ATTR);
      pendingImageCandidate.set(node, {
        key,
        offered: offered !== null && IMAGE_KEY.test(offered) ? offered : null,
      });
    }
  } else if (
    tag === "input" &&
    activeParserImgNonce !== null &&
    node.getAttribute("data-purr-task") === activeParserImgNonce
  ) {
    // The sanitizer drops both attributes: an authored line could name any line of the text.
    const line = node.getAttribute("data-task-line");
    if (line !== null && /^\d+$/.test(line)) pendingTaskLine.set(node, line);
  }
});

addProseSanitizeHook("afterSanitizeAttributes", (node) => {
  const line = pendingTaskLine.get(node);
  if (line !== undefined && node instanceof Element) {
    node.setAttribute("data-task-line", line);
    pendingTaskLine.delete(node);
  }
  const source = pendingSourceBlock.get(node);
  if (source !== undefined && node instanceof Element) {
    node.setAttribute(SOURCE_BLOCK_ATTR, source);
    pendingSourceBlock.delete(node);
  }
  const start = pendingOlStart.get(node);
  if (start !== undefined && node instanceof Element && node.tagName.toLowerCase() === "ol") {
    node.setAttribute("start", start);
    pendingOlStart.delete(node);
  }
});

import { isValidUsername, type WebUrlBuilder } from "@purr/github-refs";
import { escapeHtml, escapeHtmlWithSwatches, languageForFence } from "@purr/highlight";
import footnotePlugin from "markdown-it-footnote";
import remend, { INCOMPLETE_IMAGE_PLACEHOLDER, type RemendOptions } from "remend";
import { githubPipeline, isLinkedTextToken } from "./lib/githubPipeline.ts";
import { NO_PARTICIPANT_KINDS, resolveMentionUrl } from "./lib/mentionLinks.ts";
import { isMermaidFenceInfo } from "./lib/mermaid.ts";

export interface MarkdownFence {
  language: string | null;
  text: string;
  /** True when the fence info string declares a Mermaid diagram (` ```mermaid `). */
  mermaid?: boolean;
}

/** One image of a recognised Before/After pair: its rendered source and alt text. */
export interface MarkdownCompareImage {
  src: string;
  alt: string;
}

export interface MarkdownRendered {
  html: string;
  fences: MarkdownFence[];
  /**
   * The document's one Before/After image pair (spec §5.11), with the sources the render gave
   * them. Only looked for when the block asks (`MarkdownBlockOptions.recognizeCompare`).
   */
  compare?: { before: MarkdownCompareImage; after: MarkdownCompareImage };
  /**
   * The document holds that one pair, whether or not the render has given both images a source
   * yet (`compare` waits for both). Known from the first render pass, so the switch is laid out
   * before the images' sources are.
   */
  compareFound?: true;
  /**
   * The pair has no `compare` because one of its images is held: it waits for the reader's Load,
   * not failed.
   */
  compareHeld?: true;
}

export type AlertKind = "note" | "tip" | "important" | "warning" | "caution";

export interface MarkdownFileOptions {
  /** Repo-relative path of the markdown file being rendered (e.g. "docs/guide.md"). */
  filePath?: string;
  /** Active app theme for selecting <picture><source media="(prefers-color-scheme: ...)">. */
  theme?: "light" | "dark";
  /**
   * Resolves a repo-relative image path (already normalized relative to filePath) or an
   * absolute URL; null leaves the image with no source, as does a held answer, which the reader
   * is then offered (`IMAGE_KEY_ATTR`).
   */
  resolveImageUrl?: (repoRelativeOrRawUrl: string) => ResolvedImage;
  /**
   * Resolves a repo-relative file link (path normalized relative to filePath + optional #hash)
   * to its page on the host, or null when there is none yet (no web origin known). Without it,
   * or on null, a relative link loses its `href`: it must never resolve against purr's own
   * local server.
   */
  resolveLinkUrl?: (repoRelativePath: string, hash: string) => string | null;
}

export const slugifyHeading = (text: string, used?: Set<string>): string => {
  const base =
    text
      .toLowerCase()
      .replace(/[^\p{L}\p{M}\p{N}\-_ ]/gu, "")
      .replace(/ /g, "-") || "section";
  if (!used) return base;
  let candidate = base;
  let n = 1;
  while (used.has(candidate)) {
    candidate = `${base}-${n++}`;
  }
  used.add(candidate);
  return candidate;
};

const decodeRepoPathOnce = (encodedPath: string): string | null => {
  try {
    return decodeURIComponent(encodedPath.replace(/%(?![0-9A-Fa-f]{2})/g, "%25"));
  } catch {
    return null;
  }
};

export const resolveRepoRelativePath = (
  baseFilePath: string,
  targetPath: string,
): string | null => {
  const trimmed = targetPath.trim();
  if (!trimmed || trimmed.startsWith("#") || /^[/\\]{2}/.test(trimmed)) {
    return null;
  }
  const firstSegment = trimmed.split(/[/?#]/, 1)[0] ?? "";
  if (/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(firstSegment)) {
    return null;
  }
  const pathOnly = trimmed.split(/[?#]/, 1)[0] ?? "";
  if (!pathOnly) return null;

  const decoded = decodeRepoPathOnce(pathOnly);
  if (!decoded || decoded.includes("\0") || decoded.includes("\\") || decoded.startsWith("//")) {
    return null;
  }

  const baseSegments = decoded.startsWith("/")
    ? []
    : baseFilePath.replace(/^\/+/, "").split("/").slice(0, -1).filter(Boolean);
  const rawSegments = (decoded.startsWith("/") ? decoded.slice(1) : decoded).split("/");
  const resolved: string[] = [...baseSegments];

  for (const seg of rawSegments) {
    if (!seg || seg === ".") continue;
    if (seg === "..") {
      if (resolved.length === 0) return null;
      resolved.pop();
    } else {
      resolved.push(seg);
    }
  }

  return resolved.length > 0 ? resolved.join("/") : null;
};

/**
 * Validates URLs for links and images using a SCHEME DENYLIST.
 *
 * Denies by SCHEME, never by path shape. A URL carrying a scheme may use only
 * http, https, or mailto. A URL with no scheme is relative and is allowed.
 * We must not use an allowlist of path shapes, which breaks ordinary relative links.
 */
const isAllowedScheme = (url: string): boolean => {
  // oxlint-disable-next-line no-control-regex -- strips ASCII and Unicode control characters that could bypass scheme validation
  const clean = url.replace(/[\u0000-\u0020\u00A0\u1680\u180E\u2000-\u2029\u205F\u3000]/g, "");
  // A scheme is a leading name: appearing BEFORE any /, ?, or #
  const firstSegment = clean.split(/[/?#]/, 1)[0] ?? "";
  // A protocol-relative URL ("//host/x") has no scheme but is NOT a relative
  // path: the browser resolves it against the page scheme and fetches from an
  // arbitrary third-party host. Backslashes are normalized first because
  // browsers treat "\\\\host" the same way.
  if (/^[/\\]{2}/.test(clean)) return false;
  const scheme = /^([a-zA-Z][a-zA-Z0-9+.-]*):/.exec(firstSegment);
  if (!scheme) return true;
  return /^(?:https?|mailto)$/i.test(scheme[1] ?? "");
};

const isExternalSchemeUrl = (url: string): boolean => {
  const trimmed = url.trim();
  if (!trimmed || /^[/\\]{2}/.test(trimmed)) return false;
  const firstSegment = trimmed.split(/[/?#]/, 1)[0] ?? "";
  const scheme = /^([a-zA-Z][a-zA-Z0-9+.-]*):/.exec(firstSegment);
  if (!scheme) return false;
  return /^(?:https?|mailto)$/i.test(scheme[1] ?? "");
};

/**
 * Renderer rule converting markdown-it's `style="text-align:X"` into GFM's `align="X"`.
 */
const alignCellRule: RendererRule = (tokens, idx, options, _env, self) => {
  const token = tokens[idx]!;
  const styleIndex = token.attrIndex("style");
  if (styleIndex >= 0 && token.attrs) {
    const styleVal = String(token.attrs[styleIndex]?.[1] ?? "");
    const match = /text-align:\s*(\w+)/i.exec(styleVal);
    if (match) {
      token.attrs.splice(styleIndex, 1);
      token.attrSet("align", match[1]!);
    }
  }
  return self.renderToken(tokens, idx, options);
};

interface RenderEnv {
  resolveImageUrl?: (url: string) => ResolvedImage;
  fences?: MarkdownFence[];
  imgNonce?: string;
  /** The Before/After pair's image tokens, when `comparePairPlugin` found one. */
  compareImages?: { before: Token; after: Token };
}

const isRenderEnv = (env: unknown): env is RenderEnv =>
  typeof env === "object" &&
  env !== null &&
  ("resolveImageUrl" in env || "fences" in env || "imgNonce" in env);

/**
 * Renderer rule for images: resolves image URLs, adds the `comment-image` class,
 * `loading="lazy"`, and `referrerpolicy="no-referrer"`.
 */
const imageRule: RendererRule = (tokens, idx, options, env, self) => {
  const token = tokens[idx]!;
  const altIndex = token.attrIndex("alt");
  const altText = self.renderInlineAsText(token.children ?? [], options, env);
  if (altIndex >= 0 && token.attrs) {
    token.attrs[altIndex]![1] = altText;
  } else {
    token.attrPush(["alt", altText]);
  }

  const rawSrc = String(token.attrGet("src") ?? "");
  const renderEnv = isRenderEnv(env) ? env : undefined;
  const resolver = renderEnv?.resolveImageUrl;
  const finalSrc = resolver ? resolver(rawSrc) : rawSrc;
  if (typeof finalSrc === "string" && isAllowedScheme(finalSrc)) {
    token.attrSet("src", finalSrc);
  } else if (token.attrs) {
    const srcIndex = token.attrIndex("src");
    if (srcIndex >= 0) {
      token.attrs.splice(srcIndex, 1);
    }
  }
  if (renderEnv?.imgNonce) {
    token.attrSet("data-purr-img", renderEnv.imgNonce);
    // Kept through the sanitizer only beside this render's nonce (see the hooks above).
    if (rawSrc !== "") token.attrSet(IMAGE_KEY_ATTR, imageKeyOf(rawSrc));
    if (isHeldImage(finalSrc)) {
      token.attrSet(IMAGE_HELD_ATTR, imageKeyOf(finalSrc.held.url));
      // Read by the Before/After pair: it waits for the reader's Load (not for a Retry).
      if (finalSrc.held.unavailable !== true) token.meta = { ...token.meta, held: true };
    }
  }

  token.attrSet("class", "comment-image");
  token.attrSet("loading", "lazy");
  token.attrSet("referrerpolicy", "no-referrer");

  return self.renderToken(tokens, idx, options);
};

/**
 * Renderer rule for code fences: emits escaped text inside `code.hl-fence`
 * and records the fence's info-string language and raw text in document order
 * for asynchronous server highlighting (`useFenceHighlight`). The info string
 * never reaches the HTML.
 */
const fenceRule: RendererRule = (tokens, idx, _options, env, self) => {
  const token = tokens[idx]!;
  const language = languageForFence(token.info ?? "");
  const mermaid = isMermaidFenceInfo(token.info ?? "");
  let isHostedFence = false;
  if (isRenderEnv(env) && env.fences) {
    env.fences.push(
      mermaid
        ? { language, text: token.content, mermaid: true }
        : { language, text: token.content },
    );
    isHostedFence = true;
  }
  // When `useFenceHighlight` will highlight a supported language via the server
  // AST (or replace a Mermaid fence with a rendered diagram), keep the
  // placeholder plain so AST-excluded `#` tokens never flash a swatch.
  const body =
    isHostedFence && (language !== null || mermaid)
      ? escapeHtml(token.content)
      : escapeHtmlWithSwatches(token.content);
  return `<pre${self.renderAttrs(token)}><code class="hl-fence">${body}</code></pre>\n`;
};

/**
 * Markdown-it plugin implementing GitHub task lists (- [ ] / - [x]).
 */
const taskListPlugin = (md: MarkdownItInstance): void => {
  md.core.ruler.after("inline", "task_lists", (state: StateCore): void => {
    const tokens = state.tokens;
    for (let i = 2; i < tokens.length; i++) {
      const inlineToken = tokens[i];
      if (
        inlineToken?.type !== "inline" ||
        !inlineToken.children ||
        inlineToken.children.length === 0
      ) {
        continue;
      }

      if (tokens[i - 1]?.type !== "paragraph_open" || tokens[i - 2]?.type !== "list_item_open") {
        continue;
      }

      const firstChild = inlineToken.children[0];
      if (firstChild?.type !== "text") continue;

      const match = /^\[([ xX])\][ \t]+/.exec(firstChild.content);
      if (!match) continue;

      const listItem = tokens[i - 2]!;
      listItem.attrJoin("class", "task-list-item");

      // Strip `[ ] ` / `[x] `
      firstChild.content = firstChild.content.slice(match[0].length);

      const isChecked = match[1]!.toLowerCase() === "x";
      // The item's source line, so a click can flip exactly that `[ ]` (`toggleTaskLine`), with
      // the render's nonce: the sanitizer keeps the line only on a checkbox carrying it.
      const line = inlineToken.map?.[0];
      const nonce = isRenderEnv(state.env) ? state.env.imgNonce : undefined;
      const lineAttr =
        line === undefined || !nonce ? "" : ` data-task-line="${line}" data-purr-task="${nonce}"`;
      const checkbox = new state.Token("html_inline", "", 0);
      checkbox.content = `<input class="task-list-item-checkbox" type="checkbox" disabled${
        isChecked ? " checked" : ""
      }${lineAttr}> `;

      inlineToken.children.unshift(checkbox);
    }
  });
};

const frontMatterPlugin = (md: MarkdownItInstance): void => {
  md.block.ruler.before(
    "hr",
    "front_matter",
    (state: StateBlock, startLine: number, endLine: number, silent: boolean): boolean => {
      if (startLine !== 0 || state.blkIndent !== 0) return false;
      const openLine = state.src.slice(state.bMarks[0], state.eMarks[0]);
      if (!/^---[ \t]*$/.test(openLine)) return false;

      let closeLine = -1;
      for (let line = 1; line < endLine; line++) {
        const lineText = state.src.slice(state.bMarks[line], state.eMarks[line]);
        if (/^(?:---|\.\.\.)[ \t]*$/.test(lineText)) {
          closeLine = line;
          break;
        }
      }
      if (closeLine === -1) return false;
      if (silent) return true;

      const token = state.push("fence", "code", 0);
      token.info = "yaml";
      token.content = state.getLines(1, closeLine, 0, true);
      token.markup = "---";
      token.map = [0, closeLine + 1];
      state.line = closeLine + 1;
      return true;
    },
  );
};

const ALERT_TITLES: Record<AlertKind, string> = {
  note: "Note",
  tip: "Tip",
  important: "Important",
  warning: "Warning",
  caution: "Caution",
};

const isAlertKind = (value: string): value is AlertKind =>
  value === "note" ||
  value === "tip" ||
  value === "important" ||
  value === "warning" ||
  value === "caution";

interface AlertTokenMeta {
  alertKind?: AlertKind;
  isAlertTitle?: boolean;
  inAlert?: boolean;
}

const isAlertTokenMeta = (meta: unknown): meta is AlertTokenMeta =>
  typeof meta === "object" && meta !== null;

const githubAlertsPlugin = (md: MarkdownItInstance): void => {
  md.core.ruler.after("inline", "github_alerts", (state: StateCore): void => {
    const tokens = state.tokens;
    for (let i = 0; i < tokens.length; i++) {
      const openToken = tokens[i];
      if (openToken?.type !== "blockquote_open") continue;

      const pOpen = tokens[i + 1];
      const inlineToken = tokens[i + 2];
      const pClose = tokens[i + 3];
      if (pOpen?.type !== "paragraph_open" || inlineToken?.type !== "inline" || !pClose) {
        continue;
      }

      const match = /^\[!(NOTE|TIP|IMPORTANT|WARNING|CAUTION)\][ \t]*(?:\n|$)/i.exec(
        inlineToken.content,
      );
      if (!match) continue;

      // Find matching blockquote_close
      let depth = 1;
      let closeIdx = -1;
      for (let j = i + 1; j < tokens.length; j++) {
        if (tokens[j]?.type === "blockquote_open") depth++;
        else if (tokens[j]?.type === "blockquote_close") {
          depth--;
          if (depth === 0) {
            closeIdx = j;
            break;
          }
        }
      }
      if (closeIdx === -1) continue;

      const rawKind = match[1]!.toLowerCase();
      if (!isAlertKind(rawKind)) continue;
      const kind = rawKind;
      const titleText = ALERT_TITLES[kind];

      openToken.type = "alert_open";
      openToken.tag = "div";
      openToken.info = kind;
      openToken.attrSet("class", `markdown-alert markdown-alert-${kind}`);
      openToken.meta = { alertKind: kind } satisfies AlertTokenMeta;

      const closeToken = tokens[closeIdx]!;
      closeToken.type = "alert_close";
      closeToken.tag = "div";
      closeToken.info = kind;
      closeToken.meta = { alertKind: kind } satisfies AlertTokenMeta;

      for (let j = i + 1; j < closeIdx; j++) {
        const inner = tokens[j];
        if (inner?.type === "paragraph_close") {
          const existingMeta = isAlertTokenMeta(inner.meta) ? inner.meta : {};
          inner.meta = { ...existingMeta, inAlert: true } satisfies AlertTokenMeta;
        }
      }

      const origMap = pOpen.map ?? openToken.map ?? [0, 1];
      const titleOpen = new state.Token("paragraph_open", "p", 1);
      titleOpen.attrSet("class", "markdown-alert-title");
      titleOpen.map = [origMap[0], origMap[0] + 1];
      titleOpen.meta = { alertKind: kind, isAlertTitle: true } satisfies AlertTokenMeta;

      const titleInline = new state.Token("inline", "", 0);
      titleInline.content = titleText;
      titleInline.map = [origMap[0], origMap[0] + 1];
      const titleChild = new state.Token("text", "", 0);
      titleChild.content = titleText;
      titleInline.children = [titleChild];

      const titleClose = new state.Token("paragraph_close", "p", -1);
      titleClose.meta = { inAlert: true } satisfies AlertTokenMeta;

      inlineToken.content = inlineToken.content.slice(match[0].length);
      if (inlineToken.children && inlineToken.children.length > 0) {
        const firstChild = inlineToken.children[0]!;
        if (firstChild.type === "text") {
          const childPrefix = /^\[!(?:NOTE|TIP|IMPORTANT|WARNING|CAUTION)\][ \t]*/i.exec(
            firstChild.content,
          );
          if (childPrefix) {
            firstChild.content = firstChild.content.slice(childPrefix[0].length);
          }
          if (firstChild.content.length === 0) {
            inlineToken.children.shift();
            if (
              inlineToken.children[0]?.type === "softbreak" ||
              inlineToken.children[0]?.type === "hardbreak"
            ) {
              inlineToken.children.shift();
            }
          }
        }
      }

      const hasRemainingBody =
        inlineToken.content.length > 0 || (inlineToken.children?.length ?? 0) > 0;
      if (hasRemainingBody) {
        const nextStart = Math.min(origMap[0] + 1, origMap[1]);
        pOpen.map = [nextStart, origMap[1]];
        inlineToken.map = [nextStart, origMap[1]];
        tokens.splice(i + 1, 0, titleOpen, titleInline, titleClose);
      } else {
        tokens.splice(i + 1, 3, titleOpen, titleInline, titleClose);
      }
    }
  });
};

const extractInlineText = (children: Token[] | null | undefined): string => {
  if (!children) return "";
  let out = "";
  for (const child of children) {
    if (child.type === "text" || child.type === "code_inline") {
      out += child.content;
    } else if (child.children && child.children.length > 0) {
      out += extractInlineText(child.children);
    }
  }
  return out;
};

const headingSlugsPlugin = (md: MarkdownItInstance): void => {
  md.core.ruler.push("heading_slugs", (state: StateCore): void => {
    const used = new Set<string>();
    const tokens = state.tokens;
    for (let i = 0; i < tokens.length; i++) {
      const token = tokens[i];
      if (token?.type !== "heading_open") continue;
      const inlineToken = tokens[i + 1];
      const headingText =
        inlineToken?.type === "inline"
          ? extractInlineText(inlineToken.children) || inlineToken.content
          : "";
      const slug = slugifyHeading(headingText, used);
      token.attrSet("id", `user-content-${slug}`);
    }
  });
};

const resolveDefaultBlockquoteRule = () => {
  const ref = new MarkdownIt();
  ref.block.ruler.enableOnly(["blockquote"]);
  const rule = ref.block.ruler.getRules("")[0];
  if (!rule) {
    throw new Error("markdown-it default blockquote rule not found");
  }
  return rule;
};

const DEFAULT_BLOCKQUOTE_RULE = resolveDefaultBlockquoteRule();

let imgGuardCharsScanned = 0;
let imgGuardLookupSteps = 0;

export const resetImgScanStatsForTests = (): void => {
  imgGuardCharsScanned = 0;
  imgGuardLookupSteps = 0;
};

export const getImgScanStatsForTests = (): { charsScanned: number; lookupSteps: number } => ({
  charsScanned: imgGuardCharsScanned,
  lookupSteps: imgGuardLookupSteps,
});

const sourceImgSpansCache = new WeakMap<StateBlock, ReadonlyArray<readonly [number, number]>>();

const getSourceImgSpans = (state: StateBlock): ReadonlyArray<readonly [number, number]> => {
  const cached = sourceImgSpansCache.get(state);
  if (cached !== undefined) return cached;

  const src = state.src;
  const n = src.length;
  imgGuardCharsScanned += n;

  if (!/<img\b/i.test(src)) {
    const empty: ReadonlyArray<readonly [number, number]> = [];
    sourceImgSpansCache.set(state, empty);
    return empty;
  }

  const spans: Array<readonly [number, number]> = [];
  const openRe = /<img\b/gi;
  let minPos = 0;
  let openMatch: RegExpExecArray | null;

  while ((openMatch = openRe.exec(src)) !== null) {
    const tagStart = openMatch.index;
    if (tagStart < minPos) continue;

    let j = tagStart + openMatch[0].length;
    let quote: string | null = null;
    let hasNewline = false;
    let closed = false;

    while (j < n) {
      const ch = src[j]!;
      if (ch === "\n") {
        hasNewline = true;
        // An inline <img> never spans a blank line (\n[ \t]*\r?\n)
        let k = j + 1;
        while (k < n && (src[k] === " " || src[k] === "\t" || src[k] === "\r")) {
          k++;
        }
        if (k < n && src[k] === "\n") {
          j = k;
          break;
        }
      }

      if (quote !== null) {
        if (ch === quote) {
          quote = null;
        }
      } else if (ch === '"' || ch === "'") {
        quote = ch;
      } else if (ch === "<") {
        break;
      } else if (ch === ">") {
        j++;
        closed = true;
        break;
      }
      j++;
    }

    minPos = j;
    openRe.lastIndex = j;

    if (closed && hasNewline) {
      spans.push([tagStart, j]);
    }
  }

  sourceImgSpansCache.set(state, spans);
  return spans;
};

const isInsideMultilineImgTag = (state: StateBlock, nextLine: number): boolean => {
  if (state.parentType !== "paragraph" || nextLine <= state.line) return false;
  const paraStart = state.bMarks[state.line];
  const lineStart = state.bMarks[nextLine];
  if (paraStart === undefined || lineStart === undefined) return false;

  const spans = getSourceImgSpans(state);
  let lo = 0;
  let hi = spans.length - 1;
  while (lo <= hi) {
    imgGuardLookupSteps++;
    const mid = (lo + hi) >> 1;
    const span = spans[mid]!;
    if (span[1] <= lineStart) {
      lo = mid + 1;
    } else if (span[0] >= lineStart) {
      hi = mid - 1;
    } else {
      return span[0] >= paraStart;
    }
  }
  return false;
};

const multilineImgBlockquotePlugin = (md: MarkdownItInstance): void => {
  md.block.ruler.at(
    "blockquote",
    (state: StateBlock, startLine: number, endLine: number, silent: boolean): boolean => {
      const matched = DEFAULT_BLOCKQUOTE_RULE(state, startLine, endLine, silent);
      if (!matched) return false;
      if (silent && isInsideMultilineImgTag(state, startLine)) {
        return false;
      }
      return true;
    },
    { alt: ["paragraph", "reference", "blockquote", "list"] },
  );
};

/**
 * One candidate URL of an image: its key (the candidate as written: a `src`'s URL, or a `srcset`
 * entry with its place and descriptor), and, held, the key it is offered by.
 */
interface ImageCandidate {
  readonly key: string;
  /** Held for the reader: the key of the URL as judged, which its Load (or Retry) offers. */
  readonly offered: string | null;
}
const candidateOf = (asWritten: string, answer: ResolvedImage): ImageCandidate => ({
  key: imageKeyOf(asWritten),
  offered: isHeldImage(answer) ? imageKeyOf(answer.held.url) : null,
});

/**
 * An image's mark, from its candidates in order: a key of all their keys (as written, so the same
 * in every pass), then, when nothing loads it, the first held candidate's offered key.
 */
const imageMarkOf = (candidates: readonly ImageCandidate[], loads: boolean): string | null => {
  if (candidates.length === 0) return null;
  const imageKey = imageKeyOfCandidates(candidates.map((c) => c.key));
  const offered = loads ? null : (candidates.find((c) => c.offered !== null)?.offered ?? null);
  return offered === null ? imageKey : `${imageKey} ${offered}`;
};

/**
 * Per `<picture>`: its sources' candidates (all of them, for its image's key; held only where the
 * source applies), whether an applicable source loads, and the theme-matched source's first URL
 * (a file's theme decides its color-scheme sources).
 */
interface PictureRecord {
  readonly candidates: ImageCandidate[];
  loads: boolean;
  matchedSrc?: string;
}
const pictures = new WeakMap<Element, PictureRecord>();

/**
 * A `srcset` with each candidate resolved. Every candidate is offered to the resolver (one
 * it answers null for, unresolved or refused, must not hide the ones after it from a
 * resolver that collects them); `srcset` keeps the candidates that resolved, and is null when
 * none did; `candidates` lists them all, as written.
 */
const resolveSrcsetValue = (
  srcset: string,
  resolveImageUrl?: (url: string) => ResolvedImage,
): { srcset: string | null; candidates: ImageCandidate[] } => {
  const resolved: SrcsetCandidate[] = [];
  const candidates: ImageCandidate[] = [];
  for (const [at, { url, descriptor }] of parseSrcset(srcset).entries()) {
    if (!isAllowedScheme(url)) continue;
    const nextUrl = resolveImageUrl ? resolveImageUrl(url) : url;
    // Its place and descriptor name it too: which image shows depends on both.
    candidates.push(candidateOf(`srcset ${at} ${url} ${descriptor}`, nextUrl));
    if (typeof nextUrl !== "string" || !isAllowedScheme(nextUrl)) continue;
    resolved.push({ url: nextUrl, descriptor });
  }
  return { srcset: resolved.length > 0 ? serializeSrcset(resolved) : null, candidates };
};

const COLOR_SCHEME_MEDIA = /prefers-color-scheme:\s*(dark|light)/i;

/**
 * Whether the browser would use this `<source>` (a picture's candidate): one with no `media`, or
 * whose media matches now; a color-scheme source by the file's theme, when there is one.
 */
const sourceApplies = (source: Element, theme: "light" | "dark" | undefined): boolean => {
  const media = source.getAttribute("media")?.trim() ?? "";
  if (media === "") return true;
  const scheme = COLOR_SCHEME_MEDIA.exec(media);
  if (theme !== undefined && scheme) return scheme[1]!.toLowerCase() === theme;
  return typeof matchMedia === "function" && matchMedia(media).matches;
};

/** On an image a picture's resolved source loads: sized as the loaded image, not a placeholder. */
const SOURCED_CLASS = "comment-image-sourced";

const decorateRawElement = (
  element: Element,
  resolveImageUrl?: (url: string) => ResolvedImage,
  resolveMention?: (login: string) => string | undefined,
  fileOptions?: MarkdownFileOptions,
  isFileMode = false,
): void => {
  const tag = element.tagName.toLowerCase();

  if (tag === "source") {
    // Inert in a `<picture>` (the only place a source is allowed): never a URL left in the DOM.
    element.removeAttribute("src");
    const srcset = element.getAttribute("srcset");
    const resolved = srcset === null ? null : resolveSrcsetValue(srcset, resolveImageUrl);
    if (resolved?.srcset != null) element.setAttribute("srcset", resolved.srcset);
    else element.removeAttribute("srcset");
    const parent = element.parentElement;
    if (parent?.tagName.toLowerCase() !== "picture") return;
    const picture = pictures.get(parent) ?? { candidates: [], loads: false };
    pictures.set(parent, picture);
    const theme = fileOptions?.theme;
    const applies = sourceApplies(element, theme);
    // Every source names the image; only one the browser would use loads it or offers a Load
    // (loading another would show nothing).
    for (const candidate of resolved?.candidates ?? []) {
      picture.candidates.push(applies ? candidate : { key: candidate.key, offered: null });
    }
    if (theme !== undefined && COLOR_SCHEME_MEDIA.test(element.getAttribute("media") ?? "")) {
      // The file's theme settles its color-scheme sources: the other theme's go.
      if (!applies) {
        parent.removeChild(element);
        return;
      }
      element.removeAttribute("media");
      const firstUrl = parseSrcset(resolved?.srcset ?? "")[0]?.url ?? "";
      if (firstUrl && isAllowedScheme(firstUrl)) {
        picture.matchedSrc = firstUrl;
        const existingImg = parent.querySelector("img");
        if (existingImg?.classList.contains("comment-image")) {
          existingImg.setAttribute("src", firstUrl);
        }
      }
    }
    if (applies && resolved?.srcset != null) {
      picture.loads = true;
      parent.querySelector("img")?.classList.add(SOURCED_CLASS);
    }
  } else if (tag === "img") {
    // This image's own candidates (its source, then its srcset's), then its picture's: its mark.
    const candidates: ImageCandidate[] = [];
    const parsed = pendingImageCandidate.get(element);
    if (parsed !== undefined) {
      candidates.push(parsed);
      pendingImageCandidate.delete(element);
    }
    if (!trustedParserImages.has(element)) {
      const src = element.getAttribute("src");
      if (src !== null) {
        // Re-checked here because a decorator writes AFTER the sanitizer has
        // validated the attribute, so the sanitizer's own scheme check no longer
        // covers what this sets.
        if (isAllowedScheme(src)) {
          const nextSrc = resolveImageUrl ? resolveImageUrl(src) : src;
          candidates.push(candidateOf(src, nextSrc));
          if (typeof nextSrc === "string" && isAllowedScheme(nextSrc)) {
            element.setAttribute("src", nextSrc);
          } else {
            element.removeAttribute("src");
          }
        } else {
          element.removeAttribute("src");
        }
      }
      const srcset = element.getAttribute("srcset");
      if (srcset !== null) {
        const resolvedSrcset = resolveSrcsetValue(srcset, resolveImageUrl);
        candidates.push(...resolvedSrcset.candidates);
        if (resolvedSrcset.srcset !== null) {
          element.setAttribute("srcset", resolvedSrcset.srcset);
        } else {
          element.removeAttribute("srcset");
        }
      }
      element.classList.add("comment-image");
      element.setAttribute("loading", "lazy");
    }
    const parent = element.parentElement;
    const picture = parent?.tagName.toLowerCase() === "picture" ? pictures.get(parent) : undefined;
    if (picture?.matchedSrc !== undefined) element.setAttribute("src", picture.matchedSrc);
    // Only purr says a picture's source loads this image: an authored claim is dropped.
    element.classList.toggle(SOURCED_CLASS, picture?.loads === true);
    const loads =
      element.hasAttribute("src") || element.hasAttribute("srcset") || picture?.loads === true;
    const mark = imageMarkOf([...candidates, ...(picture?.candidates ?? [])], loads);
    if (mark !== null) element.setAttribute(IMAGE_KEY_ATTR, mark);
    else element.removeAttribute(IMAGE_KEY_ATTR);
  } else if (tag === "a") {
    if (resolveMention) {
      const text = element.textContent ?? "";
      const login = text.slice(1);
      if (text.startsWith("@") && isValidUsername(login) && element.children.length === 0) {
        // A mention only with a real destination: one with none is text, never a hover trigger.
        const destination = resolveMention(login);
        if (destination !== undefined && element.getAttribute("href") === destination) {
          element.classList.add("mention-link");
        }
      }
    }
    if (isFileMode) {
      const href = element.getAttribute("href");
      if (href !== null) {
        const trimmedHref = href.trim();
        if (!trimmedHref.startsWith("#") && !isExternalSchemeUrl(trimmedHref)) {
          const resolvedPath = resolveRepoRelativePath(fileOptions?.filePath ?? "", trimmedHref);
          const hashIndex = trimmedHref.indexOf("#");
          const hash = hashIndex >= 0 ? trimmedHref.slice(hashIndex) : "";
          const nextHref =
            resolvedPath === null
              ? null
              : (fileOptions?.resolveLinkUrl?.(resolvedPath, hash) ?? null);
          if (nextHref !== null && isAllowedScheme(nextHref)) {
            element.setAttribute("href", nextHref);
          } else {
            element.removeAttribute("href");
          }
        }
      }
    }
  }
};

interface MarkdownParserOptions {
  mode: "comment" | "file";
  webUrl?: WebUrlBuilder;
  resolveMention?: (login: string) => string | undefined;
  /** The repository bare `#123` references name (`owner/name`). */
  repo?: string;
  /** Word a bare user-attachment paragraph as "Video/Attachment · Open on GitHub" (artifacts, §5.5). */
  labelVideoLinks?: boolean;
  /** Look for a Before/After image pair (`comparePairPlugin`; artifacts, §5.11). */
  recognizeCompare?: boolean;
  /** Mark each block with its source lines (`SOURCE_BLOCK_ATTR`). */
  sourceBlocks?: boolean;
  /** Links lead nowhere: the text is still being written, and with it where they lead. */
  unfinished?: boolean;
  /**
   * Parse `[^1]` footnotes (default on). The rendered file diff turns this off:
   * it shows each block at its own source lines, where a footnote would link to
   * a note it never renders as one, and its count-from-the-top number would
   * change an unchanged line when a ref is added above it.
   */
  footnotes?: boolean;
}

/** A GitHub user-attachment upload's URL. */
const USER_ATTACHMENT_RE =
  /^https:\/\/github\.com\/user-attachments\/assets\/[^\s?#]+(?:[?#]\S*)?$/i;

/** An attachment URL whose path names a video. */
const VIDEO_PATH_RE = /\.(?:mp4|mov|webm)$/i;

/** What a user-attachment video reads as until purr can play it (spec §5.5, milestone 2). */
export const VIDEO_LINK_TEXT = "Video · Open on GitHub";

/** What any other bare user attachment reads as (spec §5.5). */
export const ATTACHMENT_LINK_TEXT = "Attachment · Open on GitHub";

/** Whitespace-only text and line breaks, which do not count as a paragraph's content. */
const isBlankInline = (token: Token): boolean =>
  token.type === "softbreak" ||
  token.type === "hardbreak" ||
  (token.type === "text" && !/\S/.test(token.content));

/**
 * Words a paragraph that is nothing but one bare user-attachment autolink (linkify or `<…>`, its
 * text its href): "Video · Open on GitHub" when the URL's path ends in a video extension, else
 * "Attachment · Open on GitHub". GitHub writes an upload that is not an image as such a
 * paragraph; an image (`![…](…)`) is never touched, and a URL in running text stays an ordinary
 * link. The href is kept: purr never embeds the upload.
 */
const labelVideoLinksPlugin = (md: MarkdownItInstance): void => {
  md.core.ruler.push("label_attachment_links", (state: StateCore): void => {
    const tokens = state.tokens;
    for (let k = 1; k < tokens.length; k++) {
      const block = tokens[k]!;
      if (block.type !== "inline" || tokens[k - 1]!.type !== "paragraph_open") continue;
      const content = (block.children ?? []).filter((token) => !isBlankInline(token));
      const [open, text, close, ...more] = content;
      if (!open || !text || !close || more.length > 0) continue;
      if (open.type !== "link_open" || text.type !== "text" || close.type !== "link_close")
        continue;
      if (open.markup !== "linkify" && open.markup !== "autolink") continue;
      const href = String(open.attrGet("href") ?? "");
      if (text.content !== href || !USER_ATTACHMENT_RE.test(href)) continue;
      const path = new URL(href).pathname;
      text.content = VIDEO_PATH_RE.test(path) ? VIDEO_LINK_TEXT : ATTACHMENT_LINK_TEXT;
    }
  });
};

/** A heading's or table cell's text, as the compare shapes match it. */
const compareLabel = (inline: Token | undefined): "before" | "after" | null => {
  if (inline?.type !== "inline") return null;
  const text = (inline.children ?? [])
    .map((child) => (child.type === "text" || child.type === "code_inline" ? child.content : ""))
    .join("")
    .trim()
    .toLowerCase();
  return text === "before" || text === "after" ? text : null;
};

/** Raw HTML that shows an image: an `<img>`, or a `<picture>` (whose source the browser picks). */
const RAW_IMG_RE = /<(?:img|picture|source)\b/i;

/**
 * The one Markdown image in `tokens`, or null when there is none, more than one, or any raw-HTML
 * image (only `![alt](url)` counts, spec §5.11; one inside a `<picture>` may not be what shows).
 */
const soleImage = (tokens: readonly Token[]): Token | null => {
  let image: Token | null = null;
  for (const token of tokens) {
    if (token.type === "html_block" && RAW_IMG_RE.test(token.content)) return null;
    for (const child of token.children ?? []) {
      if (child.type === "html_inline" && RAW_IMG_RE.test(child.content)) return null;
      if (child.type !== "image") continue;
      if (image !== null) return null;
      image = child;
    }
  }
  return image;
};

/** A complete pair the document holds: its two images, or null when its pair is ambiguous. */
type ComparePair = { before: Token; after: Token } | null;

/**
 * Finds a Before/After image pair in two shapes (spec §5.11): (a) headings whose text is exactly
 * "Before" and "After" (any level, case-insensitive), each followed by exactly one image before
 * the next heading; (b) a table whose header row is exactly `Before | After` with one body row
 * of one image per cell. Only a complete image pair counts: a heading or table of the shape
 * without its images (none, a missing, a third or a raw-HTML one) is just a heading or a table,
 * and neither matches nor cancels another pair. Exactly one complete pair, or nothing: two
 * complete pairs (a heading pair and a table, more than one complete Before or After heading, or
 * a table with more than one row of images) mean no pair. A `Before | After` table's images are
 * the table's own, never counted in the heading section around it. The two image
 * tokens go into the env; the render then gives them their final sources (`imageRule`), which
 * `renderComment` reads. Runs on the parse the render already does, never a second one.
 */
const comparePairPlugin = (md: MarkdownItInstance): void => {
  md.core.ruler.push("compare_pair", (state: StateCore): void => {
    const tokens = state.tokens;
    const shapes: ComparePair[] = [];
    // The tokens of every `Before | After` table, complete or not: its images are the table's,
    // never a heading section's.
    const inShapeTable = new Set<Token>();
    for (let i = 0; i < tokens.length; i++) {
      if (tokens[i]!.type !== "table_open") continue;
      let close = i + 1;
      while (close < tokens.length && tokens[close]!.type !== "table_close") close++;
      const table = tokens.slice(i + 1, close);
      const headCells = [];
      const rows: Token[][][] = [];
      let section: "head" | "body" | null = null;
      for (let k = 0; k < table.length; k++) {
        const cell = table[k]!;
        if (cell.type === "thead_open") section = "head";
        else if (cell.type === "tbody_open") section = "body";
        else if (cell.type === "tr_open" && section === "body") rows.push([]);
        else if (cell.type === "th_open" && section === "head") headCells.push(table[k + 1]);
        else if (cell.type === "td_open" && section === "body") {
          rows[rows.length - 1]?.push([table[k + 1]!]);
        }
      }
      const shaped =
        headCells.length === 2 &&
        compareLabel(headCells[0]) === "before" &&
        compareLabel(headCells[1]) === "after";
      if (shaped) {
        for (const t of table) inShapeTable.add(t);
        // Complete when every body cell holds its one image: one row is a pair, more are
        // several pairs (ambiguous). A table missing any image is just a table.
        const images = rows.map((cells) =>
          cells.length === 2 ? [soleImage(cells[0]!), soleImage(cells[1]!)] : [null, null],
        );
        const [row, ...more] = images;
        if (row && images.every(([before, after]) => before !== null && after !== null)) {
          shapes.push(more.length === 0 ? { before: row[0]!, after: row[1]! } : null);
        }
      }
      i = close;
    }
    // The images of the complete Before and After heading sections.
    const headings: { before: Token[]; after: Token[] } = { before: [], after: [] };
    for (let i = 0; i < tokens.length; i++) {
      if (tokens[i]!.type !== "heading_open") continue;
      const label = compareLabel(tokens[i + 1]);
      if (label === null) continue;
      let end = i + 3;
      while (end < tokens.length && tokens[end]!.type !== "heading_open") end++;
      const image = soleImage(tokens.slice(i + 3, end).filter((t) => !inShapeTable.has(t)));
      if (image !== null) headings[label].push(image);
    }
    const { before, after } = headings;
    if (before.length > 0 && after.length > 0) {
      shapes.push(
        before.length === 1 && after.length === 1 ? { before: before[0]!, after: after[0]! } : null,
      );
    }
    const [pair, ...others] = shapes;
    if (pair && others.length === 0 && isRenderEnv(state.env)) state.env.compareImages = pair;
  });
};

/**
 * Footnote ids follow GitHub's body_html shape, `user-content-fn-<n>-<doc>` and
 * `user-content-fnref-<n>-<doc>[:m]`, where `<doc>` is per rendered document.
 * Every comment and artifact on a page is its own document, so a bare `fn1`
 * would make the second block's `[^1]` jump to the first block's note.
 *
 * Unlike GitHub's random suffix, `<doc>` is deterministic: the caller's own
 * (`RenderedMarkdown` passes a `useId`), else a hash of the source. A random one
 * would make equal renders differ, and callers memoise on the output string, so
 * a re-render would reset the block's DOM for nothing.
 *
 * The plugin builds each id as `fn<name>` / `fnref<name>`, so the
 * `user-content-` prefix is added to the plugin's own output (the footnote text
 * itself is untouched).
 */
const normalizeFootnoteDocId = (raw: string): string => raw.toLowerCase().replace(/[^a-z0-9]/g, "");

/** FNV-1a of `text`, in base 36. */
const hashFootnoteDocId = (text: string): string => {
  let hash = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) {
    hash = Math.imul(hash ^ text.charCodeAt(i), 0x01000193) >>> 0;
  }
  return hash.toString(36);
};

const prefixFootnoteIds = (md: MarkdownItInstance): void => {
  md.core.ruler.push("footnote_doc_id", (state: StateCore): void => {
    const given =
      typeof state.env.docId === "string" ? normalizeFootnoteDocId(state.env.docId) : "";
    state.env.docId = given === "" ? hashFootnoteDocId(state.src) : given;
  });
  md.renderer.rules.footnote_anchor_name = (tokens, idx, _options, env) => {
    const meta: unknown = tokens[idx]?.meta;
    const id = typeof meta === "object" && meta !== null && "id" in meta ? Number(meta.id) : 0;
    const doc: unknown = env?.docId;
    return `-${String(id + 1)}-${typeof doc === "string" ? doc : ""}`;
  };
  for (const name of ["footnote_ref", "footnote_open", "footnote_anchor"]) {
    const original = md.renderer.rules[name];
    if (!original) continue;
    md.renderer.rules[name] = (...args) =>
      original(...args).replace(/\b(id|href)="(#?)(fn(?:ref)?-)/g, '$1="$2user-content-$3');
  }
};

/** One block of text in a parsed document. */
interface SourceBlockToken {
  /** What holds its text. */
  readonly token: Token;
  /** What opens its element; null when it has none of its own (more text of a tight list item). */
  readonly open: Token | null;
  /** Its first line and the one after its last; null without lines of its own. */
  readonly lines: readonly [number, number] | null;
}

/** The blocks of text in `tokens`, in order. A table's cells have their row's lines. */
const sourceBlocksOf = (tokens: readonly Token[]): SourceBlockToken[] => {
  const blocks: SourceBlockToken[] = [];
  let row: SourceBlockToken["lines"] = null;
  for (const [i, token] of tokens.entries()) {
    if (token.type === "tr_open") row = token.map;
    else if (token.type === "table_close") row = null;
    else if (token.type === "inline") {
      const before = tokens[i - 1];
      const item = tokens[i - 2];
      // A tight list item's paragraph has no element: its text is the item's.
      const tight = item?.type === "list_item_open" ? item : null;
      const open = (before?.hidden ? tight : before) ?? null;
      blocks.push({ token, open, lines: token.map ?? row });
    } else if (["fence", "code_block", "html_block", "hr"].includes(token.type)) {
      blocks.push({ token, open: token, lines: token.map });
    }
  }
  return blocks;
};

/** Marks each block's element with its source lines (`SOURCE_BLOCK_ATTR`). Runs last. */
const sourceBlocksPlugin = (md: MarkdownItInstance): void => {
  md.core.ruler.push("source_blocks", (state: StateCore): void => {
    const nonce = isRenderEnv(state.env) ? state.env.imgNonce : undefined;
    if (!nonce) return;
    for (const [index, { open, lines }] of sourceBlocksOf(state.tokens).entries()) {
      const [from, to] = lines ?? [-1, -1];
      open?.attrSet(PARSER_SOURCE_ATTR, `${nonce} ${index} ${from} ${to}`);
    }
  });
  // Raw HTML renders as written: its first tag takes the mark, before any the author gave it, since
  // the first of two attributes of one name is the one that counts.
  md.renderer.rules.html_block = (tokens, idx, _options, _env, self) => {
    const token = tokens[idx]!;
    return token.content.replace(
      /^(\s*<[a-z][a-z0-9-]*)(?=[\s/>])/i,
      (tag) => `${tag}${self.renderAttrs(token)}`,
    );
  };
};

const withoutAddresses = (md: MarkdownItInstance): void => {
  md.core.ruler.push("without_addresses", (state) => {
    for (const { children } of state.tokens) {
      for (const token of children ?? []) {
        if (token.type === "link_open") {
          token.attrs = (token.attrs ?? []).filter(([name]) => name !== "href");
        }
      }
    }
  });
};

export const createMarkdownParser = (options: MarkdownParserOptions): MarkdownItInstance => {
  const isFileMode = options.mode === "file";
  const md = new MarkdownIt({
    html: true,
    breaks: !isFileMode,
    linkify: true,
  });

  // `fuzzyLink` stays OFF, and scheme-less autolinking is done by
  // `githubPipeline` to GFM's own rule instead.
  //
  // Turning it on looks like the obvious way to link a bare `www.example.com`,
  // but linkify-it's fuzzy matching also autolinks bare domains with no `www.`
  // at all, against a fixed TLD list. In a code-review tool that is actively
  // harmful: `md`, `sh`, `py` and `io` are ccTLDs, so a comment mentioning
  // `README.md` or `build.sh` had the FILENAME rendered as a broken external
  // link. GitHub does not do this — GFM only autolinks a `www.`-prefixed host,
  // and validates it by shape rather than TLD membership.
  md.linkify.set({
    fuzzyLink: false,
    fuzzyEmail: true,
    fuzzyIP: false,
  });

  // Scheme denylist: allow only http, https, mailto, and scheme-less relative paths
  md.validateLink = isAllowedScheme;

  // Guard blockquote termination inside multi-line raw <img> tags in paragraphs
  multilineImgBlockquotePlugin(md);

  // GFM alignment attributes for table headers and cells
  md.renderer.rules.th_open = alignCellRule;
  md.renderer.rules.td_open = alignCellRule;

  // Strikethrough tag override: GFM uses <del>, markdown-it uses <s>
  md.renderer.rules.s_open = () => "<del>";
  md.renderer.rules.s_close = () => "</del>";

  // Image decoration
  md.renderer.rules.image = imageRule;

  // Code inline rule: use purr's escapeHtml to escape quotes to &quot;
  md.renderer.rules.code_inline = (tokens, idx) =>
    `<code>${escapeHtmlWithSwatches(tokens[idx]!.content)}</code>`;

  // Prose text: decorate color literals outside links while keeping markdown-it's quote escaping
  md.renderer.rules.text = (tokens, idx) => {
    const token = tokens[idx]!;
    if (isLinkedTextToken(token)) {
      return md.utils.escapeHtml(token.content);
    }
    return escapeHtmlWithSwatches(token.content, md.utils.escapeHtml);
  };

  // Lists: compact tags without internal newlines
  md.renderer.rules.bullet_list_open = () => "<ul>";
  md.renderer.rules.bullet_list_close = () => "</ul>";
  md.renderer.rules.list_item_open = (tokens, idx, renderOptions, _env, self) =>
    self.renderToken(tokens, idx, renderOptions);
  md.renderer.rules.list_item_close = () => "</li>";

  // Code fence highlighting delegation
  md.renderer.rules.fence = fenceRule;

  // Task lists (- [ ] / - [x])
  md.use(taskListPlugin);

  // GitHub alerts (`> [!NOTE]`) and footnotes render in both modes, as on GitHub.
  md.renderer.rules.alert_open = (tokens, idx) =>
    `<div class="markdown-alert markdown-alert-${tokens[idx]!.info}">`;
  md.renderer.rules.alert_close = () => "</div>\n";
  md.renderer.rules.paragraph_close = (tokens, idx, renderOptions, _env, self) => {
    const meta = tokens[idx]?.meta;
    if (isAlertTokenMeta(meta) && meta.inAlert) {
      return "</p>";
    }
    return self.renderToken(tokens, idx, renderOptions);
  };

  if (isFileMode) {
    md.use(frontMatterPlugin);
  } else {
    // Headings close in comment mode: don't emit trailing \n
    md.renderer.rules.heading_close = (tokens, idx) => `</${tokens[idx]!.tag}>`;
  }
  md.use(githubAlertsPlugin);
  if (options.footnotes !== false) {
    md.use(footnotePlugin);
    prefixFootnoteIds(md);
  }

  // Apply GitHub pipeline decorations (emojis, autolinks, and in comment mode issue/PR refs & mentions)
  md.use(githubPipeline, {
    mode: options.mode,
    repo: options.repo,
    webUrl: options.webUrl,
    resolveMentionUrl: options.resolveMention,
  });

  if (isFileMode) {
    md.use(headingSlugsPlugin);
  }
  if (options.labelVideoLinks) labelVideoLinksPlugin(md);
  if (options.recognizeCompare) comparePairPlugin(md);
  if (options.sourceBlocks) sourceBlocksPlugin(md);
  // Last, so that it finds every link that was made.
  if (options.unfinished) md.use(withoutAddresses);

  return md;
};

/**
 * Renders GitHub Flavored Markdown into safe HTML.
 *
 * Pipeline order is load-bearing:
 *   1. parse (markdown-it) -> untrusted HTML
 *   2. decorate (githubPipeline plugin) -> untrusted HTML
 *   3. sanitize (sanitizeHtml) LAST -> safe HTML
 */
const renderComment = (
  text: string,
  footnoteDocId: string | undefined,
  resolveUrl?: (login: string) => string | undefined,
  resolveImageUrl?: (url: string) => ResolvedImage,
  repo?: string,
  webUrl?: WebUrlBuilder,
  blockOptions: MarkdownBlockOptions = {},
): MarkdownRendered => {
  if (!text) return { html: "", fences: [] };

  // Generated links (mentions, issue/PR references) are built on the host's web origin
  // (`webUrl`); without one they render as text. Authored links are left as written.
  const resolveMention =
    resolveUrl ?? ((login: string) => resolveMentionUrl(login, NO_PARTICIPANT_KINDS, webUrl));
  const fences: MarkdownFence[] = [];
  const imgNonce = `${++parserImgNonceSeq}-${Math.random().toString(36).slice(2)}`;
  const md = createMarkdownParser({
    mode: "comment",
    webUrl,
    resolveMention,
    repo,
    labelVideoLinks: blockOptions.labelVideoLinks,
    recognizeCompare: blockOptions.recognizeCompare,
    sourceBlocks: blockOptions.sourceBlocks,
    unfinished: blockOptions.unfinished,
  });
  // Raw-HTML decoration rides the sanitizer's element walk (see
  // `decorateRawElement`), so there is no second parse of the document here.
  const env: Env & RenderEnv = {
    resolveImageUrl,
    fences,
    imgNonce,
    docId: footnoteDocId,
  };
  const untrustedHtml = md.render(text, env);
  activeParserImgNonce = imgNonce;
  try {
    // Trimmed: markdown-it terminates every block with a newline, so the result
    // would otherwise end in stray whitespace that lands inside whatever element
    // the caller injects it into — visible as a trailing blank in `textContent`
    // and as an extra space where a comment abuts adjacent chrome.
    const html = sanitizeHtml(untrustedHtml, (element) =>
      decorateRawElement(element, resolveImageUrl, resolveMention, undefined, false),
    ).trim();
    if (env.compareImages === undefined) return { html, fences };
    const compare = comparePairOf(env.compareImages);
    if (compare) return { html, fences, compare, compareFound: true };
    // Waiting on the reader only while every image of the pair can still show: one held, and
    // none without a source that is not held (blocked, which no Load brings).
    const pair = [env.compareImages.before, env.compareImages.after];
    const heldFor = (t: Token): boolean => t.meta?.held === true;
    return pair.some(heldFor) && pair.every((t) => heldFor(t) || Boolean(t.attrGet("src")))
      ? { html, fences, compareFound: true, compareHeld: true }
      : { html, fences, compareFound: true };
  } finally {
    activeParserImgNonce = null;
  }
};

/**
 * The pair's images as the render left them: `imageRule` has set each token's final source, or
 * removed it for an image the view doesn't show (blocked, not yet judged, a refused scheme), in
 * which case there is no compare.
 */
const comparePairOf = (
  images: RenderEnv["compareImages"],
): MarkdownRendered["compare"] | undefined => {
  const before = images?.before.attrGet("src");
  const after = images?.after.attrGet("src");
  if (!images || typeof before !== "string" || typeof after !== "string" || !before || !after) {
    return undefined;
  }
  return {
    before: { src: before, alt: String(images.before.attrGet("alt") ?? "") },
    after: { src: after, alt: String(images.after.attrGet("alt") ?? "") },
  };
};

/** How one surface's blocks differ from a comment's. */
export interface MarkdownBlockOptions {
  /** See `MarkdownParserOptions.labelVideoLinks`. */
  labelVideoLinks?: boolean;
  /** See `MarkdownParserOptions.recognizeCompare`; the result's `compare`. */
  recognizeCompare?: boolean;
  /** See `MarkdownParserOptions.sourceBlocks`. */
  sourceBlocks?: boolean;
  /** See `MarkdownParserOptions.unfinished`. */
  unfinished?: boolean;
}

/** What decides a block's displayed text, beside its source. */
export type PlainMarkdownOptions = Pick<
  MarkdownParserOptions,
  "repo" | "webUrl" | "labelVideoLinks"
>;

/**
 * The blocks of `text` whose source holds `part`, numbered as `sourceBlocks` numbers them, each
 * rendered alone: for reading their text, not for showing. No image has an address.
 */
export const markdownBlocksHolding = (
  text: string,
  part: string,
  options: PlainMarkdownOptions,
): { index: number; html: string }[] => {
  const md = createMarkdownParser({ ...options, mode: "comment" });
  const env: Env & RenderEnv = { resolveImageUrl: () => null };
  return sourceBlocksOf(md.parse(text, env)).flatMap(({ token }, index) =>
    token.content.includes(part)
      ? [{ index, html: sanitizeHtml(md.renderer.render([token], md.options, env)) }]
      : [],
  );
};

/**
 * Renders one block of content on a page (a comment, a suggestion's prose, a
 * check's output, an artifact) as safe HTML. `footnoteDocId` names that block's
 * footnote ids, so two blocks on one page never share one: pass the id from
 * `useFootnoteBlock` (stable per mounted block). It is required, so a new
 * caller cannot silently fall back to ids named by the source.
 */
export const markdownBlock = (
  text: string,
  footnoteDocId: string,
  resolveUrl?: (login: string) => string | undefined,
  resolveImageUrl?: (url: string) => ResolvedImage,
  repo?: string,
  webUrl?: WebUrlBuilder,
  blockOptions?: MarkdownBlockOptions,
): MarkdownRendered =>
  renderComment(text, footnoteDocId, resolveUrl, resolveImageUrl, repo, webUrl, blockOptions);

/**
 * `markdownBlock` for a render with no block identity (tests, one-off string
 * conversion): footnote ids are named by a hash of the source, so two equal
 * sources share ids. Never use it where a rendered result is shown on a page;
 * the production-source census (`scopeCensus.test.ts`) enforces that.
 */
export const markdown = (
  text: string,
  resolveUrl?: (login: string) => string | undefined,
  resolveImageUrl?: (url: string) => ResolvedImage,
  repo?: string,
  webUrl?: WebUrlBuilder,
): MarkdownRendered => renderComment(text, undefined, resolveUrl, resolveImageUrl, repo, webUrl);

/** A caller's answer as loaded: a held one passes through, a source only with an allowed scheme. */
const allowedResolved = (resolved: ResolvedImage): ResolvedImage =>
  typeof resolved === "string" && !isAllowedScheme(resolved) ? null : resolved;

const createFileImageResolver = (
  options?: MarkdownFileOptions,
): ((rawUrl: string) => ResolvedImage) => {
  return (rawUrl: string): ResolvedImage => {
    if (!isAllowedScheme(rawUrl)) return null;
    // An absolute URL goes to the caller's resolver too, which decides whether it is loaded.
    if (isExternalSchemeUrl(rawUrl)) {
      if (!options?.resolveImageUrl) return rawUrl;
      return allowedResolved(options.resolveImageUrl(rawUrl));
    }
    const repoRel = resolveRepoRelativePath(options?.filePath ?? "", rawUrl);
    if (repoRel === null) return null;
    return allowedResolved(options?.resolveImageUrl ? options.resolveImageUrl(repoRel) : repoRel);
  };
};

export interface MarkdownFileTokenRenderer {
  readonly md: MarkdownItInstance;
  parse: (text: string) => Token[];
  renderInline: (inlineToken: Token | undefined) => string;
  renderTokens: (slice: Token[]) => string;
  sanitizeRaw: (rawHtml: string) => string;
}

const PURE_INLINE_CHILD_TYPES = new Set([
  "text",
  "softbreak",
  "hardbreak",
  "code_inline",
  "strong_open",
  "strong_close",
  "em_open",
  "em_close",
  "s_open",
  "s_close",
]);

const isPureFormattedInline = (inlineToken: Token): boolean => {
  const children = inlineToken.children;
  if (!children || children.length === 0) return !inlineToken.content.includes("<");
  for (let i = 0; i < children.length; i++) {
    const child = children[i]!;
    if (!PURE_INLINE_CHILD_TYPES.has(child.type)) return false;
    if (child.attrs && child.attrs.length > 0) return false;
  }
  return true;
};

export const createMarkdownFileRenderer = (
  options?: MarkdownFileOptions,
): MarkdownFileTokenRenderer => {
  const md = createMarkdownParser({ mode: "file", footnotes: false });
  const resolveImageUrl = createFileImageResolver(options);
  const sanitizeWithFileDecorations = (untrustedHtml: string, imgNonce: string): string => {
    activeParserImgNonce = imgNonce;
    try {
      return sanitizeHtml(
        untrustedHtml,
        (element) => decorateRawElement(element, resolveImageUrl, undefined, options, true),
        { mode: "file" },
      ).trim();
    } finally {
      activeParserImgNonce = null;
    }
  };
  return {
    md,
    parse: (text: string): Token[] => {
      if (!text) return [];
      const withoutBom = text.startsWith("\uFEFF") ? text.slice(1) : text;
      return md.parse(withoutBom, { resolveImageUrl, fences: [] });
    },
    renderInline: (inlineToken: Token | undefined): string => {
      if (!inlineToken) return "";
      if (isPureFormattedInline(inlineToken)) {
        return md.renderer
          .render([inlineToken], md.options, {
            resolveImageUrl,
            fences: [],
          })
          .trim();
      }
      const imgNonce = `${++parserImgNonceSeq}-${Math.random().toString(36).slice(2)}`;
      const raw = md.renderer.render([inlineToken], md.options, {
        resolveImageUrl,
        fences: [],
        imgNonce,
      });
      return sanitizeWithFileDecorations(raw, imgNonce);
    },
    renderTokens: (slice: Token[]): string => {
      if (slice.length === 0) return "";
      const imgNonce = `${++parserImgNonceSeq}-${Math.random().toString(36).slice(2)}`;
      const raw = md.renderer.render(slice, md.options, {
        resolveImageUrl,
        fences: [],
        imgNonce,
      });
      return sanitizeWithFileDecorations(raw, imgNonce);
    },
    sanitizeRaw: (rawHtml: string): string => {
      if (!rawHtml) return "";
      const imgNonce = `${++parserImgNonceSeq}-${Math.random().toString(36).slice(2)}`;
      return sanitizeWithFileDecorations(rawHtml, imgNonce);
    },
  };
};

let blockParser: MarkdownItInstance | null = null;

/**
 * Closes the marks that a text opened, and changes nothing else in it: no `$$` is math here, and
 * a `<` may be a comparison.
 */
const UNFINISHED: RemendOptions = {
  linkMode: "text-only",
  htmlTags: false,
  katex: false,
  singleTilde: false,
  comparisonOperators: false,
  pendingInlineMarkers: true,
  handlers: [
    {
      name: "no-image-yet",
      // Right after links and images were completed, before what is around them is.
      priority: 21,
      handle: (text) =>
        text.endsWith(`](${INCOMPLETE_IMAGE_PLACEHOLDER})`)
          ? text.slice(0, text.lastIndexOf("![")).trimEnd()
          : text,
    },
  ],
};

/** `text`, the block still being written that parses as `tokens`, as far as it can be shown. */
const unfinishedBlock = (text: string, tokens: readonly Token[]): string => {
  // What the next words go on with: the innermost block that began last.
  const last = tokens.findLast((token) => token.map !== null && token.type !== "inline");
  if (last === undefined) return text;
  const isDiagram = last.type === "fence" && isMermaidFenceInfo(last.info);
  if (["fence", "code_block"].includes(last.type) && !isDiagram) return text;
  const lines = text.split("\n");
  const from = last.map![0] - (tokens[0]?.map?.[0] ?? 0);
  const before = lines.slice(0, from);
  const rest = lines.slice(from).join("\n");
  // Half a diagram is an error, and half of raw HTML can be anything. A table is text full of
  // bars for as long as its second line may still make it one.
  const isTable = last.type === "paragraph_open" && /^\s*\|[^\n]*(?:\n[\s|:-]*)?$/.test(rest);
  if (isDiagram || last.type === "html_block" || isTable) {
    return before.join("\n");
  }
  return [...before, remend(rest, UNFINISHED)].join("\n");
};

export interface MarkdownPart {
  text: string;
  /** It is still being written (`MarkdownBlockOptions.unfinished`). */
  unfinished: boolean;
}

/**
 * The top-level blocks of Markdown, each as its source. Unless it is `whole`, the last one is
 * still being written: only that one changes with the next words.
 */
export const markdownBlocks = (text: string, whole: boolean): MarkdownPart[] => {
  blockParser ??= createMarkdownParser({ mode: "comment", footnotes: false });
  const tokens = blockParser.parse(text, {});
  const starts = tokens.flatMap(({ level, nesting, map }, index) =>
    level === 0 && nesting >= 0 && map ? [{ line: map[0], index }] : [],
  );
  const lines = text.split("\n");
  return starts
    .map(({ line, index }, at) => {
      const next = starts[at + 1];
      const block = lines.slice(line, next?.line).join("\n");
      const unfinished = next === undefined && !whole;
      return { text: unfinished ? unfinishedBlock(block, tokens.slice(index)) : block, unfinished };
    })
    .filter((block) => block.text.trim() !== "");
};

export const parseMarkdownFileTokens = (text: string, options?: MarkdownFileOptions): Token[] =>
  createMarkdownFileRenderer(options).parse(text);

export const markdownFile = (text: string, options?: MarkdownFileOptions): MarkdownRendered => {
  if (!text) return { html: "", fences: [] };

  const withoutBom = text.startsWith("\uFEFF") ? text.slice(1) : text;
  const fences: MarkdownFence[] = [];
  const imgNonce = `${++parserImgNonceSeq}-${Math.random().toString(36).slice(2)}`;
  const md = createMarkdownParser({ mode: "file" });
  const resolveImageUrl = createFileImageResolver(options);
  const untrustedHtml = md.render(withoutBom, { resolveImageUrl, fences, imgNonce });
  activeParserImgNonce = imgNonce;
  try {
    const html = sanitizeHtml(
      untrustedHtml,
      (element) => decorateRawElement(element, resolveImageUrl, undefined, options, true),
      { mode: "file" },
    ).trim();
    return { html, fences };
  } finally {
    activeParserImgNonce = null;
  }
};

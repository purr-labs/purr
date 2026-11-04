import DOMPurify from "dompurify";
import MarkdownIt, {
  type MarkdownIt as MarkdownItInstance,
  type RendererRule,
  type StateCore,
} from "markdown-it";

const pendingOlStart = new WeakMap<Node, string>();

// Hook into DOMPurify to preserve `start` on <ol> elements, which GFM uses for ordered lists starting at numbers > 1
DOMPurify.addHook("beforeSanitizeAttributes", (node) => {
  if (
    node instanceof Element &&
    node.tagName.toLowerCase() === "ol" &&
    node.hasAttribute("start")
  ) {
    pendingOlStart.set(node, node.getAttribute("start") ?? "");
  }
});

DOMPurify.addHook("afterSanitizeAttributes", (node) => {
  const start = pendingOlStart.get(node);
  if (start !== undefined && node instanceof Element && node.tagName.toLowerCase() === "ol") {
    node.setAttribute("start", start);
    pendingOlStart.delete(node);
  }
});

import { escapeHtml, languageForFence } from "@purr/highlight";
import { githubPipeline } from "./lib/githubPipeline.ts";
import { NO_PARTICIPANT_KINDS, resolveMentionUrl } from "./lib/mentionLinks.ts";
import { sanitizeHtml } from "./lib/sanitizeHtml.ts";

export interface MarkdownFence {
  language: string | null;
  text: string;
}

export interface MarkdownRendered {
  html: string;
  fences: MarkdownFence[];
}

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
  resolveImageUrl?: (url: string) => string;
  fences?: MarkdownFence[];
}

const isRenderEnv = (env: unknown): env is RenderEnv =>
  typeof env === "object" && env !== null && ("resolveImageUrl" in env || "fences" in env);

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
  const resolver = isRenderEnv(env) ? env.resolveImageUrl : undefined;
  const finalSrc = resolver ? resolver(rawSrc) : rawSrc;
  token.attrSet("src", finalSrc);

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
const fenceRule: RendererRule = (tokens, idx, _options, env) => {
  const token = tokens[idx]!;
  const language = languageForFence(token.info ?? "");
  if (isRenderEnv(env) && env.fences) {
    env.fences.push({ language, text: token.content });
  }
  return `<pre><code class="hl-fence">${escapeHtml(token.content)}</code></pre>\n`;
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
      const checkbox = new state.Token("html_inline", "", 0);
      checkbox.content = isChecked
        ? '<input class="task-list-item-checkbox" type="checkbox" disabled checked> '
        : '<input class="task-list-item-checkbox" type="checkbox" disabled> ';

      inlineToken.children.unshift(checkbox);
    }
  });
};

/**
 * Resolves the URL of raw `<img>` tags an author wrote, and marks any anchor
 * (whatever produced it) whose text is `@login` and whose href equals the
 * mention resolver's answer with `mention-link`; it sets no link attributes —
 * `sanitizeHtml`'s hook owns those.
 *
 * It runs as a per-element decorator DURING sanitization rather than as its own
 * pass. Two earlier shapes were wrong, for instructive reasons:
 *   - Scanning the raw string character by character and rebuilding each tag by
 *     interpolation (the retired `scanImgTag` machinery) truncated an
 *     `alt='b" c'` at the embedded quote.
 *   - Parsing the document into a `<template>` fixed correctness but parsed and
 *     re-serialized the whole document a second time, on top of the parse
 *     DOMPurify already performs — roughly doubling render cost.
 * Riding the sanitizer's own walk gets the HTML parser's quoting rules for free
 * at no extra parse.
 *
 * Idempotent with the markdown paths: an `<img>` the `image` rule already
 * produced carries `comment-image` and is skipped, so `resolveImageUrl` is
 * never applied twice to the same URL.
 */
const decorateRawElement = (
  element: Element,
  resolveImageUrl?: (url: string) => string,
  resolveMention?: (login: string) => string,
): void => {
  const tag = element.tagName.toLowerCase();

  if (tag === "img" && !element.classList.contains("comment-image")) {
    const src = element.getAttribute("src");
    if (src !== null) {
      // Re-checked here because a decorator writes AFTER the sanitizer has
      // validated the attribute, so the sanitizer's own scheme check no longer
      // covers what this sets.
      if (isAllowedScheme(src)) {
        element.setAttribute("src", resolveImageUrl ? resolveImageUrl(src) : src);
      } else {
        element.removeAttribute("src");
      }
    }
    element.classList.add("comment-image");
    element.setAttribute("loading", "lazy");
  } else if (tag === "a" && resolveMention) {
    const text = element.textContent ?? "";
    const match = /^@([A-Za-z0-9-]+)$/.exec(text);
    if (match && element.children.length === 0) {
      const login = match[1]!;
      if (element.getAttribute("href") === resolveMention(login)) {
        element.classList.add("mention-link");
      }
    }
  }
};

const createMarkdownParser = (
  resolveMention?: (login: string) => string,
  repo?: { owner: string; repo: string },
): MarkdownItInstance => {
  const md = new MarkdownIt({
    html: true,
    breaks: true,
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
    `<code>${escapeHtml(tokens[idx]!.content)}</code>`;

  // Headings close: don't emit trailing \n
  md.renderer.rules.heading_close = (tokens, idx) => `</${tokens[idx]!.tag}>`;

  // Lists: compact tags without internal newlines
  md.renderer.rules.bullet_list_open = () => "<ul>";
  md.renderer.rules.bullet_list_close = () => "</ul>";
  md.renderer.rules.list_item_open = (tokens, idx, options, _env, self) =>
    self.renderToken(tokens, idx, options);
  md.renderer.rules.list_item_close = () => "</li>";

  // Code fence highlighting delegation
  md.renderer.rules.fence = fenceRule;

  // Paragraphs are emitted as real <p> elements, exactly as GitHub does.
  //
  // Suppressing them (an imitation of the retired renderer, which emitted no
  // block elements at all) silently concatenated adjacent paragraphs: "one\n\ntwo"
  // rendered as "onetwo", because nothing replaced the separation the <p> tags
  // had provided. `.comment-body` correspondingly drops `white-space: pre-wrap`
  // — with real <p> and <br> in the markup, preserving source newlines on top of
  // them double-spaced every soft break.

  // Task lists (- [ ] / - [x])
  md.use(taskListPlugin);

  // Apply GitHub pipeline decorations (emojis, issue/PR references, mentions)
  md.use(githubPipeline, {
    repo,
    resolveMentionUrl: resolveMention,
  });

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
export const markdown = (
  text: string,
  resolveUrl: (login: string) => string = (login) => resolveMentionUrl(login, NO_PARTICIPANT_KINDS),
  resolveImageUrl?: (url: string) => string,
  repo?: { owner: string; repo: string },
): MarkdownRendered => {
  if (!text) return { html: "", fences: [] };

  // Normalize newlines inside raw <img> tags so a closing > on a new line is not mistaken for a blockquote
  const normalized = text.replace(/<img\b[\s\S]*?>/gi, (m) => m.replace(/\r?\n/g, " "));

  const fences: MarkdownFence[] = [];
  const md = createMarkdownParser(resolveUrl, repo);
  // Raw-HTML decoration rides the sanitizer's element walk (see
  // `decorateRawElement`), so there is no second parse of the document here.
  const untrustedHtml = md.render(normalized, { resolveImageUrl, fences });
  // Trimmed: markdown-it terminates every block with a newline, so the result
  // would otherwise end in stray whitespace that lands inside whatever element
  // the caller injects it into — visible as a trailing blank in `textContent`
  // and as an extra space where a comment abuts adjacent chrome.
  const html = sanitizeHtml(untrustedHtml, (element) =>
    decorateRawElement(element, resolveImageUrl, resolveUrl),
  ).trim();
  return { html, fences };
};

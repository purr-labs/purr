import { NO_PARTICIPANT_KINDS, resolveMentionUrl } from "./lib/mentionLinks.ts";

/**
 * Escapes markup-significant characters. Quotes are included because escaped
 * text ends up inside generated attribute values (link hrefs): a raw `"` in
 * `[x](https://a"onclick=alert(1)//)` would otherwise close the href attribute and
 * turn the rest into live attributes.
 */
export const escapeHtml = (text: string): string =>
  text.replace(
    /[&<>"']/g,
    (char) =>
      ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[char] ?? char,
  );

/**
 * Links a bare `@login` to its GitHub profile -- but only text that looks
 * like an actual mention: the character right before `@` must not be a word
 * character (rules out mid-word hits and email-like `foo@bar.com`), and the
 * login itself is restricted to GitHub's own alphabet, `[A-Za-z0-9-]`. Run on
 * already-`escapeHtml`'d, fence/inline-code-stashed text (see `markdown`
 * below), so: (1) a login can never smuggle markup -- every character it's
 * allowed to contain is inert HTML, so a `"><script>`-shaped "username"
 * simply fails the charset and stays plain, escaped text; (2) an `@mention`
 * inside a code span or fenced block is inert too, since that text is a
 * stashed placeholder at this point, not the real characters.
 *
 * `resolveUrl` decides the href -- NOT always `https://github.com/<login>`:
 * a well-known GitHub App/bot's real profile is `https://github.com/apps/<slug>`
 * (verified live: the plain-profile guess 404s or resolves to an unrelated
 * account for every one of them) -- see `lib/mentionLinks.ts`, which is
 * where every caller's `resolveUrl` actually comes from.
 *
 * The `mention-link` class is the hovercard layer's hook: `CommentBody`
 * delegates hover/focus on rendered comment bodies to any `a.mention-link`
 * it finds, since these anchors live inside `dangerouslySetInnerHTML` and so
 * can never carry a React handler directly.
 */
const linkifyMentions = (text: string, resolveUrl: (login: string) => string): string =>
  text.replace(
    /(^|[^\w@])@([A-Za-z0-9-]+)/g,
    (_match, before: string, login: string) =>
      `${before}<a href="${resolveUrl(login)}" class="mention-link" target="_blank" rel="noreferrer">@${login}</a>`,
  );

/**
 * Placeholder markers for stashed fenced/inline code (see `markdown` below).
 * Built with `fromCharCode` rather than literal escapes so the two control
 * characters never appear as raw bytes in this source file. Both are safe
 * placeholders ONLY because `markdown` strips them from the real input
 * first (below) — `escapeHtml` does not touch control characters, so a
 * hostile comment body containing a literal NUL/SOH byte could otherwise
 * collide with these markers and corrupt the stash/restore.
 */
const FENCE_MARK = String.fromCharCode(0); // NUL
const CODE_MARK = String.fromCharCode(1); // SOH
/**
 * Stashes a GENERATED tag (today: `<img>`) the same way code spans are
 * stashed, so no later inline rule can reach inside it. Without this, an
 * emitted tag is just more text to the rules that run after it — which is how
 * `alt="…"` came to swallow a `<a class="mention-link">` and, via the
 * duplicate-attribute rule, silently drop the `comment-image` class that
 * bounds image width.
 *
 * That guarantee only holds because `sanitizeImgAttrs` REFUSES to stash a raw
 * `<img>` whose attrs still contain a `FENCE_MARK`/`CODE_MARK`/`TAG_MARK` (see
 * its own doc) — a successfully stashed tag's content is therefore
 * guaranteed already-resolved, with no stash mark left inside it for a later
 * restore pass to expand. Before that check existed, a code span or fence
 * stashed INSIDE an `<img>` attribute (`alt="` `` `x` `` `"`) would still be
 * sitting there, unexpanded, when the tag itself got stashed — and restoring
 * it (`markdown` below) after splicing tags back in turned that placeholder
 * into live `<code>`/`<pre>` markup inside the emitted `alt`/`src`, not
 * literal text.
 */
const TAG_MARK = String.fromCharCode(2); // STX
const MARKS = `${FENCE_MARK}${CODE_MARK}${TAG_MARK}`;
const STRIP_MARKS_RE = new RegExp(`[${MARKS}]`, "g");

/**
 * A URL inside `](…)`. Anchored to a literal `https?:` scheme, so no
 * `javascript:`/`data:` URL reaches an `src`/`href`; excludes `"`, `<` and the
 * stash marks so it can neither close its attribute nor smuggle a stashed
 * tag. One level of balanced parens is allowed, because real attachment and
 * doc URLs contain them (`…/Screen_(1).png`) and stopping at the first `)`
 * truncated them into garbage.
 */
const URL_CHARS = `[^()\\s"<${MARKS}]`;
const ABS_URL_PATTERN = `https?:\\/\\/(?:${URL_CHARS}|\\(${URL_CHARS}*\\))+`;
const REL_URL_PATTERN = `(?:\\.{1,2}\\/|\\/(?!\\/)|[a-zA-Z0-9_.-]+\\/)[^()\\s"<${MARKS}]+\\.(?:png|jpe?g|gif|webp|svg|ico|bmp|avif|tiff?)(?:\\?[^()\\s"<${MARKS}]*)?`;
const URL_PATTERN = `(?:${ABS_URL_PATTERN}|${REL_URL_PATTERN})`;
const TITLE_PATTERN = `(?:\\s+(?:&quot;([^\\n"<>]*?)&quot;|&#39;([^\\n'<>]*?)&#39;|"([^\\n"<>]*?)"|'([^\\n'<>]*?)'))?`;

/**
 * `![alt](url "title")`. The alt class excludes `"`, `<`, and stash marks.
 * Supports optional title in quotes, and both absolute and relative image URLs.
 */
const IMAGE_RE = new RegExp(
  `!\\[([^\\]<"${MARKS}]*)\\]\\((${URL_PATTERN})${TITLE_PATTERN}\\s*\\)`,
  "g",
);
const LINK_RE = new RegExp(`\\[([^\\]]+)\\]\\((${URL_PATTERN})\\)`, "g");

/**
 * A raw HTML `<img …>` (or `<img … />`) tag, exactly as GitHub's web editor
 * writes a resized pasted screenshot into a PR/comment body:
 * `<img width="1133" height="1019" alt="image" src="https://…" />`. This
 * runs AFTER `escapeHtml`, so by the time it sees the text every `<`, `>`,
 * `"`, `'` in it is already an entity (`&lt;`, `&gt;`, `&quot;`, `&#39;`) —
 * there is no live markup here to begin with, only text that LOOKS like a
 * tag. The allowance below re-parses that escaped text and, if (and only
 * if) it can find a valid `https?://` `src`, re-emits a narrow, sanitized
 * `<img>` carrying just `src`/`alt`/`width`/`height` — every other
 * attribute (`onerror`, `style`, `srcset`, `class`, …) is silently dropped,
 * never inspected for anything but the four names above.
 *
 * Finding the tag's end by hand (`scanImgTag`), rather than with a single
 * "stop at the first `&gt;`" regex, matters for two reasons:
 *  - `>` (here `&gt;`) can legitimately appear INSIDE a quoted attribute
 *    value (`alt="a>b"`, or a `src` containing one) — stopping at the first
 *    `&gt;` truncates the tag right before its real close and mangles the
 *    src/alt extracted from what's left.
 *  - it's immune to regex backtracking blowups on adversarial input (a
 *    10k-tag body, deeply unterminated `<img`s) by construction: it's a
 *    single forward pass, one character at a time, no alternation to
 *    backtrack into.
 */
const HTML_IMG_OPEN_RE = /&lt;img\b/gi;

interface ScannedImgTag {
  /** Index of this tag's `&gt;`, plus its length — where the caller resumes. */
  end: number;
  /** Everything between `<img` and `&gt;`, still in escaped-entity form. */
  attrs: string;
}

/**
 * An `<img` tag's attrs, however they're formatted, come nowhere close to
 * this — it exists purely as a backstop against the pathological case below.
 */
const MAX_IMG_TAG_SCAN = 4000;

/**
 * From just after an `&lt;img` match, walks forward tracking whether we're
 * inside a `&quot;…&quot;` or `&#39;…&#39;` span, and returns the tag's
 * attributes once an UNQUOTED `&gt;` is found.
 *
 * Returns null — meaning "not a real tag here, leave `&lt;img` as literal
 * text" — in three cases, NONE of which say anything about the rest of the
 * string:
 *  - the text runs out before an unquoted `&gt;` (a genuinely unterminated
 *    `<img`);
 *  - the scan crosses a blank line (`\n\n`), even mid-quote. A real `<img`
 *    tag never spans a paragraph break — that's GitHub's own HTML-block
 *    rule — so an unrelated `&gt;` two paragraphs later must never be
 *    mistaken for this tag's close and swallow everything in between as
 *    "attrs" (a real, previously silent bug: an unterminated `alt="`/`src="`
 *    quote turned the rest of the paragraph, any markdown image or
 *    `@mention` in it, into nothing);
 *  - the scan exceeds `MAX_IMG_TAG_SCAN` — the same backstop, for a quote
 *    that never closes before the NEXT blank line either.
 * The caller (`stashHtmlImgTags`) must resume scanning for further `&lt;img`
 * occurrences after a null, not give up entirely — a single bad quote
 * earlier in the body must not cost every later, well-formed image.
 */
const scanImgTag = (text: string, start: number): ScannedImgTag | null => {
  let i = start;
  let quote: "&quot;" | "&#39;" | null = null;
  while (i < text.length) {
    if (i - start > MAX_IMG_TAG_SCAN || text.startsWith("\n\n", i)) return null;
    if (quote) {
      if (text.startsWith(quote, i)) {
        i += quote.length;
        quote = null;
      } else {
        i += 1;
      }
      continue;
    }
    if (text.startsWith("&quot;", i)) {
      quote = "&quot;";
      i += 6;
      continue;
    }
    if (text.startsWith("&#39;", i)) {
      quote = "&#39;";
      i += 5;
      continue;
    }
    if (text.startsWith("&gt;", i)) {
      return { end: i + 4, attrs: text.slice(start, i) };
    }
    i += 1;
  }
  return null;
};

/**
 * Looks up one named attribute's QUOTED value only — unquoted values (even
 * `src=https://x`, spaces or not) are refused outright, which is what makes
 * "unquoted-with-spaces" and plain `src=x` both dead ends by the same rule
 * rather than two separately-reasoned-about cases. Real `<img>` markup
 * (GitHub's own, and every attribute name this module recognises) is
 * always quoted; this only ever costs us tags nobody legitimate writes.
 * Case-insensitive, and anchored so a `data-src="…"` can never be mistaken
 * for `src` (the name must start at the beginning of `attrs` or right after
 * whitespace).
 */
const getQuotedAttr = (attrs: string, name: string): string | null => {
  const dq = attrs.match(new RegExp(`(?:^|\\s)${name}\\s*=\\s*&quot;([\\s\\S]*?)&quot;`, "i"));
  if (dq) return dq[1] ?? null;
  const sq = attrs.match(new RegExp(`(?:^|\\s)${name}\\s*=\\s*&#39;([\\s\\S]*?)&#39;`, "i"));
  return sq?.[1] ?? null;
};

/**
 * `width`/`height`: digits only, quoted (`width="1133"`) or bare
 * (`width=1133`) — there's no attribute-breakout risk in a digit string
 * either way, so (unlike `src`) the unquoted form is fine to accept. Any
 * non-digit content (`1133px`, `1133 ; …`) simply fails to match and the
 * attribute is omitted, not guessed at.
 */
const getDigitAttr = (attrs: string, name: string): string | null => {
  const m = attrs.match(
    new RegExp(
      `(?:^|\\s)${name}\\s*=\\s*(?:&quot;(\\d+)&quot;|&#39;(\\d+)&#39;|(\\d+)(?=\\s|$))`,
      "i",
    ),
  );
  if (!m) return null;
  return m[1] ?? m[2] ?? m[3] ?? null;
};

/** Same anchoring as the markdown image rule's `URL_PATTERN`: a literal `https?://` scheme, nothing else — no `javascript:`, `data:`, or protocol-relative `//host/path`. */
const HTML_IMG_SRC_RE = /^https?:\/\/\S+$/i;
const REL_IMG_SRC_RE =
  /^(?:\.{1,2}\/|\/(?!\/)|[a-zA-Z0-9_.-]+\/)[^()\s"<>]+\.(?:png|jpe?g|gif|webp|svg|ico|bmp|avif|tiff?)(?:\?[^()\s"<>]*)?$/i;

/** No `g` flag — a fresh, stateless test each call (a global regex's `lastIndex` would otherwise make repeated `.test()` calls on different strings unreliable). */
const ANY_MARK_RE = new RegExp(`[${MARKS}]`);

/**
 * Builds the sanitized replacement tag from a scanned tag's raw attrs, or
 * null if there's no valid `src` to anchor it on — the safe direction to
 * fail, same as the markdown image rule's alt-charset refusal: no `src`
 * means this stays literal escaped text rather than becoming a half-built
 * `<img>`.
 *
 * The emitted tag always carries `referrerpolicy="no-referrer"` — `src` here
 * is an arbitrary attacker-chosen `https://` URL (unlike `Avatar.tsx`'s own
 * `github.com/<login>.png`, which is at least scoped to GitHub's own host),
 * so loading it must never hand the purr origin to that host via a `Referer`
 * header.
 *
 * Refuses outright (same null, same fallback to literal text) if `attrs`
 * contains ANY stash mark — mirroring `IMAGE_RE` (:85), which excludes
 * `MARKS` from its alt/url captures for exactly this reason: a raw `<img>`
 * scanned here runs AFTER fenced/inline code (and any earlier markdown
 * image) have already been stashed, so a code span or fence typed INSIDE
 * this tag's `alt`/`src` (`` alt="`x`" ``) is, at this point, a live
 * `CODE_MARK`/`FENCE_MARK` placeholder sitting in `attrs` — and a `![]()`
 * image stashed just before this one runs can leave a `TAG_MARK` there too.
 * Building a tag around any of those and stashing it would let the FINAL
 * restore pass (`markdown` below) expand that placeholder into real markup
 * INSIDE the emitted attribute, rather than the inert placeholder text
 * `escapeHtml` already guarantees for every other position in the pipeline.
 * Refusing here — leaving the whole tag as literal escaped text, backticks
 * and all — means the stashed content still restores normally in that plain
 * text run instead, so nothing is lost, just not turned into an image.
 */
const sanitizeImgAttrs = (
  attrs: string,
  resolveImageUrl?: (url: string) => string,
): string | null => {
  if (ANY_MARK_RE.test(attrs)) return null;
  const rawSrc = getQuotedAttr(attrs, "src");
  if (!rawSrc || (!HTML_IMG_SRC_RE.test(rawSrc) && !REL_IMG_SRC_RE.test(rawSrc))) return null;
  const src = resolveImageUrl ? resolveImageUrl(rawSrc) : rawSrc;
  const alt = getQuotedAttr(attrs, "alt") ?? "";
  const title = getQuotedAttr(attrs, "title");
  const titleAttr = title ? ` title="${title}"` : "";
  const width = getDigitAttr(attrs, "width");
  const height = getDigitAttr(attrs, "height");
  const widthAttr = width ? ` width="${width}"` : "";
  const heightAttr = height ? ` height="${height}"` : "";
  return `<img src="${src}" alt="${alt}"${titleAttr}${widthAttr}${heightAttr} class="comment-image" loading="lazy" referrerpolicy="no-referrer">`;
};

/**
 * Sanitizes safe `<a href="https://...">...</a>` HTML links that wrap content (such as images).
 */
const sanitizeHtmlLinks = (text: string): string =>
  text.replace(/&lt;a\b([\s\S]*?)&gt;([\s\S]*?)&lt;\/a&gt;/gi, (match, attrs, inner) => {
    const href = getQuotedAttr(attrs, "href");
    if (!href || !HTML_IMG_SRC_RE.test(href)) return match;
    return `<a href="${href}" target="_blank" rel="noreferrer">${inner}</a>`;
  });

/**
 * Finds every raw `&lt;img…&gt;` occurrence, stashing a sanitized
 * replacement (via the shared `tags`/`TAG_MARK` mechanism the markdown
 * image rule above also uses) for each one that has a valid `src`, and
 * leaving everything else — malformed tags, tags with no usable `src`,
 * unterminated tags — untouched as literal escaped text.
 */
const stashHtmlImgTags = (
  text: string,
  tags: string[],
  resolveImageUrl?: (url: string) => string,
): string => {
  const openRe = new RegExp(HTML_IMG_OPEN_RE);
  let out = "";
  let cursor = 0;
  let match: RegExpExecArray | null;
  while ((match = openRe.exec(text))) {
    const tagStart = match.index;
    const scanned = scanImgTag(text, openRe.lastIndex);
    if (!scanned) {
      // Unterminated, spans a blank line, or ran past the length backstop
      // (see `scanImgTag`) — leave this occurrence as literal text.
      // `openRe.lastIndex` is already positioned right after THIS `&lt;img`
      // (exec's own default advance, untouched above), so the loop's next
      // iteration finds the next `&lt;img` on its own; a single bad tag
      // must not cost every later, well-formed one.
      continue;
    }
    const sanitized = sanitizeImgAttrs(scanned.attrs, resolveImageUrl);
    if (!sanitized) {
      // No valid src: leave this occurrence as literal text and resume
      // scanning right after it, rather than re-entering its own attrs.
      openRe.lastIndex = scanned.end;
      continue;
    }
    out += text.slice(cursor, tagStart);
    tags.push(sanitized);
    out += `${TAG_MARK}${tags.length - 1}${TAG_MARK}`;
    cursor = scanned.end;
    openRe.lastIndex = scanned.end;
  }
  return out + text.slice(cursor);
};

/**
 * Just enough markdown for PR bodies and comments. Input is escaped first, so
 * the replacements below can never introduce live markup.
 *
 * `resolveUrl` defaults to `resolveMentionUrl` with NO participant data —
 * still correctly links a well-known bot's login to its `apps/<slug>` page
 * (the confirmed bug this default exists to fix by itself), just without
 * this PR's own confirmation that a login sharing a well-known bot's name is
 * actually a real, distinct human/org account here. Callers that already
 * have this PR's review data (`useReview()` — every comment-rendering call
 * site does) should pass `resolveMentionUrl(login, buildParticipantKinds(review))`
 * instead, which additionally protects that collision case.
 */
export const markdown = (
  text: string | null | undefined,
  resolveUrl: (login: string) => string = (login) => resolveMentionUrl(login, NO_PARTICIPANT_KINDS),
  resolveImageUrl?: (url: string) => string,
): string => {
  const blocks: string[] = [];
  const clean = (text ?? "").replace(STRIP_MARKS_RE, "").replace(/\r\n?/g, "\n");

  // Extract reference-style link definitions: [id]: url "optional title"
  const refs = new Map<string, { url: string; title?: string }>();
  const unreferenced = clean.replace(
    /^[ ]{0,3}\[([^\]]+)\]:\s*(\S+)(?:[ \t]+(?:"([^"]*)"|'([^']*)'))?/gm,
    (_match, id: string, url: string, t1?: string, t2?: string) => {
      refs.set(id.toLowerCase(), { url, title: t1 ?? t2 });
      return "";
    },
  );
  // Expand reference-style images and links
  const expandedRefs = unreferenced
    .replace(/!\[([^\]]*)\]\[([^\]]*)\]/g, (match, alt: string, id: string) => {
      const targetId = (id || alt).toLowerCase();
      const target = refs.get(targetId);
      if (!target) return match;
      const titlePart = target.title ? ` "${target.title}"` : "";
      return `![${alt}](${target.url}${titlePart})`;
    })
    .replace(/\[([^\]]+)\]\[([^\]]*)\]/g, (match, linkText: string, id: string) => {
      const targetId = (id || linkText).toLowerCase();
      const target = refs.get(targetId);
      if (!target) return match;
      return `[${linkText}](${target.url})`;
    });

  const fenced = escapeHtml(expandedRefs).replace(/```([\s\S]*?)```/g, (_match, code) => {
    blocks.push(code.replace(/^\w*\n/, ""));
    return `${FENCE_MARK}${blocks.length - 1}${FENCE_MARK}`;
  });
  // Inline code is stashed the same way, and BEFORE mentions/other inline
  // markup are processed — an `@user` (or `**bold**`) inside a code span
  // must render as literal text, not a link or markup.
  const inlineCode: string[] = [];
  const stashed = fenced.replace(/`([^`\n]+)`/g, (_match, code) => {
    inlineCode.push(code);
    return `${CODE_MARK}${inlineCode.length - 1}${CODE_MARK}`;
  });
  // Images FIRST, before mentions/emphasis/links: `![alt](url)` shares the
  // link shape (so the link rule would claim it and leave a stray `!`), and
  // its alt text becomes an ATTRIBUTE VALUE — the one place in this pipeline
  // where user text lands inside quotes. Running here means no rule has
  // generated any markup yet, and the emitted tag is stashed immediately so
  // no later rule can reach into it. Comment attachments (src/attachments.ts)
  // are exactly this syntax, as are images GitHub users have always posted.
  // `referrerpolicy="no-referrer"`, same reasoning as `sanitizeImgAttrs`'s
  // own raw-`<img>` template: `url` is an arbitrary attacker-chosen host.
  const tags: string[] = [];
  const withImages = stashed.replace(
    IMAGE_RE,
    (_match, alt: string, rawUrl: string, t1?: string, t2?: string, t3?: string, t4?: string) => {
      const title = t1 ?? t2 ?? t3 ?? t4;
      const titleAttr = title ? ` title="${title}"` : "";
      const url = resolveImageUrl ? resolveImageUrl(rawUrl) : rawUrl;
      tags.push(
        `<img src="${url}" alt="${alt}"${titleAttr} class="comment-image" loading="lazy" referrerpolicy="no-referrer">`,
      );
      return `${TAG_MARK}${tags.length - 1}${TAG_MARK}`;
    },
  );
  // Raw HTML `<img>` tags (GitHub's pasted-screenshot markup) get the same
  // treatment, stashed into the same `tags` array — see `stashHtmlImgTags`.
  const withHtmlImages = stashHtmlImgTags(withImages, tags, resolveImageUrl);
  const withHtmlLinks = sanitizeHtmlLinks(withHtmlImages);
  const inline = linkifyMentions(withHtmlLinks, resolveUrl)
    .replace(/^###### (.*)$/gm, "<h6>$1</h6>")
    .replace(/^##### (.*)$/gm, "<h5>$1</h5>")
    .replace(/^#### (.*)$/gm, "<h4>$1</h4>")
    .replace(/^### (.*)$/gm, "<h3>$1</h3>")
    .replace(/^## (.*)$/gm, "<h2>$1</h2>")
    .replace(/^# (.*)$/gm, "<h1>$1</h1>")
    .replace(/\*\*([^*\n]+)\*\*/g, "<strong>$1</strong>")
    .replace(/(^|\W)_([^_\n]+)_(?=\W|$)/g, "$1<em>$2</em>")
    .replace(/^\s*[-*] (.*)$/gm, "<li>$1</li>")
    .replace(/(<li>[\s\S]*?<\/li>)(?!\s*<li>)/g, "<ul>$1</ul>")
    // Links stay HERE, after emphasis, so `[**bold**](url)` still bolds: link
    // text becomes element CONTENT, not an attribute value, so it carries none
    // of the attribute-breakout risk the image rule above has to design for.
    .replace(LINK_RE, '<a href="$2" target="_blank" rel="noreferrer">$1</a>')
    .replace(
      /(^|[\s(])(https?:\/\/[^\s)<]+)/g,
      '$1<a href="$2" target="_blank" rel="noreferrer">$2</a>',
    );
  const codeMarkRe = new RegExp(`${CODE_MARK}(\\d+)${CODE_MARK}`, "g");
  const fenceMarkRe = new RegExp(`${FENCE_MARK}(\\d+)${FENCE_MARK}`, "g");
  const tagMarkRe = new RegExp(`${TAG_MARK}(\\d+)${TAG_MARK}`, "g");
  return (
    inline
      // Code/fence restore BEFORE tag restore, deliberately: `sanitizeImgAttrs`
      // already refuses to stash a tag whose attrs still hold a stash mark
      // (see its doc), so by this point NEITHER order can actually observe a
      // CODE_MARK/FENCE_MARK nested inside a spliced-in tag string — but
      // ordering it this way regardless means that invariant isn't the ONLY
      // thing standing between a nested mark and live markup landing inside
      // an emitted `alt`/`src`. Splicing tags in LAST also means whatever a
      // tag string contains is exactly what a browser parses next; nothing
      // spliced in earlier gets a further pass run over it.
      .replace(codeMarkRe, (_match, index) => `<code>${inlineCode[Number(index)]}</code>`)
      .replace(fenceMarkRe, (_match, index) => `<pre><code>${blocks[Number(index)]}</code></pre>`)
      .replace(tagMarkRe, (_match, index) => tags[Number(index)] ?? "")
      .replace(/\n{2,}/g, "<br><br>")
      .replace(/\n/g, "<br>")
      // Block tags bring their own spacing; a <br> hugging one just adds a gap.
      .replace(/(<br>\s*)+(?=<(?:h[1-6]|ul|li|pre)\b)/g, "")
      .replace(/(?<=<\/(?:h[1-6]|ul|li|pre)>)(\s*<br>)+/g, "")
  );
};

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
 * The `mention-link` class is the hovercard layer's hook: `CommentBody`
 * delegates hover/focus on rendered comment bodies to any `a.mention-link`
 * it finds, since these anchors live inside `dangerouslySetInnerHTML` and so
 * can never carry a React handler directly.
 */
const linkifyMentions = (text: string): string =>
  text.replace(
    /(^|[^\w@])@([A-Za-z0-9-]+)/g,
    (_match, before: string, login: string) =>
      `${before}<a href="https://github.com/${login}" class="mention-link" target="_blank" rel="noreferrer">@${login}</a>`,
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
const URL_PATTERN = `https?:(?:${URL_CHARS}|\\(${URL_CHARS}*\\))+`;

/**
 * `![alt](url)`. The alt class excludes `"`, `<` and the stash marks, which is
 * what makes the safety invariant TRUE BY CONSTRUCTION rather than by
 * argument: `escapeHtml` has already turned every user-typed `"`/`<` into an
 * entity, so those characters can only come from markup this module generated
 * — and the capture simply refuses them. Combined with running this rule
 * BEFORE the mention/emphasis rules (so there is no generated markup to
 * refuse yet), the alt attribute can only ever hold escaped user text.
 *
 * The cost is that a pathological alt containing a backtick, `<` or `"`
 * (e.g. ``![`a`](u)``) does not render as an image and falls through to
 * literal text. That is the safe direction to fail.
 */
const IMAGE_RE = new RegExp(`!\\[([^\\]<"${MARKS}]*)\\]\\((${URL_PATTERN})\\)`, "g");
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
 * From just after an `&lt;img` match, walks forward tracking whether we're
 * inside a `&quot;…&quot;` or `&#39;…&#39;` span, and returns the tag's
 * attributes once an UNQUOTED `&gt;` is found. Returns null if the text
 * runs out first (an unterminated `<img` — left as literal text) — which
 * also means there is no `&gt;` anywhere in the remainder of the string, so
 * the caller can stop scanning for more tags entirely rather than re-walk
 * the same tail on every subsequent (also-doomed) `&lt;img`.
 */
const scanImgTag = (text: string, start: number): ScannedImgTag | null => {
  let i = start;
  let quote: "&quot;" | "&#39;" | null = null;
  while (i < text.length) {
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

/**
 * Builds the sanitized replacement tag from a scanned tag's raw attrs, or
 * null if there's no valid `src` to anchor it on — the safe direction to
 * fail, same as the markdown image rule's alt-charset refusal: no `src`
 * means this stays literal escaped text rather than becoming a half-built
 * `<img>`.
 */
const sanitizeImgAttrs = (attrs: string): string | null => {
  const src = getQuotedAttr(attrs, "src");
  if (!src || !HTML_IMG_SRC_RE.test(src)) return null;
  const alt = getQuotedAttr(attrs, "alt") ?? "";
  const width = getDigitAttr(attrs, "width");
  const height = getDigitAttr(attrs, "height");
  const widthAttr = width ? ` width="${width}"` : "";
  const heightAttr = height ? ` height="${height}"` : "";
  return `<img src="${src}" alt="${alt}"${widthAttr}${heightAttr} class="comment-image" loading="lazy">`;
};

/**
 * Finds every raw `&lt;img…&gt;` occurrence, stashing a sanitized
 * replacement (via the shared `tags`/`TAG_MARK` mechanism the markdown
 * image rule above also uses) for each one that has a valid `src`, and
 * leaving everything else — malformed tags, tags with no usable `src`,
 * unterminated tags — untouched as literal escaped text.
 */
const stashHtmlImgTags = (text: string, tags: string[]): string => {
  const openRe = new RegExp(HTML_IMG_OPEN_RE);
  let out = "";
  let cursor = 0;
  let match: RegExpExecArray | null;
  while ((match = openRe.exec(text))) {
    const tagStart = match.index;
    const scanned = scanImgTag(text, openRe.lastIndex);
    if (!scanned) {
      // No `&gt;` anywhere in the rest of the text — nothing further can
      // close, so stop looking for more `<img` tags entirely.
      break;
    }
    const sanitized = sanitizeImgAttrs(scanned.attrs);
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
 */
export const markdown = (text: string | null | undefined): string => {
  const blocks: string[] = [];
  // Real input could (implausibly, but possibly) already contain a literal
  // NUL/SOH byte; strip both up front so they can never masquerade as one of
  // the placeholder markers below.
  const clean = (text ?? "").replace(STRIP_MARKS_RE, "");
  const fenced = escapeHtml(clean).replace(/```([\s\S]*?)```/g, (_match, code) => {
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
  const tags: string[] = [];
  const withImages = stashed.replace(IMAGE_RE, (_match, alt: string, url: string) => {
    tags.push(`<img src="${url}" alt="${alt}" class="comment-image" loading="lazy">`);
    return `${TAG_MARK}${tags.length - 1}${TAG_MARK}`;
  });
  // Raw HTML `<img>` tags (GitHub's pasted-screenshot markup) get the same
  // treatment, stashed into the same `tags` array — see `stashHtmlImgTags`.
  const withHtmlImages = stashHtmlImgTags(withImages, tags);
  const inline = linkifyMentions(withHtmlImages)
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
      .replace(tagMarkRe, (_match, index) => tags[Number(index)] ?? "")
      .replace(codeMarkRe, (_match, index) => `<code>${inlineCode[Number(index)]}</code>`)
      .replace(fenceMarkRe, (_match, index) => `<pre><code>${blocks[Number(index)]}</code></pre>`)
      .replace(/\n{2,}/g, "<br><br>")
      .replace(/\n/g, "<br>")
      // Block tags bring their own spacing; a <br> hugging one just adds a gap.
      .replace(/(<br>\s*)+(?=<(?:h[1-6]|ul|li|pre)\b)/g, "")
      .replace(/(?<=<\/(?:h[1-6]|ul|li|pre)>)(\s*<br>)+/g, "")
  );
};

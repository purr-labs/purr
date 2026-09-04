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
  const inline = linkifyMentions(withImages)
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

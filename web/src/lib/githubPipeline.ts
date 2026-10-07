// Unit 2 of the rendering pipeline (see
// `docs/superpowers/specs/2026-09-22-github-flavored-markdown-rendering-design.md`).
//
// GitHub Flavored Markdown rendering consists of two distinct stages:
//   1. A CommonMark+GFM parser (`markdown-it`) that converts markdown text into HTML.
//   2. An HTML/AST post-processing pipeline that decorates the output with GitHub-specific
//      constructs that no standard CommonMark parser provides:
//        - Emoji shortcodes (`:tada:` -> 🎉)
//        - Issue and pull request references (`#123`, `owner/repo#123`, `GH-123`)
//        - User and bot mentions (`@login` -> `<a class="mention-link" ...>`)
//        - `rel="nofollow"` on external web links
//
// Operating directly on markdown-it's TOKEN STREAM via `md.core.ruler` is the central
// architectural requirement of this module. By mutating the token stream before HTML
// rendering, we cleanly distinguish prose text from code spans (`code_inline`), fenced code
// blocks (`fence`), HTML tags, attribute values, and autolinked URLs for free. This replaces
// the fragile stash-and-restore delimiter machinery from the retired regex renderer.

import type { MarkdownIt, StateCore, Token } from "markdown-it";

/**
 * Options configuring repository context and actor mention resolution.
 */
export interface GithubPipelineOptions {
  /**
   * Repository context for resolving bare issue/PR numbers like `#123` and `GH-123`.
   * When omitted (e.g. in composer preview or context-free rendering), bare references
   * remain plain text rather than guessing a destination repository.
   */
  repo?: {
    owner: string;
    repo: string;
  };

  /**
   * Resolves a GitHub login into a profile URL.
   *
   * While human users live at `https://github.com/<login>`, GitHub Apps and bot accounts
   * live at `https://github.com/apps/<slug>`. Callers pass `resolveMentionUrl` from
   * `queries.ts` / `mentionLinks.ts` to route verified bot participants correctly.
   * Defaults to `https://github.com/<login>` when omitted.
   */
  resolveMentionUrl?: (login: string) => string;
}

/**
 * Built-in emoji shortcode mappings for GitHub's most common reactions and indicators.
 *
 * Covers the minimum required set (tada, +1, -1, rocket, smile, heart, eyes,
 * white_check_mark, x, warning, fire, sparkles, bug, memo, wrench, zap) alongside
 * common GitHub aliases and reactions. Any unmapped shortcode stays as literal text.
 */
const EMOJI_MAP: Record<string, string> = {
  // Required minimum set
  tada: "🎉",
  "+1": "👍",
  "-1": "👎",
  rocket: "🚀",
  smile: "😄",
  heart: "❤️",
  eyes: "👀",
  white_check_mark: "✅",
  x: "❌",
  warning: "⚠️",
  fire: "🔥",
  sparkles: "✨",
  bug: "🐛",
  memo: "📝",
  wrench: "🔧",
  zap: "⚡",

  // Common GitHub aliases and reaction shortcodes
  thumbsup: "👍",
  thumbsdown: "👎",
  party_popper: "🎉",
  partying_face: "🥳",
  laughing: "😆",
  joy: "😂",
  sob: "😭",
  thinking: "🤔",
  pray: "🙏",
  clap: "👏",
  raised_hands: "🙌",
  star: "⭐",
  check: "✔",
  heavy_check_mark: "✔️",
  art: "🎨",
  recycle: "♻️",
  construction: "🚧",
  bulb: "💡",
  package: "📦",
  lock: "🔒",
  unlock: "🔓",
  link: "🔗",
  mag: "🔍",
  100: "💯",
};

/**
 * Replaces known `:shortcode:` patterns with their Unicode emoji equivalents.
 * Unknown shortcodes (e.g. `:not_a_real_emoji:`) are preserved as literal text.
 */
const replaceEmojis = (text: string): string =>
  text.replace(
    /:([a-zA-Z0-9_+-]+):/g,
    (match, name: string) =>
      (Object.hasOwn(EMOJI_MAP, name) ? EMOJI_MAP[name] : undefined) ?? match,
  );

/**
 * Determines whether a URL is external to the Purr application.
 *
 * Purr-internal URLs (such as `/api/asset-proxy?url=...` or relative fragment paths)
 * must not receive `nofollow`. Absolute HTTP/HTTPS URLs and protocol-relative `//` URLs
 * are external destinations and must receive `rel="nofollow"` to match GitHub semantics.
 */
const isExternalUrl = (url: string): boolean => /^(?:https?:)?\/\//i.test(url);

/**
 * Adds the relation tokens an external link must carry, preserving any already
 * present and never duplicating one.
 *
 * `nofollow` matches GitHub. `noreferrer` does NOT come from GitHub — it is
 * required because purr renders these links with `target="_blank"`, which
 * GitHub does not. A purr URL carries owner/repo/PR number, so without
 * `noreferrer` the Referer header hands the destination site the name of a
 * potentially private repository. The retired renderer always emitted
 * `rel="noreferrer"`; dropping it here would have been a silent privacy
 * regression. `noreferrer` also implies `noopener`, closing reverse-tabnabbing
 * on any browser that does not already imply it for `target="_blank"`.
 */
const EXTERNAL_LINK_REL = ["nofollow", "noreferrer"] as const;

const addExternalRel = (token: Token): void => {
  const existing = String(token.attrGet("rel") ?? "")
    .split(/\s+/)
    .filter(Boolean);
  for (const value of EXTERNAL_LINK_REL) {
    if (!existing.includes(value)) {
      existing.push(value);
    }
  }
  token.attrSet("rel", existing.join(" "));
};

/**
 * GFM's `www.` autolink literal, as a source fragment shared by both pattern
 * variants below.
 *
 * GFM validates a host by its SHAPE, not against a TLD list — `www.host.test`
 * and `www.internal.corp` are links on github.com even though neither TLD is
 * registered. markdown-it's `linkify-it` does the reverse: it consults a fixed
 * TLD list AND (with `fuzzyLink` on) autolinks bare domains with no `www.` at
 * all. In a code-review tool that second behavior is actively harmful, because
 * `md`, `sh`, `py` and `io` are all ccTLDs — a comment mentioning `README.md`
 * or `build.sh` had the FILENAME turned into a broken external link. `fuzzyLink`
 * is therefore off in `markdown.ts`, and scheme-less autolinking is done here to
 * GFM's rule instead.
 *
 * A match may only begin at the start of the text or after whitespace or one of
 * `*_~(`, so `foo.www.bar` is not a link.
 */
const WWW_AUTOLINK = String.raw`(?<wwwPrefix>^|[\s*_~(])(?<wwwUrl>www\.[a-zA-Z0-9_-]+(?:\.[a-zA-Z0-9_-]+)+[^\s<]*)`;

/**
 * GFM's domain rule: at least two non-empty segments, and neither of the LAST
 * two may contain an underscore. Verified against GitHub, which links
 * `www.a_b.example.com` but not `www.a_b.c_d.com`.
 */
const hasValidGfmHost = (host: string): boolean => {
  const segments = host.split(".");
  if (segments.length < 2 || segments.some((segment) => segment.length === 0)) return false;
  return !segments.slice(-2).some((segment) => segment.includes("_"));
};

/**
 * Trims the trailing characters GFM excludes from an autolink: sentence
 * punctuation, an unbalanced closing paren (so `(www.x.com)` links the host but
 * `www.x.com/a(b)c` keeps its parens), and a trailing HTML entity.
 */
const trimAutolinkTail = (url: string): string => {
  let out = url;
  for (;;) {
    const before = out;
    out = out.replace(/[?!.,:*_~'"]+$/, "");
    while (out.endsWith(")")) {
      const opens = (out.match(/\(/g) ?? []).length;
      const closes = (out.match(/\)/g) ?? []).length;
      if (closes <= opens) break;
      out = out.slice(0, -1);
    }
    out = out.replace(/&[a-zA-Z0-9]+;$/, "");
    if (out === before) return out;
  }
};

/**
 * GFM's email autolink literal.
 *
 * Implemented here rather than left to linkify-it's `fuzzyEmail`, which
 * disagrees with GitHub in both directions. Every rule below was verified
 * against GitHub's live renderer: the domain MAY contain `_` and a segment may
 * begin with `-` (`a@b_c.example` and `a@-b.example` are both links), but it
 * may not contain `+` (`hello@mail+xyz.example` is not), must contain at least
 * one `.` (`a@b` is not), and may not end in `-` or `_` (`a@b.example-` is not).
 *
 * The alternative is placed LAST so the numbered capture groups of the mention
 * and issue-reference alternatives keep their indices; it still wins over the
 * mention rule because regex alternation is leftmost-first and an email match
 * begins earlier in the text than the `@` inside it. That ordering fixes a real bug: in
 * `foo+@bar.example.com`, an unrecognised email left `@bar` to be matched as an
 * @mention and linked to a GitHub profile, turning an address written in a
 * comment into a link to a user who may not exist.
 */
const EMAIL_AUTOLINK = String.raw`(?<emailPrefix>^|[^\w.+-])(?<email>[A-Za-z0-9._+-]+@[A-Za-z0-9_-]+(?:\.[A-Za-z0-9_-]+)+)`;

/** GFM: an email autolink may not end in `-` or `_`. */
const hasValidGfmEmailTail = (email: string): boolean => !/[-_]$/.test(email);

/**
 * Markdown-it plugin implementing purr's GitHub post-processing pipeline on the token stream.
 *
 * Runs after markdown-it's inline parsing and autolinking have completed, decorating
 * plain text tokens with emoji replacements, mention links, issue links, and external link `rel`.
 */
export const githubPipeline = (md: MarkdownIt, options: GithubPipelineOptions = {}): void => {
  const repo = options.repo;
  const hasRepo = Boolean(repo?.owner?.trim() && repo?.repo?.trim());
  const resolveMention =
    options.resolveMentionUrl ?? ((login: string) => `https://github.com/${login}`);

  // This plugin owns scheme-less autolinking, so linkify-it's competing fuzzy
  // matching is switched off here rather than at the call site — otherwise it
  // claims the text first and our GFM rules never see it. Scheme-qualified URLs
  // (`https://…`) are NOT fuzzy and are still linkify's job.
  md.linkify.set({ fuzzyLink: false, fuzzyEmail: false, fuzzyIP: false });

  // Push rule to the end of core ruler so it executes after inline and linkify
  md.core.ruler.push("github_pipeline", (state: StateCore): void => {
    // Regular expression matching GitHub reference patterns:
    //   1. Mentions: (^|[^\w@])@([A-Za-z0-9-]+)
    //      Must be preceded by non-word/non-@ or start of line to avoid matching email addresses
    //      like `foo@bar.com` or mid-word `@`.
    //   2. Cross-repository references: (^|[^\w/])(owner/repo)#(\d+)(?!\w)
    //      Explicit repository qualification (`cli/cli#4242`).
    //   3. Issue references requiring repository context:
    //      - GH-123: (^|[^\w])(?:GH|gh)-(\d+)(?!\w)
    //      - Bare #123: (^|[^\w])#(\d+)(?!\w)
    //      Only enabled when `hasRepo` is true. With no repository context, bare numbers
    //      must remain plain text so callers never guess a repository.
    const pattern = new RegExp(
      hasRepo
        ? String.raw`(?:(^|[^\w@])@([A-Za-z0-9-]+))|(?:(^|[^\w/])([a-zA-Z0-9_.-]+)\/([a-zA-Z0-9_.-]+)#(\d+)(?!\w))|(?:(^|[^\w])(?:GH|gh)-(\d+)(?!\w))|(?:(^|[^\w])#(\d+)(?!\w))|(?:${WWW_AUTOLINK})|(?:${EMAIL_AUTOLINK})`
        : String.raw`(?:(^|[^\w@])@([A-Za-z0-9-]+))|(?:(^|[^\w/])([a-zA-Z0-9_.-]+)\/([a-zA-Z0-9_.-]+)#(\d+)(?!\w))|(?:${WWW_AUTOLINK})|(?:${EMAIL_AUTOLINK})`,
      "g",
    );

    for (const blockToken of state.tokens) {
      if (blockToken.type === "html_block" && /<\/?script\b/i.test(blockToken.content)) {
        blockToken.type = "text";
      }

      if (blockToken.type !== "inline" || !blockToken.children) continue;

      const newChildren: Token[] = [];
      let linkDepth = 0;
      let autolinkDepth = 0;

      for (let i = 0; i < blockToken.children.length; i++) {
        const token = blockToken.children[i];
        if (!token) continue;

        // Demote an inline <script> to text so it renders ESCAPED AND VISIBLE.
        // This is fidelity, not this module's security guarantee: GitHub's own
        // renderer returns `&lt;script&gt;alert(1)&lt;/script&gt;` for a script
        // tag in a comment (verified live), showing a reviewer what was actually
        // written instead of silently swallowing it. `sanitizeHtml` runs last and
        // remains the boundary that makes any script element inert regardless.
        if (token.type === "html_inline" && /<\/?script\b/i.test(token.content)) {
          token.type = "text";
        }

        // Track link depth to prevent nested links (HTML prohibits <a> inside <a>)
        if (token.type === "link_open") {
          linkDepth++;
          if (token.info === "auto" || token.markup === "linkify" || token.markup === "autolink") {
            autolinkDepth++;
          }
          const hrefVal = token.attrGet("href");
          const href = hrefVal !== null && hrefVal !== undefined ? String(hrefVal) : null;
          if (href && isExternalUrl(href)) {
            addExternalRel(token);
          }
          newChildren.push(token);
          continue;
        }

        if (token.type === "link_close") {
          if (autolinkDepth > 0) autolinkDepth--;
          if (linkDepth > 0) linkDepth--;
          newChildren.push(token);
          continue;
        }

        // Non-text tokens (code spans, HTML tags, formatting tags) are passed through untouched.
        // This is why token stream processing is robust: code spans and fences are never modified.
        if (token.type !== "text") {
          newChildren.push(token);
          continue;
        }

        // Inside autolinks (e.g. `https://x.test/page#123` or `<https://x.test>`):
        // Neither emojis nor issue references nor mentions may apply.
        if (autolinkDepth > 0) {
          newChildren.push(token);
          continue;
        }

        // Inside standard markdown links (`[Ship it :tada:](url)`):
        // Mentions and issue numbers cannot form nested <a> tags, but emoji shortcodes still apply.
        if (linkDepth > 0) {
          token.content = replaceEmojis(token.content);
          newChildren.push(token);
          continue;
        }

        // Normal prose text outside any link:
        // First substitute emojis, then tokenize mentions and issue references.
        const textWithEmojis = replaceEmojis(token.content);
        pattern.lastIndex = 0;
        let lastPos = 0;
        let match: RegExpExecArray | null;
        let matchedAny = false;

        while ((match = pattern.exec(textWithEmojis)) !== null) {
          matchedAny = true;
          // Capture group indices:
          // match[1]: mention boundary prefix, match[2]: mention login
          // match[3]: cross-repo boundary prefix, match[4]: owner, match[5]: repo, match[6]: issue num
          // match[7]: GH boundary prefix, match[8]: GH issue num
          // match[9]: bare issue boundary prefix, match[10]: bare issue num
          const prefix =
            match[1] ||
            match[3] ||
            match[7] ||
            match[9] ||
            match.groups?.wwwPrefix ||
            match.groups?.emailPrefix ||
            "";
          const linkStart = match.index + prefix.length;
          const linkEnd = match.index + match[0].length;
          const linkText = match[0].slice(prefix.length);

          // Push any plain text preceding this reference
          if (linkStart > lastPos) {
            const leadingText = new state.Token("text", "", 0);
            leadingText.content = textWithEmojis.slice(lastPos, linkStart);
            leadingText.level = token.level;
            newChildren.push(leadingText);
          }

          const email = match.groups?.email;
          if (email !== undefined) {
            if (!hasValidGfmEmailTail(email)) {
              const plain = new state.Token("text", "", 0);
              plain.content = textWithEmojis.slice(linkStart, linkEnd);
              plain.level = token.level;
              newChildren.push(plain);
              lastPos = linkEnd;
              continue;
            }
            const open = new state.Token("link_open", "a", 1);
            open.attrs = [
              ["href", `mailto:${email}`],
              ["target", "_blank"],
              ["rel", "noreferrer"],
            ];
            open.level = token.level;
            newChildren.push(open);

            const content = new state.Token("text", "", 0);
            content.content = email;
            content.level = token.level + 1;
            newChildren.push(content);

            const close = new state.Token("link_close", "a", -1);
            close.level = token.level;
            newChildren.push(close);

            lastPos = linkEnd;
            continue;
          }

          const wwwUrl = match.groups?.wwwUrl;
          if (wwwUrl !== undefined) {
            // GFM `www.` autolink literal. The regex is deliberately greedy to
            // the next space; GFM's trailing rules are applied here instead,
            // and an invalid host falls through to plain text.
            const trimmed = trimAutolinkTail(wwwUrl);
            const host = trimmed.split(/[/?#]/, 1)[0] ?? "";
            if (!hasValidGfmHost(host)) {
              const plain = new state.Token("text", "", 0);
              plain.content = textWithEmojis.slice(linkStart, linkEnd);
              plain.level = token.level;
              newChildren.push(plain);
              lastPos = linkEnd;
              continue;
            }

            const open = new state.Token("link_open", "a", 1);
            // No scheme in the source, so GFM supplies `http://` — matching
            // github.com, which links `www.x.com` to `http://www.x.com`.
            open.attrs = [["href", `http://${trimmed}`]];
            open.level = token.level;
            addExternalRel(open);
            newChildren.push(open);

            const content = new state.Token("text", "", 0);
            content.content = trimmed;
            content.level = token.level + 1;
            newChildren.push(content);

            const close = new state.Token("link_close", "a", -1);
            close.level = token.level;
            newChildren.push(close);

            // Characters trimmed off the tail are ordinary text again.
            lastPos = linkStart + trimmed.length;
            continue;
          }

          if (match[2]) {
            // @mention
            // The `mention-link` class is load-bearing: `CommentBody` delegates hovercard
            // hover and focus events to any `a.mention-link` element in rendered comment bodies.
            const login = match[2];
            const href = resolveMention(login);
            const open = new state.Token("link_open", "a", 1);
            open.attrs = [
              ["class", "mention-link"],
              ["href", href],
              ["target", "_blank"],
              ["rel", "noreferrer"],
            ];
            open.level = token.level;
            newChildren.push(open);

            const content = new state.Token("text", "", 0);
            content.content = linkText;
            content.level = token.level + 1;
            newChildren.push(content);

            const close = new state.Token("link_close", "a", -1);
            close.level = token.level;
            newChildren.push(close);
          } else if (match[4] && match[5] && match[6]) {
            // Cross-repository reference: owner/repo#123
            const owner = match[4];
            const repoName = match[5];
            const num = match[6];
            const href = `https://github.com/${owner}/${repoName}/issues/${num}`;
            const open = new state.Token("link_open", "a", 1);
            open.attrs = [["href", href]];
            addExternalRel(open);
            open.level = token.level;
            newChildren.push(open);

            const content = new state.Token("text", "", 0);
            content.content = linkText;
            content.level = token.level + 1;
            newChildren.push(content);

            const close = new state.Token("link_close", "a", -1);
            close.level = token.level;
            newChildren.push(close);
          } else if (match[8] && repo) {
            // GH-123 reference against repository context
            const num = match[8];
            const href = `https://github.com/${repo.owner}/${repo.repo}/issues/${num}`;
            const open = new state.Token("link_open", "a", 1);
            open.attrs = [["href", href]];
            addExternalRel(open);
            open.level = token.level;
            newChildren.push(open);

            const content = new state.Token("text", "", 0);
            content.content = linkText;
            content.level = token.level + 1;
            newChildren.push(content);

            const close = new state.Token("link_close", "a", -1);
            close.level = token.level;
            newChildren.push(close);
          } else if (match[10] && repo) {
            // Bare #123 reference against repository context
            const num = match[10];
            const href = `https://github.com/${repo.owner}/${repo.repo}/issues/${num}`;
            const open = new state.Token("link_open", "a", 1);
            open.attrs = [["href", href]];
            addExternalRel(open);
            open.level = token.level;
            newChildren.push(open);

            const content = new state.Token("text", "", 0);
            content.content = linkText;
            content.level = token.level + 1;
            newChildren.push(content);

            const close = new state.Token("link_close", "a", -1);
            close.level = token.level;
            newChildren.push(close);
          }

          lastPos = linkEnd;
        }

        // If no references matched in this text token, keep the emoji-substituted text
        if (!matchedAny) {
          token.content = textWithEmojis;
          newChildren.push(token);
        } else if (lastPos < textWithEmojis.length) {
          // Push any remaining text after the last reference
          const trailingText = new state.Token("text", "", 0);
          trailingText.content = textWithEmojis.slice(lastPos);
          trailingText.level = token.level;
          newChildren.push(trailingText);
        }
      }

      blockToken.children = newChildren;
    }
  });
};

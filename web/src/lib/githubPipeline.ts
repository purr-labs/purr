// Unit 2 of the rendering pipeline.
//
// GitHub Flavored Markdown rendering consists of two distinct stages:
//   1. A CommonMark+GFM parser (`markdown-it`) that converts markdown text into HTML.
//   2. An HTML/AST post-processing pipeline that decorates the output with GitHub-specific
//      constructs that no standard CommonMark parser provides:
//        - Emoji shortcodes (`:tada:` -> 🎉)
//        - Issue and pull request references (`#123`, `owner/repo#123`, `GH-123`)
//        - User and bot mentions (`@login` -> `<a href="...">`)
//
// Operating directly on markdown-it's TOKEN STREAM via `md.core.ruler` is the central
// architectural requirement of this module. By mutating the token stream before HTML
// rendering, we cleanly distinguish prose text from code spans (`code_inline`), fenced code
// blocks (`fence`), HTML tags, attribute values, and autolinked URLs for free. This replaces
// the fragile stash-and-restore delimiter machinery from the retired regex renderer.

import type { MarkdownIt, StateCore, Token } from "markdown-it";
import { isValidUsername, USERNAME_SOURCE, type WebUrlBuilder } from "@purr/github-refs";

const linkedTextTokens = new WeakSet<Token>();

/** True when `token` is a `text` token inside a Markdown or autolinked `<a>` element. */
export const isLinkedTextToken = (token: Token): boolean => linkedTextTokens.has(token);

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
   * Builds links on the host's web origin (`useWebUrl`). Without it, issue/PR references
   * and (with no `resolveMentionUrl`) mentions render as text: no host is guessed.
   */
  webUrl?: WebUrlBuilder;

  /**
   * Resolves a GitHub login into a profile URL, or `undefined` for none (the mention
   * renders as text).
   *
   * While human users live at `<origin>/<login>`, GitHub Apps and bot accounts live at
   * `<origin>/apps/<slug>`. Callers pass `resolveMentionUrl` from `queries.ts` /
   * `mentionLinks.ts` to route verified bot participants correctly. Defaults to
   * `<origin>/<login>` through `webUrl` when omitted.
   */
  resolveMentionUrl?: (login: string) => string | undefined;

  /**
   * Defaults to "comment". In "file" mode, @mentions and issue/PR refs (#123, GH-123,
   * owner/repo#123) are not linked.
   */
  mode?: "comment" | "file";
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
 * Raw HTML with its comments cut out, each closed where HTML's tokenizer closes
 * it: `<!-->` and `<!--->` at once, any other at the first `-->` or `--!>`.
 * `rest` is everything from an opener that never closes ("" when all close):
 * possibly a comment to the end, possibly a `<!--` inside a quoted attribute,
 * which this scan can't tell apart. One forward pass: the
 * next `-->` and `--!>` are each found once and reused until passed, where a
 * lazy `<!--[\s\S]*?-->` would rescan the rest from every unclosed opener.
 */
const cutHtmlComments = (html: string): { text: string; rest: string } => {
  let text = "";
  let pos = 0;
  let close = html.indexOf("-->");
  let bang = html.indexOf("--!>");
  for (let open = html.indexOf("<!--"); open !== -1; open = html.indexOf("<!--", pos)) {
    text += html.slice(pos, open);
    const body = open + 4;
    if (html.startsWith(">", body)) {
      pos = body + 1;
      continue;
    }
    if (html.startsWith("->", body)) {
      pos = body + 2;
      continue;
    }
    if (close !== -1 && close < body) close = html.indexOf("-->", body);
    if (bang !== -1 && bang < body) bang = html.indexOf("--!>", body);
    if (close === -1 && bang === -1) return { text, rest: html.slice(open) };
    pos = close !== -1 && (bang === -1 || close < bang) ? close + 3 : bang + 4;
  }
  return { text: text + html.slice(pos), rest: "" };
};

/**
 * Settles one raw HTML token (`html_block` or `html_inline`). A script outside
 * comments demotes it to escaped text, minus the comments (what GitHub shows).
 * An opener that never closes is kept in that text, since it may not be a
 * comment at all and a guess must not take visible text with it. A token that
 * is nothing but closed comments is dropped. Anything else stays
 * byte for byte: cutting a comment out of the middle splices its neighbours, so
 * `<!-<!---->-` would become a `<!--` the author never wrote, commenting out
 * the rest of the body. The browser's parser and `sanitizeHtml` drop the
 * comments left in.
 */
const settleRawHtml = (token: Token): void => {
  const { text, rest } = cutHtmlComments(token.content);
  if (/<\/?script\b/i.test(text)) {
    token.content = text + rest;
    token.type = "text";
  } else if (rest === "" && text.trim() === "") {
    token.content = text;
  }
};

/**
 * Markdown-it plugin implementing purr's GitHub post-processing pipeline on the token stream.
 *
 * Runs after markdown-it's inline parsing and autolinking have completed, decorating
 * plain text tokens with emoji replacements, mention links, issue links, and external link `rel`.
 */
export const githubPipeline = (md: MarkdownIt, options: GithubPipelineOptions = {}): void => {
  const repo = options.repo;
  const hasRepo = Boolean(repo?.owner?.trim() && repo?.repo?.trim());
  const isFileMode = options.mode === "file";
  const webUrl = options.webUrl;
  const resolveMention = options.resolveMentionUrl ?? ((login: string) => webUrl?.(`/${login}`));

  // This plugin owns scheme-less autolinking, so linkify-it's competing fuzzy
  // matching is switched off here rather than at the call site — otherwise it
  // claims the text first and our GFM rules never see it. Scheme-qualified URLs
  // (`https://…`) are NOT fuzzy and are still linkify's job.
  md.linkify.set({ fuzzyLink: false, fuzzyEmail: false, fuzzyIP: false });

  // Push rule to the end of core ruler so it executes after inline and linkify
  md.core.ruler.push("github_pipeline", (state: StateCore): void => {
    // Regular expression matching GitHub reference patterns:
    //   1. Mentions: (^|[^\w@])@(<username>), GitHub's username grammar
    //      (`USERNAME_SOURCE`), never cut short inside a managed user's shortcode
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
      isFileMode
        ? String.raw`(?:${WWW_AUTOLINK})|(?:${EMAIL_AUTOLINK})`
        : hasRepo
          ? String.raw`(?:(^|[^\w@])@(${USERNAME_SOURCE})(?![A-Za-z0-9]))|(?:(^|[^\w/])([a-zA-Z0-9_.-]+)\/([a-zA-Z0-9_.-]+)#(\d+)(?!\w))|(?:(^|[^\w])(?:GH|gh)-(\d+)(?!\w))|(?:(^|[^\w])#(\d+)(?!\w))|(?:${WWW_AUTOLINK})|(?:${EMAIL_AUTOLINK})`
          : String.raw`(?:(^|[^\w@])@(${USERNAME_SOURCE})(?![A-Za-z0-9]))|(?:(^|[^\w/])([a-zA-Z0-9_.-]+)\/([a-zA-Z0-9_.-]+)#(\d+)(?!\w))|(?:${WWW_AUTOLINK})|(?:${EMAIL_AUTOLINK})`,
      "g",
    );

    for (const blockToken of state.tokens) {
      if (blockToken.type === "html_block") settleRawHtml(blockToken);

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
        if (token.type === "html_inline") {
          settleRawHtml(token);
          if (token.type === "html_inline") {
            if (/^<a[\s>]/i.test(token.content)) {
              linkDepth++;
            } else if (/^<\/a\s*>/i.test(token.content)) {
              if (linkDepth > 0) linkDepth--;
            }
          }
        }

        // Track link depth to prevent nested links (HTML prohibits <a> inside <a>)
        if (token.type === "link_open") {
          linkDepth++;
          if (token.info === "auto" || token.markup === "linkify" || token.markup === "autolink") {
            autolinkDepth++;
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
          linkedTextTokens.add(token);
          newChildren.push(token);
          continue;
        }

        // Inside standard markdown links (`[Ship it :tada:](url)`):
        // Mentions and issue numbers cannot form nested <a> tags, but emoji shortcodes still apply.
        if (linkDepth > 0) {
          token.content = replaceEmojis(token.content);
          linkedTextTokens.add(token);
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
            match.groups?.wwwPrefix ||
            match.groups?.emailPrefix ||
            (isFileMode ? "" : match[1] || match[3] || match[7] || match[9] || "");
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
            linkedTextTokens.add(content);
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
            newChildren.push(open);

            const content = new state.Token("text", "", 0);
            content.content = trimmed;
            content.level = token.level + 1;
            linkedTextTokens.add(content);
            newChildren.push(content);

            const close = new state.Token("link_close", "a", -1);
            close.level = token.level;
            newChildren.push(close);

            // Characters trimmed off the tail are ordinary text again.
            lastPos = linkStart + trimmed.length;
            continue;
          }

          // A generated link (mention or issue/PR reference) to `href`, or the
          // matched text as plain text when there is no destination: with no
          // web origin known, purr never guesses a host.
          const pushReference = (href: string | undefined): void => {
            if (href === undefined) {
              const plain = new state.Token("text", "", 0);
              plain.content = linkText;
              plain.level = token.level;
              newChildren.push(plain);
              return;
            }
            const open = new state.Token("link_open", "a", 1);
            open.attrs = [["href", href]];
            open.level = token.level;
            newChildren.push(open);

            const content = new state.Token("text", "", 0);
            content.content = linkText;
            content.level = token.level + 1;
            linkedTextTokens.add(content);
            newChildren.push(content);

            const close = new state.Token("link_close", "a", -1);
            close.level = token.level;
            newChildren.push(close);
          };

          if (match[2]) {
            // @mention
            // The pipeline emits an anchor with only href; the `mention-link` class
            // is added during sanitization by markdown.ts's decorator, from
            // `sanitizeHtml`'s per-element hook, and link safety attributes are
            // set by sanitizeHtml's hook.
            const login = match[2];
            // The grammar has no length cap: a "login" past GitHub's 39
            // characters is ordinary text, never a link to no one.
            pushReference(isValidUsername(login) ? resolveMention(login) : undefined);
          } else if (match[4] && match[5] && match[6]) {
            // Cross-repository reference: owner/repo#123
            pushReference(webUrl?.(`/${match[4]}/${match[5]}/issues/${match[6]}`));
          } else if (match[8] && repo) {
            // GH-123 reference against repository context
            pushReference(webUrl?.(`/${repo.owner}/${repo.repo}/issues/${match[8]}`));
          } else if (match[10] && repo) {
            // Bare #123 reference against repository context
            pushReference(webUrl?.(`/${repo.owner}/${repo.repo}/issues/${match[10]}`));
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

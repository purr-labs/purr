import { afterEach, describe, expect, it, vi } from "vitest";
import { escapeHtml } from "@purr/highlight";

import { webUrl } from "@purr/github-refs";

import { markdown as renderMarkdown, markdownBlock, markdownFile } from "./markdown.ts";
import { parseHash } from "./lib/hash.ts";
import {
  IMAGE_KEY_ATTR,
  imageKeyOf,
  imageKeyOfCandidates,
  offeredKeyOf,
  type ResolvedImage,
} from "./lib/heldImage.ts";
import { useUi } from "./store.ts";

/** An image's key from its candidate URLs as written, in order (as the renderer computes it). */
const imageKeyOfUrls = (urls: readonly string[]): string =>
  imageKeyOfCandidates(urls.map(imageKeyOf));
/** The key of the URL an image's Load offers, or null when it offers none. */
const offered = (img: Element | null | undefined): string | null =>
  offeredKeyOf(img?.getAttribute(IMAGE_KEY_ATTR) ?? "");

const GITHUB = (path: string): string => webUrl("https://github.com", path);
const ENTERPRISE = (path: string): string => webUrl("https://ghe.example:8443", path);

/** `markdown()` on github.com's web origin, which these cases were written against. */
const markdown = (
  text: string,
  resolveUrl?: (login: string) => string | undefined,
  resolveImageUrl?: (url: string) => string,
  repo?: string,
) => renderMarkdown(text, resolveUrl, resolveImageUrl, repo, GITHUB);

/** Every anchor's `href` in rendered HTML, in order. */
const hrefs = (html: string): (string | null)[] => {
  const host = document.createElement("div");
  host.innerHTML = html;
  return [...host.querySelectorAll("a")].map((a) => a.getAttribute("href"));
};

/** Renders a comment body and hands back the parsed DOM to assert against. */
const parse = (source: string): HTMLElement => {
  const host = document.createElement("div");
  host.innerHTML = markdown(source).html;
  return host;
};

/** A `resolveUrl` standing in for a caller with confirmed participant data: everyone but `claude` gets the well-known-bots default. */
const resolveUrlWithClaudeAsHuman = (login: string): string =>
  login === "claude" ? "https://github.com/claude" : `https://github.com/apps/${login}`;

/** `n` raw `<img>` tags, space-joined — the adversarial shape: back-to-back `&lt;img` opens for `stashHtmlImgTags`' scanner to walk. */
const imgBody = (n: number): string =>
  Array.from({ length: n }, (_unused, i) => `<img src="https://x.test/${i}.png" alt="${i}">`).join(
    " ",
  );

/** Wall-clock time for `markdown()` alone — never the DOM parse below (jsdom building real `<img>` elements is a TEST HARNESS cost, not this module's). */
const timeMarkdown = (body: string): number => {
  const start = performance.now();
  markdown(body);
  return performance.now() - start;
};

describe("escapeHtml", () => {
  it("escapes markup characters, quotes included", () => {
    expect(escapeHtml('<a href="x">&</a>')).toBe("&lt;a href=&quot;x&quot;&gt;&amp;&lt;/a&gt;");
    expect(escapeHtml("it's")).toBe("it&#39;s");
  });
});

/** Stands in for a minted asset URL: the attachment's own, read through its change. */
const mintedResolver = (url: string): string => {
  if (url.startsWith("https://github.com/user-attachments/assets/")) {
    return `/api/pr/L1/asset/${encodeURIComponent(url.slice(url.lastIndexOf("/") + 1))}`;
  }
  return url;
};

describe("markdown", () => {
  // Through the sanitizer too: once a forged `<!--` comments the text out,
  // nothing later can bring it back.
  it("shows the text after `<!-<!---->-` as GitHub does, and drops the comments", () => {
    const html = markdown("<div>\n<!-<!---->- shown\n</div>\n\nafter").html;
    expect(html).not.toContain("<!--");
    const host = parse("<div>\n<!-<!---->- shown\n</div>\n\nafter");
    expect(host.textContent).toContain("- shown");
    expect(host.querySelector("p")?.textContent).toBe("after");
  });

  it.each([
    ["<!-->", "one"],
    ["<!--->", "two"],
    ["<!-- a --!>", "three"],
  ])("shows the text after a comment closed by %s, through the sanitizer", (opener, word) => {
    expect(parse(`${opener} ${word} <!-- x -->\n\nafter`).textContent).toContain(word);
  });

  // `<!--` inside a quoted attribute is no comment: the browser's parser reads
  // it as attribute text, so the span and its words render beside the script.
  it("keeps the text after an attribute's `<!--` when the block holds an escaped script", () => {
    const host = parse('<div><script></script><span title="<!--">review note</span></div>');
    expect(host.textContent).toContain("<script>");
    expect(host.textContent).toContain("review note");
  });

  // GFM's tagfilter (§6.11): only the `<` of a disallowed tag is escaped, and the
  // browser's parser settles comments and attributes. So a `<!--` inside an
  // attribute hides nothing, and ordinary markup next to a script still renders.
  describe.each([
    ["comment", (s: string) => markdown(s).html],
    ["file", (s: string) => markdownFile(s).html],
  ])("raw HTML around a script, %s mode", (_mode, render) => {
    const dom = (s: string): HTMLElement => {
      const host = document.createElement("div");
      host.innerHTML = render(s);
      return host;
    };

    it("shows a script after a `<!--` inside an attribute", () => {
      expect(dom('<div title="<!--"><script>note</script></div>').textContent).toContain(
        "<script>note</script>",
      );
    });

    it("keeps text between an attribute's `<!--` and a later comment", () => {
      const text = dom(
        '<div title="<!--">review note<!-- end --><script>x</script></div>',
      ).textContent;
      expect(text).toContain("review note");
      expect(text).toContain("<script>x</script>");
      expect(text).not.toContain("end");
    });

    // A `<!--` inside a quoted attribute opens no comment, so a later `-->` in
    // the text closes nothing: the words between them stay. Read as a comment,
    // they vanished, and without a script so did the whole block.
    it.each([
      '<div title="<!--">first --> second<script>x</script></div>',
      '<div title="<!--">first --> second</div>',
    ])("keeps the text before a `-->` that closes no comment: %s", (html) => {
      expect(dom(html).textContent).toContain("first --> second");
    });

    it("keeps ordinary markup and hides a real comment beside a script", () => {
      const host = dom("<div><strong>Important</strong> <script>x</script> <!-- hidden");
      expect(host.querySelector("strong")?.textContent).toBe("Important");
      expect(host.textContent).toContain("<script>x</script>");
      expect(host.textContent).not.toContain("hidden");
    });
  });

  it("renders inline code and headings", () => {
    expect(markdown("# Title\nuse `foo()`").html).toBe(
      "<h1>Title</h1><p>use <code>foo()</code></p>",
    );
  });

  // GitHub API bodies commonly carry `\r\n` (see `lib/suggestions.ts`'s own
  // doc on suggestion blocks), and every rule below assumes bare `\n` —
  // `^...$`-anchored rules in particular, since JS regex's `.`/`$` both
  // treat a bare `\r` as its own line terminator distinct from the line's
  // content, so a `\r`-terminated line fails to match `^# (.*)$` at all.
  describe("CRLF/CR line-ending normalization", () => {
    it("still recognizes a heading written with a \\r\\n line ending", () => {
      expect(markdown("# Title\r\nbody").html).toBe("<h1>Title</h1><p>body</p>");
    });

    it("still recognizes a list item written with a \\r\\n line ending", () => {
      expect(markdown("- one\r\n- two").html).toBe("<ul><li>one</li><li>two</li></ul>");
    });

    it("normalizes a lone \\r (old Mac style) the same way", () => {
      expect(markdown("# Title\rbody").html).toBe("<h1>Title</h1><p>body</p>");
    });
  });

  it("cannot smuggle live attributes through a quoted link target (XSS)", () => {
    // A raw `"` in the URL would close the href attribute and make onclick
    // live; escaped to &quot; it stays inert inside the href value.
    const rendered = markdown('[click me](https://a"onclick=alert(1)//)').html;
    expect(rendered).not.toContain('"onclick');
    const host = document.createElement("div");
    host.innerHTML = rendered;
    expect(host.querySelector("[onclick]")).toBeNull();
    expect(host.querySelector("a")?.getAttributeNames()).toEqual(["href", "target", "rel"]);
  });

  it("links a bare @mention to the user's GitHub profile", () => {
    expect(markdown("cc @octocat please").html).toBe(
      '<p>cc <a href="https://github.com/octocat" class="mention-link" target="_blank" rel="nofollow noreferrer">@octocat</a> please</p>',
    );
  });

  it("links a @mention at the very start of the text", () => {
    expect(markdown("@octocat thanks").html).toBe(
      '<p><a href="https://github.com/octocat" class="mention-link" target="_blank" rel="nofollow noreferrer">@octocat</a> thanks</p>',
    );
  });

  it("links an Enterprise Managed User's whole login, as a mention the hovercard opens on", () => {
    expect(markdown("cc @mona-cat_octo").html).toBe(
      '<p>cc <a href="https://github.com/mona-cat_octo" class="mention-link" target="_blank" rel="nofollow noreferrer">@mona-cat_octo</a></p>',
    );
  });

  it("leaves a would-be login past GitHub's 39 characters as text", () => {
    const tooLong = `${"x".repeat(35)}_octo`;
    expect(markdown(`cc @${tooLong}`).html).toBe(`<p>cc @${tooLong}</p>`);
  });

  it("links a hyphenated login", () => {
    expect(markdown("cc @some-user").html).toBe(
      '<p>cc <a href="https://github.com/some-user" class="mention-link" target="_blank" rel="nofollow noreferrer">@some-user</a></p>',
    );
  });

  it("links a well-known bot login to its real apps/<slug> profile, NOT github.com/<login>", () => {
    // Verified live, 2026-09-02: `gh api users/<login>` for every one of
    // these is either a 404 (`copilot`, `github-actions`) or a real but
    // UNRELATED account (`claude` is a 2009 human user, not the review bot;
    // `dependabot` is an organization) — `github.com/<login>`, the naive
    // default every OTHER mention gets, would be wrong or dead for all four.
    // `github.com/apps/<login>` is GitHub's own GraphQL `Bot.url` for all
    // six well-known logins (see `src/wellKnownBots.ts`) — some of these
    // redirect (301) to a docs page rather than 200ing directly, but that's
    // still the correct, GitHub-sanctioned destination for the mention.
    for (const login of ["copilot", "claude", "dependabot", "github-actions"]) {
      expect(markdown(`cc @${login}`).html).toBe(
        `<p>cc <a href="https://github.com/apps/${login}" class="mention-link" target="_blank" rel="nofollow noreferrer">@${login}</a></p>`,
      );
    }
  });

  it("links a hyphenated bot login (Copilot's PR-review bot) to its apps/<slug> profile", () => {
    expect(markdown("cc @copilot-pull-request-reviewer").html).toBe(
      '<p>cc <a href="https://github.com/apps/copilot-pull-request-reviewer" class="mention-link" target="_blank" rel="nofollow noreferrer">@copilot-pull-request-reviewer</a></p>',
    );
  });

  it("would NOT linkify a literal [bot] suffix, were one ever to reach this renderer", () => {
    // Defensive documentation, not a live code path today (see the test
    // above): the login charset is `[A-Za-z0-9-]+`, which stops at `[` — a
    // REST-sourced `dependabot[bot]` string would linkify only the
    // `dependabot` part (still to its real apps/dependabot profile) and
    // leave `[bot]` as trailing plain text, rather than 404ing on a mangled
    // href or throwing.
    expect(markdown("cc @dependabot[bot]").html).toBe(
      '<p>cc <a href="https://github.com/apps/dependabot" class="mention-link" target="_blank" rel="nofollow noreferrer">@dependabot</a>[bot]</p>',
    );
  });

  it("a login NOT in the well-known list still gets the plain github.com/<login> default", () => {
    expect(markdown("cc @some-random-bot").html).toBe(
      '<p>cc <a href="https://github.com/some-random-bot" class="mention-link" target="_blank" rel="nofollow noreferrer">@some-random-bot</a></p>',
    );
  });

  it("an explicit resolveUrl overrides the well-known-bots default — this PR's own confirmed data wins", () => {
    // The collision case (see lib/mentionLinks.ts): `claude` is a real,
    // distinct human account TODAY in addition to being a well-known bot
    // login — a caller with confirmed participant data must be able to
    // link HER mentions to her own profile, not the bot's apps/claude page.
    expect(markdown("cc @claude", resolveUrlWithClaudeAsHuman).html).toBe(
      '<p>cc <a href="https://github.com/claude" class="mention-link" target="_blank" rel="nofollow noreferrer">@claude</a></p>',
    );
  });

  it("does not linkify inside an inline code span", () => {
    expect(markdown("see `@octocat` there").html).toBe("<p>see <code>@octocat</code> there</p>");
  });

  it("stays inert for an XSS attempt shaped like a username", () => {
    // Everything but [A-Za-z0-9-] is outside the allowed login charset, so a
    // hostile "username" simply never matches — it survives only as the
    // plain, already-escaped text `@"><script>` would become.
    const rendered = markdown('@"><script>alert(1)</script>').html;
    expect(rendered).not.toContain("<script>");
    const host = document.createElement("div");
    host.innerHTML = rendered;
    expect(host.querySelector("script")).toBeNull();
  });

  it("links multiple mentions in the same comment", () => {
    expect(markdown("@alice and @bob").html).toBe(
      '<p><a href="https://github.com/alice" class="mention-link" target="_blank" rel="nofollow noreferrer">@alice</a> and ' +
        '<a href="https://github.com/bob" class="mention-link" target="_blank" rel="nofollow noreferrer">@bob</a></p>',
    );
  });

  it("drops an author-supplied mention-link class on a forged anchor", () => {
    // Finding I2: an author-supplied raw anchor with class="mention-link" pointing
    // to an arbitrary URL (e.g. /apps/evil) must not receive the mention-link class,
    // preventing fake GitHub App / user hovercards.
    const rendered = markdown(
      '<a class="mention-link" href="https://github.com/apps/evil">@ghost</a>',
    ).html;
    expect(rendered).toBe(
      '<p><a href="https://github.com/apps/evil" target="_blank" rel="nofollow noreferrer">@ghost</a></p>',
    );
    const host = parse(rendered);
    expect(host.querySelector("a.mention-link")).toBeNull();
    const anchor = host.querySelector("a");
    expect(anchor?.getAttribute("href")).toBe("https://github.com/apps/evil");
    expect(anchor?.classList.contains("mention-link")).toBe(false);
  });

  it("keeps mention-link on a genuine markdown @octocat mention", () => {
    const rendered = markdown("@octocat").html;
    expect(rendered).toBe(
      '<p><a href="https://github.com/octocat" class="mention-link" target="_blank" rel="nofollow noreferrer">@octocat</a></p>',
    );
    const host = parse(rendered);
    const anchor = host.querySelector("a.mention-link");
    expect(anchor).not.toBeNull();
    expect(anchor?.getAttribute("href")).toBe("https://github.com/octocat");
    expect(anchor?.textContent).toBe("@octocat");
  });

  it("keeps mention-link on a genuine mention following a raw image with link-like attributes", () => {
    const rendered = markdown('<img alt="<a href=x>" src="https://x.example/a.png"> hi @bob').html;
    const host = parse(rendered);
    const anchor = host.querySelector("a.mention-link");
    expect(anchor).not.toBeNull();
    expect(anchor?.getAttribute("href")).toBe("https://github.com/bob");
    expect(anchor?.textContent).toBe("@bob");
  });

  // Comment attachments (src/attachments.ts) post exactly this syntax, as do
  // images GitHub users have always been able to attach — before image support
  // these all rendered as a stray `!` followed by a link.
  describe("images", () => {
    it("renders an image, not a link with a leading bang", () => {
      expect(markdown("![shot.png](https://x.test/a.png)").html).toBe(
        `<p><img src="https://x.test/a.png" alt="shot.png" class="comment-image" loading="lazy" data-purr-image-key="${imageKeyOfUrls(["https://x.test/a.png"])}" referrerpolicy="no-referrer"></p>`,
      );
    });

    it("accepts an empty alt", () => {
      expect(markdown("![](https://x.test/a.png)").html).toBe(
        `<p><img src="https://x.test/a.png" alt="" class="comment-image" loading="lazy" data-purr-image-key="${imageKeyOfUrls(["https://x.test/a.png"])}" referrerpolicy="no-referrer"></p>`,
      );
    });

    it("never leaks the purr origin via a Referer header — src is an arbitrary attacker-chosen host", () => {
      const img = parse("![a](https://x.test/a.png)").querySelector("img");
      expect(img?.getAttribute("referrerpolicy")).toBe("no-referrer");
    });

    it("renders an image with a title attribute", () => {
      const img = parse('![a](https://x.test/a.png "my screenshot")').querySelector("img");
      expect(img?.getAttribute("src")).toBe("https://x.test/a.png");
      expect(img?.getAttribute("alt")).toBe("a");
      expect(img?.getAttribute("title")).toBe("my screenshot");
      expect(img?.getAttribute("class")).toBe("comment-image");
    });

    it("renders reference-style images", () => {
      const input = "![Architecture][arch]\n\n[arch]: https://x.test/arch.png";
      const img = parse(input).querySelector("img");
      expect(img?.getAttribute("src")).toBe("https://x.test/arch.png");
      expect(img?.getAttribute("alt")).toBe("Architecture");
    });

    it("renders reference-style images with title", () => {
      const input = '![Architecture][arch]\n\n[arch]: https://x.test/arch.png "System Diagram"';
      const img = parse(input).querySelector("img");
      expect(img?.getAttribute("src")).toBe("https://x.test/arch.png");
      expect(img?.getAttribute("title")).toBe("System Diagram");
    });

    it("renders relative image paths and respects resolveImageUrl", () => {
      const rendered = markdown(
        "![local](./docs/icon.png)",
        undefined,
        (url) => `https://custom.test/${url.replace(/^\.\//, "")}`,
      ).html;
      expect(rendered).toContain('src="https://custom.test/docs/icon.png"');
    });

    it("rewrites user-attachments URLs to their minted URL when resolveImageUrl mints them", () => {
      const rendered = markdown(
        '<img src="https://github.com/user-attachments/assets/df3559e8-27fe-4c6d-b65a-34050d30b873" alt="image" />',
        undefined,
        mintedResolver,
      ).html;
      expect(rendered).toContain('src="/api/pr/L1/asset/df3559e8-27fe-4c6d-b65a-34050d30b873"');
    });

    it("renders HTML <a> links wrapping <img> tags without escaping to &lt;a", () => {
      const input =
        '<a href="https://x.test/full.png"><img src="https://x.test/thumb.png" alt="thumb"></a>';
      const parsed = parse(input);
      const a = parsed.querySelector("a");
      const img = a?.querySelector("img");
      expect(a).not.toBeNull();
      expect(a?.getAttribute("href")).toBe("https://x.test/full.png");
      expect(a?.getAttribute("target")).toBe("_blank");
      expect(img?.getAttribute("src")).toBe("https://x.test/thumb.png");
      expect(parsed.innerHTML).not.toContain("&lt;a");
    });

    // The scheme is anchored to https?:, so no script-ish URL reaches `src`.
    it("refuses a javascript: URL, leaving it as inert text", () => {
      const rendered = markdown("![x](javascript:alert(1))").html;
      expect(rendered).not.toContain("<img");
      expect(rendered).not.toContain('javascript:alert(1)"');
    });

    it("refuses a data: URL", () => {
      expect(markdown("![x](data:text/html;base64,PHNjcmlwdD4=)").html).not.toContain("<img");
    });

    it("leaves an image inside a code span as literal text", () => {
      expect(markdown("`![a](https://x.test/a.png)`").html).toBe(
        "<p><code>![a](https://x.test/a.png)</code></p>",
      );
    });

    it("keeps a URL containing balanced parens intact", () => {
      // Stopping at the first `)` truncated the src and spilled the tail as text.
      expect(markdown("![a](https://x.test/Screen_(1).png)").html).toBe(
        `<p><img src="https://x.test/Screen_(1).png" alt="a" class="comment-image" loading="lazy" data-purr-image-key="${imageKeyOfUrls(["https://x.test/Screen_(1).png"])}" referrerpolicy="no-referrer"></p>`,
      );
    });

    /**
     * The alt attribute is the one place in this pipeline where text lands
     * inside quotes, so it gets its own group.
     *
     * The original test here only fed a USER-TYPED quote — which `escapeHtml`
     * has already turned into `&quot;` — so it proved nothing about the actual
     * hazard and gave false confidence. The real source of a raw `"` is markup
     * this module GENERATES: `linkifyMentions` used to run before the image
     * rule and inject a whole `<a href="…" class="mention-link" …>` anchor,
     * which `[^\]]*` then swallowed into `alt="…"`. Parsed, that yielded a
     * duplicate `class` attribute, and the duplicate-attribute rule kept
     * `mention-link` and DROPPED `comment-image` — whose `max-width: 100%` is
     * the only thing bounding an image's size, so any commenter could blow out
     * the diff pane. Each case below asserts on the parsed DOM, which is what
     * actually decides this, not on a substring of the HTML string.
     */
    describe("alt attribute integrity", () => {
      /** Every generated-markup vector that can reach the alt text. */
      const generators: [string, string][] = [
        ["a mention", "![@octocat](https://x.test/a.png)"],
        ["emphasis", "![_a_](https://x.test/a.png)"],
        ["strong", "![**a**](https://x.test/a.png)"],
        ["a retina filename", "![logo@2x.png](https://x.test/a.png)"],
      ];

      for (const [label, source] of generators) {
        it(`keeps the comment-image class with ${label} in the alt`, () => {
          const img = parse(source).querySelector("img");
          expect(img).not.toBeNull();
          // The class that bounds image width must survive.
          expect(img?.classList.contains("comment-image")).toBe(true);
          // No smuggled attributes from generated markup.
          expect(img?.getAttribute("class")).toBe("comment-image");
          expect(img?.hasAttribute("href")).toBe(false);
          expect(img?.hasAttribute("target")).toBe(false);
          expect(img?.hasAttribute("rel")).toBe(false);
          expect(img?.hasAttribute("onerror")).toBe(false);
          // The alt holds the literal source text, not a rendered tag.
          expect(img?.getAttribute("alt")).not.toContain("<");
          expect(img?.querySelector("a")).toBeNull();
        });
      }

      it("renders a mention alt as plain text, with no nested anchor", () => {
        expect(markdown("![@octocat](https://x.test/a.png)").html).toBe(
          `<p><img src="https://x.test/a.png" alt="@octocat" class="comment-image" loading="lazy" data-purr-image-key="${imageKeyOfUrls(["https://x.test/a.png"])}" referrerpolicy="no-referrer"></p>`,
        );
      });

      it("escapes a user-typed quote and injects no attribute", () => {
        const img = parse('![" onerror="alert(1)](https://x.test/a.png)').querySelector("img");
        expect(img?.hasAttribute("onerror")).toBe(false);
        expect(img?.getAttribute("alt")).toBe('" onerror="alert(1)');
        expect(img?.getAttribute("class")).toBe("comment-image");
      });

      // A mention still linkifies normally OUTSIDE an image.
      it("still linkifies a mention next to an image", () => {
        const host = parse("![a](https://x.test/a.png) cc @octocat");
        expect(host.querySelector("img")?.getAttribute("class")).toBe("comment-image");
        expect(host.querySelector("a.mention-link")?.textContent).toBe("@octocat");
      });
    });
  });

  /**
   * GitHub's web editor writes a resized pasted screenshot as raw HTML —
   * `<img width="1133" height="1019" alt="image" src="https://…" />` — not
   * `![alt](url)`. Every case here treats the ADVERSARIAL angle as primary:
   * the previous image-rule bug (see the `IMAGE_RE`/alt-attribute-integrity
   * comments above) came from generated markup reaching a place a later
   * rule could parse, so each "should refuse" case below asserts on the
   * PARSED DOM (no `<img>` element, no dangerous attribute), not a substring
   * of the HTML string.
   */
  describe("raw HTML <img> tags", () => {
    it("renders a pasted-screenshot tag with width/height/alt/src", () => {
      const img = parse(
        '<img width="1133" height="1019" alt="image" src="https://github.com/user-attachments/assets/ca159e7c" />',
      ).querySelector("img");
      expect(img).not.toBeNull();
      expect(img?.getAttribute("src")).toBe("https://github.com/user-attachments/assets/ca159e7c");
      expect(img?.getAttribute("alt")).toBe("image");
      expect(img?.getAttribute("width")).toBe("1133");
      expect(img?.getAttribute("height")).toBe("1019");
      expect(img?.classList.contains("comment-image")).toBe(true);
      expect(img?.getAttribute("loading")).toBe("lazy");
      // The src is an arbitrary attacker-chosen https:// host — never leak
      // the purr origin to it via a Referer header.
      expect(img?.getAttribute("referrerpolicy")).toBe("no-referrer");
    });

    it("works without the self-closing slash too", () => {
      const img = parse('<img src="https://x.test/a.png">').querySelector("img");
      expect(img?.getAttribute("src")).toBe("https://x.test/a.png");
    });

    it("strips an onerror payload from an unquoted raw <img>", () => {
      // Behavior changed with the parser swap and now matches GitHub, which
      // keeps the element and drops what is dangerous rather than escaping the
      // whole tag to literal text. The security property is unchanged and is
      // what this asserts: no event handler survives.
      const host = parse("<img src=x onerror=alert(1)>");
      expect(host.querySelector("[onerror]")).toBeNull();
      expect(host.querySelector("img")?.hasAttribute("onerror")).toBe(false);
    });

    it("refuses a javascript: src", () => {
      // GitHub blanks the src and keeps the element; either way the URL must
      // never reach the DOM live.
      const img = parse('<img src="javascript:alert(1)">').querySelector("img");
      expect(img?.getAttribute("src") ?? "").not.toMatch(/javascript:/i);
    });

    it("refuses a data: src", () => {
      const img = parse('<img src="data:text/html;base64,PHNjcmlwdD4=">').querySelector("img");
      expect(img?.getAttribute("src") ?? "").not.toMatch(/^data:/i);
    });

    it("refuses a protocol-relative src", () => {
      // `//host` has no scheme but is not a relative path: the browser resolves
      // it against the page scheme and fetches from a third-party host.
      const img = parse('<img src="//evil.example/x.png">').querySelector("img");
      expect(img?.getAttribute("src") ?? "").not.toContain("evil.example");
    });

    it("drops an onload attribute but still renders the image from a valid src", () => {
      const img = parse('<img src="https://x.test/a.png" onload="alert(1)">').querySelector("img");
      expect(img).not.toBeNull();
      expect(img?.getAttribute("src")).toBe("https://x.test/a.png");
      expect(img?.hasAttribute("onload")).toBe(false);
      expect(img?.getAttributeNames().toSorted()).toEqual(
        ["class", "data-purr-image-key", "loading", "referrerpolicy", "src"].toSorted(),
      );
    });

    it("accepts a single-quoted src", () => {
      const img = parse("<img src='https://x.test/a.png'>").querySelector("img");
      expect(img?.getAttribute("src")).toBe("https://x.test/a.png");
    });

    it("is case-insensitive on the tag and attribute names", () => {
      const img = parse('<IMG SRC="https://x.test/a.png" ALT="shot" WIDTH="10">').querySelector(
        "img",
      );
      expect(img?.getAttribute("src")).toBe("https://x.test/a.png");
      expect(img?.getAttribute("alt")).toBe("shot");
      expect(img?.getAttribute("width")).toBe("10");
    });

    it("does not care about attribute order", () => {
      const img = parse(
        '<img height="20" alt="a" width="10" src="https://x.test/a.png">',
      ).querySelector("img");
      expect(img?.getAttribute("src")).toBe("https://x.test/a.png");
      expect(img?.getAttribute("alt")).toBe("a");
      expect(img?.getAttribute("width")).toBe("10");
      expect(img?.getAttribute("height")).toBe("20");
    });

    it("keeps an alt containing a literal > intact, and still finds the real close", () => {
      const img = parse('<img alt="a>b" src="https://x.test/a.png">').querySelector("img");
      expect(img).not.toBeNull();
      expect(img?.getAttribute("alt")).toBe("a>b");
      expect(img?.getAttribute("src")).toBe("https://x.test/a.png");
    });

    it("keeps a > inside src intact, and still finds the real close", () => {
      const img = parse('<img src="https://x.test/a>b.png">').querySelector("img");
      expect(img).not.toBeNull();
      expect(img?.getAttribute("src")).toBe("https://x.test/a>b.png");
    });

    it("leaves an unterminated <img as literal text", () => {
      const rendered = markdown('before <img src="https://x.test/a.png" no closing bracket').html;
      expect(rendered).not.toContain("<img");
      expect(rendered).toContain("before");
    });

    it("leaves a raw <img inside a fenced block as literal text", () => {
      const host = parse('```\n<img src="https://x.test/a.png">\n```');
      expect(host.querySelector("img")).toBeNull();
      expect(host.querySelector("pre")?.textContent).toContain('<img src="https://x.test/a.png">');
    });

    it("renders a tag whose attributes are split across lines", () => {
      const img = parse('<img\n  src="https://x.test/a.png"\n  alt="a"\n>').querySelector("img");
      expect(img).not.toBeNull();
      expect(img?.getAttribute("src")).toBe("https://x.test/a.png");
      expect(img?.getAttribute("alt")).toBe("a");
    });

    it("renders every tag in a 10k-tag body without catastrophic backtracking", () => {
      const body = imgBody(10_000);
      const rendered = markdown(body).html;
      const host = document.createElement("div");
      host.innerHTML = rendered;
      expect(host.querySelectorAll("img.comment-image")).toHaveLength(10_000);

      // An ABSOLUTE wall-clock bound is load-sensitive by construction (this
      // suite runs alongside everything else in CI/a shared machine) — a
      // linear-time pass can still blow past any fixed millisecond ceiling
      // under contention with no real regression. Instead, compare 10k
      // tags against 1k tags run in the SAME test (so both see the same
      // machine load): linear time means ~10x, quadratic-or-worse means
      // ~100x — asserting well below that (25x) catches a real regression
      // without being sensitive to how busy the machine happens to be.
      const t1k = timeMarkdown(imgBody(1_000));
      const t10k = timeMarkdown(imgBody(10_000));
      // A floor under `t1k` guards against timer-resolution noise near 0ms
      // turning a healthy result into a flaky multiplier.
      expect(t10k).toBeLessThan(Math.max(t1k, 1) * 25);
      // Generous absolute ceiling as a safety net, not the primary check —
      // catches a pathological hang the scaling comparison alone wouldn't
      // (e.g. both times inflated together by an external quadratic cost).
      //
      // Raised from 5s, and the harness timeout with it: at 5s this produced
      // repeated FALSE failures when the whole suite runs in parallel. The
      // body renders in well under a second on an idle machine, but sixteen
      // worker threads contending inflate it by an order of magnitude — which
      // is exactly the load-sensitivity the comment above predicted, and the
      // reason the scaling comparison rather than this line is the real check.
      expect(t10k).toBeLessThan(30_000);
    }, 60_000);

    it("renders a mix of markdown images and raw HTML images in one body", () => {
      const host = parse('![md](https://x.test/a.png) and <img src="https://x.test/b.png">');
      expect(host.querySelectorAll("img.comment-image")).toHaveLength(2);
    });

    // A duplicate `src` attribute: the FIRST one wins (matches real HTML
    // parsing — a repeated attribute is a parse error and the first
    // occurrence is kept), never a later one. Pinned explicitly because
    // `sanitizeImgAttrs`/`getQuotedAttr` finding the first match is easy to
    // regress into "last wins" (or into silently falling through to a
    // later, different `src`) without a test forcing the two apart.
    describe("duplicate src precedence", () => {
      it("uses the first src and never falls through to a later valid one", () => {
        // A duplicate attribute must not become a bypass: the parser keeps the
        // FIRST src, which is the dangerous one here, and it is then refused —
        // rather than silently promoting the second, legitimate URL.
        const img = parse(
          '<img src="javascript:alert(1)" src="https://x.test/legit.png">',
        ).querySelector("img");
        expect(img?.getAttribute("src") ?? "").not.toMatch(/javascript:/i);
        expect(img?.getAttribute("src") ?? "").not.toContain("legit.png");
      });

      it("uses the first src when both are valid", () => {
        const img = parse(
          '<img src="https://x.test/first.png" src="https://x.test/second.png">',
        ).querySelector("img");
        expect(img?.getAttribute("src")).toBe("https://x.test/first.png");
      });
    });

    /**
     * Adversarial-review findings on the restore order (`markdown.ts`'s
     * `sanitizeImgAttrs`/final restore chain) and the quote-tracking scan
     * (`scanImgTag`/`stashHtmlImgTags`). Each case asserts on the parsed
     * DOM: no `<img>` built from corrupted attrs, and no content silently
     * dropped.
     */
    describe("adversarial: restore order and quote-scan boundaries", () => {
      it('does not swallow a paragraph between an unterminated <img src="…" quote and a later, unrelated >', () => {
        // A real `<img` tag never spans a paragraph break (GitHub's own
        // HTML-block rule) — an unrelated `>` two paragraphs later must
        // never be mistaken for this tag's close and devour everything
        // between as "attrs".
        const host = parse(
          '<img src="https://x.test/a.png"\n\n' +
            'This paragraph mentions "quoted words" and ends here.\n\n' +
            "Rest > of body.",
        );
        // No corrupted image is built from the distant, unrelated `>`.
        expect(host.querySelector("img")).toBeNull();
        // Nothing in between was silently dropped.
        expect(host.textContent).toContain("This paragraph mentions");
        expect(host.textContent).toContain("quoted words");
        expect(host.textContent).toContain("ends here");
        expect(host.textContent).toContain("Rest");
        expect(host.textContent).toContain("of body");
      });

      it("the CRLF version of the same swallow bug: a blank line made of \\r\\n\\r\\n aborts the scan too", () => {
        // GitHub API bodies commonly carry `\r\n` (see `lib/suggestions.ts`'s
        // own doc on suggestion blocks) — `scanImgTag`'s blank-line abort
        // checked literal `\n\n` only, so this exact bug re-opened for any
        // CRLF body until `markdown()` normalizes line endings up front.
        const host = parse(
          '<img src="https://x.test/a.png"\r\n\r\n' +
            'This paragraph mentions "quoted words" and ends here.\r\n\r\n' +
            "Rest > of body.",
        );
        expect(host.querySelector("img")).toBeNull();
        expect(host.textContent).toContain("This paragraph mentions");
        expect(host.textContent).toContain("quoted words");
        expect(host.textContent).toContain("ends here");
        expect(host.textContent).toContain("Rest");
        expect(host.textContent).toContain("of body");
      });

      it("one tag with a stray, never-closing quote does not cost every image that follows it", () => {
        // Previously, `scanImgTag` returning null (its quote-tracking ran
        // off the end of the string) made `stashHtmlImgTags` abandon the
        // ENTIRE remaining scan, so two perfectly well-formed images after
        // one bad tag rendered as zero images.
        const host = parse(
          '<img alt="oops>\n<img src="https://x.test/1.png">\n<img src="https://x.test/2.png">',
        );
        const imgs = host.querySelectorAll("img.comment-image");
        expect(imgs).toHaveLength(2);
        expect(imgs[0]?.getAttribute("src")).toBe("https://x.test/1.png");
        expect(imgs[1]?.getAttribute("src")).toBe("https://x.test/2.png");
      });
    });
  });

  describe("link and image security attributes", () => {
    it("enforces target and rel on markdown links", () => {
      const host = parse("[a](https://x.example/)");
      const a = host.querySelector("a");
      expect(a?.getAttribute("target")).toBe("_blank");
      expect(a?.getAttribute("rel")).toBe("nofollow noreferrer");
      expect(a?.hasAttribute("referrerpolicy")).toBe(false);
    });

    it("enforces referrerpolicy on markdown images", () => {
      const mdHost = parse("![a](https://x.example/a.png)");
      expect(mdHost.querySelector("img")?.getAttribute("referrerpolicy")).toBe("no-referrer");
    });

    it("preserves target=_blank on #fragment links in comment mode so clicking a comment fragment never changes the active PR route", async () => {
      expect(markdown("[link](#section)").html).toBe(
        '<p><a href="#section" target="_blank" rel="nofollow noreferrer">link</a></p>',
      );
      expect(markdownFile("[link](#section)").html).toBe('<p><a href="#section">link</a></p>');

      const prevHash = window.location.hash;
      const prevPr = useUi.getState().pr;
      window.history.replaceState(null, "", "#pr=L42");
      useUi.setState({
        pr: {
          locator: "L42",
          repoPath: "faux-org/demo",
          repoName: "demo",
          repoOwner: "faux-org",
          number: 42,
        },
      });

      let hashChangeCount = 0;
      const onHashChange = (): void => {
        hashChangeCount++;
        const next = parseHash(window.location.hash);
        if (!next.pr) {
          useUi.setState({ pr: null });
        }
      };
      window.addEventListener("hashchange", onHashChange);
      const host = parse("[link](#section)");
      document.body.appendChild(host);
      try {
        const anchor = host.querySelector("a")!;
        expect(anchor.getAttribute("target")).toBe("_blank");
        expect(anchor.getAttribute("rel")).toBe("nofollow noreferrer");
        // Native jsdom click follows hyperlinks asynchronously when target is empty/_self
        // and skips same-window navigation when target="_blank".
        anchor.click();
        await new Promise((resolve) => setTimeout(resolve, 10));
        expect(hashChangeCount).toBe(0);
        expect(window.location.hash).toBe("#pr=L42");
        expect(useUi.getState().pr).toEqual({
          locator: "L42",
          repoPath: "faux-org/demo",
          repoName: "demo",
          repoOwner: "faux-org",
          number: 42,
        });
      } finally {
        window.removeEventListener("hashchange", onHashChange);
        host.remove();
        window.history.replaceState(null, "", prevHash || "#");
        useUi.setState({ pr: prevPr });
      }
    });
  });

  describe("code fences", () => {
    it("emits escaped pre > code.hl-fence and returns fences in document order with trailing newlines", () => {
      const result = markdown(
        'Intro\n\n```ts title="example.ts"\nconst a = 1 < 2;\n```\n\nMiddle\n\n```\nplain&\n```\n\n```py\nx = 1 > 0\n```',
      );
      expect(result.fences).toEqual([
        { language: "typescript", text: "const a = 1 < 2;\n" },
        { language: null, text: "plain&\n" },
        { language: "python", text: "x = 1 > 0\n" },
      ]);
      const host = document.createElement("div");
      host.innerHTML = result.html;
      const codes = [...host.querySelectorAll("pre > code.hl-fence")];
      expect(codes).toHaveLength(3);
      expect(codes[0]?.innerHTML).toBe("const a = 1 &lt; 2;\n");
      expect(codes[0]?.textContent).toBe("const a = 1 < 2;\n");
      expect(codes[1]?.innerHTML).toBe("plain&amp;\n");
      expect(codes[1]?.textContent).toBe("plain&\n");
      expect(codes[2]?.innerHTML).toBe("x = 1 &gt; 0\n");
      expect(codes[2]?.textContent).toBe("x = 1 > 0\n");
    });

    it("never lets a hostile fence info string reach the HTML", () => {
      const hostile =
        'ts" onload="alert(1)" data-lang="ts"><script>alert(1)</script><span class="hl-keyword';
      const result = markdown(`\`\`\`${hostile}\nconst safe = 1;\n\`\`\``);
      expect(result.fences).toEqual([{ language: null, text: "const safe = 1;\n" }]);
      expect(result.html).toBe('<pre><code class="hl-fence">const safe = 1;\n</code></pre>');
      expect(result.html).not.toContain("onload");
      expect(result.html).not.toContain("<script");
      expect(result.html).not.toContain("data-lang");
    });

    it("resolves fence info string aliases to canonical language names and maps unsupported languages to null", () => {
      const result = markdown(
        "```ts\na\n```\n\n```TS\nb\n```\n\n```typescript\nc\n```\n\n```unknownlang\nd\n```",
      );
      expect(result.fences).toEqual([
        { language: "typescript", text: "a\n" },
        { language: "typescript", text: "b\n" },
        { language: "typescript", text: "c\n" },
        { language: null, text: "d\n" },
      ]);
    });

    it("returns empty html and empty fences for empty input", () => {
      expect(markdown("")).toEqual({ html: "", fences: [] });
    });
  });

  describe("the host's web origin", () => {
    const body = "@octocat fixed #187 (cli/cli#9) via [docs](https://x.test/a), see [top](#top)";
    const repo = "o/r";

    it("builds generated links on an Enterprise origin", () => {
      expect(hrefs(renderMarkdown(body, undefined, undefined, repo, ENTERPRISE).html)).toEqual([
        "https://ghe.example:8443/octocat",
        "https://ghe.example:8443/o/r/issues/187",
        "https://ghe.example:8443/cli/cli/issues/9",
        "https://x.test/a",
        "#top",
      ]);
      // A built-in catalog app nothing on this PR confirmed: text, not a mention to hover.
      expect(renderMarkdown("cc @copilot", undefined, undefined, repo, ENTERPRISE).html).toBe(
        "<p>cc @copilot</p>",
      );
    });

    it("decorates a raw anchor as a mention only when it has a real destination", () => {
      // Authored anchors pointing where a mention would, for a mention with no destination.
      const html = renderMarkdown(
        '<a href="https://ghe.example:8443/apps/copilot">@copilot</a> <a>@octocat</a>',
        undefined,
        undefined,
        repo,
        ENTERPRISE,
      ).html;
      expect(html).not.toContain("mention-link");
      expect(
        renderMarkdown(
          '<a href="https://ghe.example:8443/octocat">@octocat</a>',
          undefined,
          undefined,
          repo,
          ENTERPRISE,
        ).html,
      ).toContain("mention-link");
    });

    it("renders generated links as text with no origin, and keeps authored ones", () => {
      const { html } = renderMarkdown(body, undefined, undefined, repo);
      expect(hrefs(html)).toEqual(["https://x.test/a", "#top"]);
      expect(html).toContain("@octocat fixed #187 (cli/cli#9)");
      expect(html).not.toContain("mention-link");
    });
  });
});

describe("comment markdown parity with file mode", () => {
  it("comment mode renders GitHub alerts", () => {
    const { html } = renderMarkdown("> [!NOTE]\n> hi");
    expect(html).toContain('class="markdown-alert markdown-alert-note"');
    expect(html).not.toContain("[!NOTE]");
  });

  it("file mode still renders GitHub alerts", () => {
    expect(markdownFile("> [!WARNING]\n> hi").html).toContain("markdown-alert-warning");
  });

  it("footnotes follow GitHub's fn-<n>-<doc> shape, with in-page links and no target", () => {
    const { html } = renderMarkdown("a[^1]\n\n[^1]: b");
    const doc = /id="user-content-fn-1-([a-z0-9]+)"/.exec(html)?.[1];
    expect(doc).toBeDefined();
    expect(html).toContain(`id="user-content-fnref-1-${doc}"`);
    expect(html).toMatch(new RegExp(`href="#user-content-fn-1-${doc}"(?![^>]*target)`));
    expect(html).toMatch(new RegExp(`href="#user-content-fnref-1-${doc}"(?![^>]*target)`));
  });

  it("footnote ids are named by the caller's document id, else by the source", () => {
    const text = "a[^1]\n\n[^1]: b";
    const idsOf = (html: string) =>
      [...html.matchAll(/id="(user-content-fn[^"]*)"/g)].map((m) => m[1]);
    const withDoc = (doc: string) => idsOf(markdownBlock(text, doc).html);
    expect(withDoc("r1")).toEqual(["user-content-fnref-1-r1", "user-content-fn-1-r1"]);
    expect(withDoc("_R_2_")).toEqual(["user-content-fnref-1-r2", "user-content-fn-1-r2"]);
    // Deterministic: the same render is the same string, so callers' memoisation holds.
    expect(renderMarkdown(text).html).toBe(renderMarkdown(text).html);
    expect(idsOf(renderMarkdown(text).html)).not.toEqual(
      idsOf(renderMarkdown("x[^1]\n\n[^1]: y").html),
    );
  });

  it("footnotes render in file mode too, with no target", () => {
    const { html } = markdownFile("a[^1]\n\n[^1]: b");
    expect(html).toMatch(/id="user-content-fn-1-[a-z0-9]+"/);
    expect(html).toMatch(/href="#user-content-fn-1-[a-z0-9]+"(?![^>]*target)/);
  });

  it("a second reference to a footnote keeps its sub-id", () => {
    const { html } = renderMarkdown("a[^1] b[^1]\n\n[^1]: c");
    expect(html).toMatch(/id="user-content-fnref-1-[a-z0-9]+:1"/);
    expect(html).toMatch(/href="#user-content-fnref-1-[a-z0-9]+:1"/);
  });

  it("a footnote body is sanitised", () => {
    const { html } = renderMarkdown("a[^1]\n\n[^1]: <script>x</script>");
    expect(html).not.toContain("<script");
  });

  it("an ordinary in-page link in a comment still opens a new tab", () => {
    expect(renderMarkdown("[x](#top)").html).toContain('target="_blank"');
  });

  it("an in-page link to a non-footnote id keeps its target", () => {
    for (const id of [
      "user-content-fnx",
      "user-content-fn1",
      "user-content-fn-abcdefgh-1",
      "user-content-fn-1",
      "user-content-fn-1-",
      "user-content-fn-1-ABCD",
      "user-content-fn-1-abcd:x",
      "user-content-fn-1-abcd-2",
    ]) {
      expect(renderMarkdown(`[x](#${id})`).html, id).toContain('target="_blank"');
    }
  });

  it("only footnote-shaped ids survive in raw HTML, beyond the existing user-content slugs", () => {
    const html = renderMarkdown(
      [
        '<p id="user-content-fn-3-abcd1234">a</p>',
        '<p id="user-content-fnref-3-abcd1234:2">b</p>',
        '<p id="user-content-fn-3-abcd1234:x">c</p>',
        '<p id="user-content-fn-3-abcd1234:">d</p>',
        '<p id="user-content-fn-3:1">e</p>',
        '<p id="fn-3-abcd1234">f</p>',
        '<p id="fnref-3-abcd1234">g</p>',
        '<p id="user-content-fn-3-abcd1234 x">h</p>',
        '<p id="user-content-fn-3-ABCD1234:1">i</p>',
        '<p id="user-content-fn-abcd1234-3:1">j</p>',
        '<p id="body">k</p>',
      ].join("\n"),
    ).html;
    expect(html).toContain('id="user-content-fn-3-abcd1234"');
    expect(html).toContain('id="user-content-fnref-3-abcd1234:2"');
    for (const bad of [
      "1234:x",
      '1234:"',
      "fn-3:1",
      'id="fn-',
      'id="fnref-',
      "1234 x",
      "ABCD1234",
      "abcd1234-3:1",
      'id="body"',
    ])
      expect(html, bad).not.toContain(bad);
  });
});

describe("user-attachment links (artifacts)", () => {
  const asset = "https://github.com/user-attachments/assets/0f1e2d3c-aaaa-bbbb-cccc-123456789abc";
  const label = (text: string): string =>
    markdownBlock(text, "doc", undefined, undefined, undefined, undefined, {
      labelVideoLinks: true,
    }).html;

  it("an image of an asset renders as an <img>, not relabelled", () => {
    const html = label(`![](${asset})`);
    expect(html).toContain("<img");
    expect(html).not.toContain("Open on GitHub");
  });

  it("a bare-paragraph asset with no extension reads 'Attachment · Open on GitHub'", () => {
    for (const text of [asset, `<${asset}>`, `Intro\n\n  ${asset}  \n\nOutro`]) {
      const html = label(text);
      expect(html).toContain(`<a href="${asset}"`);
      expect(html).toContain(">Attachment · Open on GitHub</a>");
      expect(html).not.toContain("Video · Open on GitHub");
    }
  });

  it("a bare-paragraph video asset reads 'Video · Open on GitHub'", () => {
    for (const url of [`${asset}.mp4`, `${asset}.MOV`, `${asset}.webm`]) {
      for (const text of [url, `<${url}>`]) {
        const html = label(text);
        expect(html).toContain(`href="${url}"`);
        expect(html).toContain(">Video · Open on GitHub</a>");
        expect(html).not.toContain("<video");
      }
    }
  });

  it("an asset URL in running text stays a plain link with its URL as text", () => {
    for (const url of [asset, `${asset}.mp4`]) {
      const html = label(`see ${url} here`);
      expect(html).toContain(`>${url}</a>`);
      expect(html).not.toContain("Open on GitHub");
    }
  });

  it("keeps an author's own link words and other hosts", () => {
    expect(label(`[the demo](${asset})`)).toContain(">the demo</a>");
    expect(label("https://example.com/user-attachments/assets/abc.mp4")).not.toContain(
      "Open on GitHub",
    );
  });

  it("comments are unchanged: the bare link reads as its URL", () => {
    const html = markdownBlock(asset, "doc").html;
    expect(html).toContain(`>${asset}</a>`);
    expect(html).not.toContain("Open on GitHub");
  });
});

describe("held images", () => {
  /** Holds every `tracker.example` image; loads any other as written. */
  const holding = (url: string): ResolvedImage =>
    new URL(url).hostname === "tracker.example" ? { held: { url } } : url;
  const imgs = (html: string): HTMLImageElement[] => {
    const host = document.createElement("div");
    host.innerHTML = html;
    return [...host.querySelectorAll("img")];
  };
  const block = (text: string) =>
    markdownBlock(text, "doc", undefined, holding, undefined, GITHUB).html;

  it("renders a held Markdown image with no source and its key", () => {
    const html = block("![a](https://tracker.example/p.gif)");
    const [img] = imgs(html);
    expect(img?.hasAttribute("src")).toBe(false);
    expect(img?.getAttribute("alt")).toBe("a");
    expect(offered(img)).toBe(imageKeyOf("https://tracker.example/p.gif"));
    expect(html).not.toContain("tracker.example");
  });

  it("marks a held raw <img> the same way", () => {
    const html = block('<img src="https://tracker.example/p.gif">');
    const [img] = imgs(html);
    expect(img?.hasAttribute("src")).toBe(false);
    expect(offered(img)).toBe(imageKeyOf("https://tracker.example/p.gif"));
    expect(html).not.toContain("tracker.example");
  });

  it("strips an authored key from an image that loads", () => {
    const [img] = imgs(
      block('<img data-purr-image-key="0123456789abcdef" src="https://ok.example/x.png">'),
    );
    expect(img?.getAttribute("src")).toBe("https://ok.example/x.png");
    expect(offered(img)).toBeNull();
  });

  it("strips an authored key from an image with no source", () => {
    const [img] = imgs(block('<img data-purr-image-key="0123456789abcdef" alt="x">'));
    expect(offered(img)).toBeNull();
  });

  it("marks a picture's held fallback when the theme's source is dropped", () => {
    const html = markdownFile(
      '<picture><source srcset="https://tracker.example/d.png" media="(prefers-color-scheme: dark)"><img src="https://tracker.example/l.png"></picture>',
      { theme: "light", resolveImageUrl: holding },
    ).html;
    const [img] = imgs(html);
    expect(img?.hasAttribute("src")).toBe(false);
    expect(offered(img)).toBe(imageKeyOf("https://tracker.example/l.png"));
    expect(html).not.toContain("tracker.example");
  });

  it("leaves a picture's held fallback unmarked when a plain source resolves", () => {
    const [img] = imgs(
      block(
        '<picture><source srcset="https://raw.githubusercontent.com/o/r/main/a.png"><img src="https://tracker.example/fallback.png"></picture>',
      ),
    );
    expect(offered(img)).toBeNull();
  });

  it("marks a picture's fallback with its held source when nothing else resolves", () => {
    const [img] = imgs(
      block(
        '<picture><source srcset="https://tracker.example/a.png"><img alt="Diagram"></picture>',
      ),
    );
    expect(offered(img)).toBe(imageKeyOf("https://tracker.example/a.png"));
  });

  it("offers the fallback image's own held source, keyed by all its candidates", () => {
    const [img] = imgs(
      block(
        '<picture><source srcset="https://tracker.example/a.png"><img src="https://tracker.example/b.png"></picture>',
      ),
    );
    const own = "https://tracker.example/b.png";
    expect(offered(img)).toBe(imageKeyOf(own));
    expect(img?.getAttribute(IMAGE_KEY_ATTR)?.split(" ")[0]).toBe(
      // A srcset entry is named with its place and descriptor (none here).
      imageKeyOfUrls([own, "srcset 0 https://tracker.example/a.png "]),
    );
  });

  it("drops a source's inert src attribute", () => {
    const html = block(
      '<picture><source src="https://tracker.example/a.png" srcset="https://cdn.ok/a.png"><img alt="x"></picture>',
    );
    expect(html).not.toContain("tracker.example");
  });

  it("unmarks a parser image a theme-matched source gives a source", () => {
    const html = markdownFile(
      '<picture><source media="(prefers-color-scheme: dark)" srcset="https://raw.githubusercontent.com/o/r/d.png">![x](https://tracker.example/l.png)</picture>',
      { theme: "dark", resolveImageUrl: holding },
    ).html;
    const [img] = imgs(html);
    expect(img?.getAttribute("src")).toBe("https://raw.githubusercontent.com/o/r/d.png");
    expect(offered(img)).toBeNull();
  });

  describe("a comment's picture, whose media the browser decides", () => {
    /** The browser's color scheme: only a `dark` query matches under `dark`. */
    const scheme = (dark: boolean): void => {
      vi.stubGlobal("matchMedia", (query: string) => ({
        matches: /prefers-color-scheme:\s*dark/.test(query) ? dark : /light/.test(query) && !dark,
      }));
    };
    afterEach(() => {
      vi.unstubAllGlobals();
    });
    const DARK_LOADS =
      '<picture><source media="(prefers-color-scheme: dark)" srcset="https://raw.githubusercontent.com/o/r/main/dark.png"><img src="https://tracker.example/light.png"></picture>';

    it("marks the held fallback when the resolved source's media does not apply", () => {
      scheme(false);
      const [img] = imgs(block(DARK_LOADS));
      expect(img?.hasAttribute("src")).toBe(false);
      expect(offered(img)).toBe(imageKeyOf("https://tracker.example/light.png"));
      expect(img?.classList.contains("comment-image-sourced")).toBe(false);
    });

    it("leaves the fallback to the resolved source whose media applies", () => {
      scheme(true);
      const [img] = imgs(block(DARK_LOADS));
      expect(offered(img)).toBeNull();
      expect(img?.classList.contains("comment-image-sourced")).toBe(true);
    });

    it("offers no Load for a held source whose media does not apply", () => {
      scheme(false);
      const [img] = imgs(
        block(
          '<picture><source media="(prefers-color-scheme: dark)" srcset="https://tracker.example/dark.png"><img alt="x"></picture>',
        ),
      );
      expect(offered(img)).toBeNull();
    });
  });

  it("marks an image a picture's resolved source loads, so it is sized as loaded", () => {
    const [img] = imgs(
      block('<picture><source srcset="https://cdn.ok/a.png"><img alt="Diagram"></picture>'),
    );
    expect(img?.classList.contains("comment-image-sourced")).toBe(true);
  });

  it("never keeps an authored sourced class on an image nothing loads", () => {
    const [img] = imgs(
      block(
        '<picture><source srcset="https://tracker.example/a.png"><img class="comment-image-sourced" alt="x"></picture>',
      ),
    );
    expect(img?.classList.contains("comment-image-sourced")).toBe(false);
    expect(offered(img)).toBe(imageKeyOf("https://tracker.example/a.png"));
  });

  it("offers the held candidate, not a blocked one before it", () => {
    /** Holds `tracker.example`; a URL with userinfo is blocked. */
    const withBlocked = (url: string): ResolvedImage =>
      new URL(url).username !== "" ? null : { held: { url } };
    const [img] = imgs(
      markdownBlock(
        '<img src="https://user@tracker.example/blocked.png" srcset="https://tracker.example/valid.png 2x">',
        "doc",
        undefined,
        withBlocked,
        undefined,
        GITHUB,
      ).html,
    );
    expect(offered(img)).toBe(imageKeyOf("https://tracker.example/valid.png"));
    const [second] = imgs(
      markdownBlock(
        '<img srcset="https://user@tracker.example/blocked.png 1x, https://tracker.example/valid.png 2x">',
        "doc",
        undefined,
        withBlocked,
        undefined,
        GITHUB,
      ).html,
    );
    expect(offered(second)).toBe(imageKeyOf("https://tracker.example/valid.png"));
  });

  it("offers a picture's held source over a blocked Markdown fallback", () => {
    const withBlocked = (url: string): ResolvedImage =>
      new URL(url).username !== "" ? null : { held: { url } };
    const [img] = imgs(
      markdownBlock(
        '<picture><source srcset="https://tracker.example/valid.png">![x](https://user@tracker.example/blocked.png)</picture>',
        "doc",
        undefined,
        withBlocked,
        undefined,
        GITHUB,
      ).html,
    );
    expect(offered(img)).toBe(imageKeyOf("https://tracker.example/valid.png"));
  });

  it("keeps a srcset URL with a comma whole", () => {
    const [img] = imgs(block('<img srcset="https://cdn.ok/resize/w_100,h_200/photo.png 1x">'));
    expect(img?.getAttribute("srcset")).toBe("https://cdn.ok/resize/w_100,h_200/photo.png 1x");
  });

  it("offers a held srcset URL with a comma whole", () => {
    const [img] = imgs(block('<img srcset="https://tracker.example/w_100,h_200/p.png 1x">'));
    expect(img?.hasAttribute("srcset")).toBe(false);
    expect(offered(img)).toBe(imageKeyOf("https://tracker.example/w_100,h_200/p.png"));
  });

  it("offers the srcset candidate a browser would use, past one with an invalid descriptor", () => {
    const [img] = imgs(
      block('<img srcset="https://tracker.example/a.png 0w, https://tracker.example/b.png 1x">'),
    );
    expect(offered(img)).toBe(imageKeyOf("https://tracker.example/b.png"));
  });

  it("drops held srcset candidates and keeps the rest unmarked", () => {
    const [img] = imgs(
      block('<img srcset="https://tracker.example/1.png 1x, https://cdn.ok/2.png 2x">'),
    );
    expect(img?.getAttribute("srcset")).toBe("https://cdn.ok/2.png 2x");
    expect(offered(img)).toBeNull();
  });
});

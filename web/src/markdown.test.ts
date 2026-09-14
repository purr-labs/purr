import { describe, expect, it } from "vitest";

import { escapeHtml, markdown } from "./markdown.ts";

/** Renders a comment body and hands back the parsed DOM to assert against. */
const parse = (source: string): HTMLElement => {
  const host = document.createElement("div");
  host.innerHTML = markdown(source);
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

const proxyResolver = (url: string): string => {
  if (url.startsWith("https://github.com/user-attachments/assets/")) {
    return `/api/asset-proxy?url=${encodeURIComponent(url)}`;
  }
  return url;
};

describe("markdown", () => {
  it("renders inline code and headings", () => {
    expect(markdown("# Title\nuse `foo()`")).toBe("<h1>Title</h1>use <code>foo()</code>");
  });

  it("keeps fenced code free of inline markdown processing", () => {
    // Newlines inside restored blocks still become <br>, as in the original renderer.
    expect(markdown("```ts\n**not bold**\n```")).toBe("<pre><code>**not bold**<br></code></pre>");
  });

  // GitHub API bodies commonly carry `\r\n` (see `lib/suggestions.ts`'s own
  // doc on suggestion blocks), and every rule below assumes bare `\n` —
  // `^...$`-anchored rules in particular, since JS regex's `.`/`$` both
  // treat a bare `\r` as its own line terminator distinct from the line's
  // content, so a `\r`-terminated line fails to match `^# (.*)$` at all.
  describe("CRLF/CR line-ending normalization", () => {
    it("still recognizes a fenced code block written with \\r\\n line endings", () => {
      expect(markdown("```ts\r\n**not bold**\r\n```")).toBe(
        "<pre><code>**not bold**<br></code></pre>",
      );
    });

    it("still recognizes a heading written with a \\r\\n line ending", () => {
      expect(markdown("# Title\r\nbody")).toBe("<h1>Title</h1>body");
    });

    it("still recognizes a list item written with a \\r\\n line ending", () => {
      expect(markdown("- one\r\n- two")).toBe("<ul><li>one</li><li>two</li></ul>");
    });

    it("normalizes a lone \\r (old Mac style) the same way", () => {
      expect(markdown("# Title\rbody")).toBe("<h1>Title</h1>body");
    });
  });

  it("escapes HTML before formatting so markup cannot go live", () => {
    expect(markdown("**<b>bold</b>**")).toBe("<strong>&lt;b&gt;bold&lt;/b&gt;</strong>");
  });

  it("links bare URLs and markdown links", () => {
    expect(markdown("[docs](https://example.com/a)")).toBe(
      '<a href="https://example.com/a" target="_blank" rel="noreferrer">docs</a>',
    );
    expect(markdown("see https://example.com")).toBe(
      'see <a href="https://example.com" target="_blank" rel="noreferrer">https://example.com</a>',
    );
  });

  it("cannot smuggle live attributes through a quoted link target (XSS)", () => {
    // A raw `"` in the URL would close the href attribute and make onclick
    // live; escaped to &quot; it stays inert inside the href value.
    const rendered = markdown('[click me](https://a"onclick=alert(1)//)');
    expect(rendered).not.toContain('"onclick');
    const host = document.createElement("div");
    host.innerHTML = rendered;
    expect(host.querySelector("[onclick]")).toBeNull();
    expect(host.querySelector("a")?.getAttributeNames()).toEqual(["href", "target", "rel"]);
  });

  it("links a bare @mention to the user's GitHub profile", () => {
    expect(markdown("cc @octocat please")).toBe(
      'cc <a href="https://github.com/octocat" class="mention-link" target="_blank" rel="noreferrer">@octocat</a> please',
    );
  });

  it("links a @mention at the very start of the text", () => {
    expect(markdown("@octocat thanks")).toBe(
      '<a href="https://github.com/octocat" class="mention-link" target="_blank" rel="noreferrer">@octocat</a> thanks',
    );
  });

  it("links a hyphenated login", () => {
    expect(markdown("cc @some-user")).toBe(
      'cc <a href="https://github.com/some-user" class="mention-link" target="_blank" rel="noreferrer">@some-user</a>',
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
      expect(markdown(`cc @${login}`)).toBe(
        `cc <a href="https://github.com/apps/${login}" class="mention-link" target="_blank" rel="noreferrer">@${login}</a>`,
      );
    }
  });

  it("links a hyphenated bot login (Copilot's PR-review bot) to its apps/<slug> profile", () => {
    expect(markdown("cc @copilot-pull-request-reviewer")).toBe(
      'cc <a href="https://github.com/apps/copilot-pull-request-reviewer" class="mention-link" target="_blank" rel="noreferrer">@copilot-pull-request-reviewer</a>',
    );
  });

  it("would NOT linkify a literal [bot] suffix, were one ever to reach this renderer", () => {
    // Defensive documentation, not a live code path today (see the test
    // above): the login charset is `[A-Za-z0-9-]+`, which stops at `[` — a
    // REST-sourced `dependabot[bot]` string would linkify only the
    // `dependabot` part (still to its real apps/dependabot profile) and
    // leave `[bot]` as trailing plain text, rather than 404ing on a mangled
    // href or throwing.
    expect(markdown("cc @dependabot[bot]")).toBe(
      'cc <a href="https://github.com/apps/dependabot" class="mention-link" target="_blank" rel="noreferrer">@dependabot</a>[bot]',
    );
  });

  it("a login NOT in the well-known list still gets the plain github.com/<login> default", () => {
    expect(markdown("cc @some-random-bot")).toBe(
      'cc <a href="https://github.com/some-random-bot" class="mention-link" target="_blank" rel="noreferrer">@some-random-bot</a>',
    );
  });

  it("an explicit resolveUrl overrides the well-known-bots default — this PR's own confirmed data wins", () => {
    // The collision case (see lib/mentionLinks.ts): `claude` is a real,
    // distinct human account TODAY in addition to being a well-known bot
    // login — a caller with confirmed participant data must be able to
    // link HER mentions to her own profile, not the bot's apps/claude page.
    expect(markdown("cc @claude", resolveUrlWithClaudeAsHuman)).toBe(
      'cc <a href="https://github.com/claude" class="mention-link" target="_blank" rel="noreferrer">@claude</a>',
    );
  });

  it("does not linkify an email-like mid-word @", () => {
    expect(markdown("contact foo@bar.com")).toBe("contact foo@bar.com");
  });

  it("does not linkify inside a fenced code block", () => {
    expect(markdown("```\n@octocat\n```")).toBe("<pre><code>@octocat<br></code></pre>");
  });

  it("does not linkify inside an inline code span", () => {
    expect(markdown("see `@octocat` there")).toBe("see <code>@octocat</code> there");
  });

  it("stays inert for an XSS attempt shaped like a username", () => {
    // Everything but [A-Za-z0-9-] is outside the allowed login charset, so a
    // hostile "username" simply never matches — it survives only as the
    // plain, already-escaped text `@"><script>` would become.
    const rendered = markdown('@"><script>alert(1)</script>');
    expect(rendered).not.toContain("<script>");
    const host = document.createElement("div");
    host.innerHTML = rendered;
    expect(host.querySelector("script")).toBeNull();
  });

  it("strips literal control-character bytes that could collide with internal placeholder markers", () => {
    // escapeHtml only escapes markup-significant characters — a NUL/SOH byte
    // in real input would otherwise survive it and could be mistaken for one
    // of the fence/inline-code stash markers (see FENCE_MARK/CODE_MARK),
    // corrupting the restore (e.g. rendering a stray `undefined` from an
    // out-of-range `blocks[]` lookup).
    const nul = String.fromCharCode(0);
    const soh = String.fromCharCode(1);
    expect(markdown(`hello ${nul}0${nul} world`)).toBe("hello 0 world");
    expect(markdown(`hi ${soh}0${soh} there`)).toBe("hi 0 there");
  });

  it("links multiple mentions in the same comment", () => {
    expect(markdown("@alice and @bob")).toBe(
      '<a href="https://github.com/alice" class="mention-link" target="_blank" rel="noreferrer">@alice</a> and ' +
        '<a href="https://github.com/bob" class="mention-link" target="_blank" rel="noreferrer">@bob</a>',
    );
  });

  // Comment attachments (src/attachments.ts) post exactly this syntax, as do
  // images GitHub users have always been able to attach — before image support
  // these all rendered as a stray `!` followed by a link.
  describe("images", () => {
    it("renders an image, not a link with a leading bang", () => {
      expect(markdown("![shot.png](https://x.test/a.png)")).toBe(
        '<img src="https://x.test/a.png" alt="shot.png" class="comment-image" loading="lazy" referrerpolicy="no-referrer">',
      );
    });

    it("accepts an empty alt", () => {
      expect(markdown("![](https://x.test/a.png)")).toBe(
        '<img src="https://x.test/a.png" alt="" class="comment-image" loading="lazy" referrerpolicy="no-referrer">',
      );
    });

    it("never leaks the purr origin via a Referer header — src is an arbitrary attacker-chosen host", () => {
      const img = parse("![a](https://x.test/a.png)").querySelector("img");
      expect(img?.getAttribute("referrerpolicy")).toBe("no-referrer");
    });

    it("still renders a plain link as a link", () => {
      expect(markdown("[docs](https://x.test/d)")).toBe(
        '<a href="https://x.test/d" target="_blank" rel="noreferrer">docs</a>',
      );
    });

    it("handles an image and a link in one comment", () => {
      expect(markdown("![a](https://x.test/a.png) see [docs](https://x.test/d)")).toBe(
        '<img src="https://x.test/a.png" alt="a" class="comment-image" loading="lazy" referrerpolicy="no-referrer"> see ' +
          '<a href="https://x.test/d" target="_blank" rel="noreferrer">docs</a>',
      );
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
      );
      expect(rendered).toContain('src="https://custom.test/docs/icon.png"');
    });

    it("rewrites user-attachments URLs to /api/asset-proxy when resolveImageUrl proxies them", () => {
      const rendered = markdown(
        '<img src="https://github.com/user-attachments/assets/df3559e8-27fe-4c6d-b65a-34050d30b873" alt="image" />',
        undefined,
        proxyResolver,
      );
      expect(rendered).toContain(
        'src="/api/asset-proxy?url=https%3A%2F%2Fgithub.com%2Fuser-attachments%2Fassets%2Fdf3559e8-27fe-4c6d-b65a-34050d30b873"',
      );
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
      const rendered = markdown("![x](javascript:alert(1))");
      expect(rendered).not.toContain("<img");
      expect(rendered).not.toContain('javascript:alert(1)"');
    });

    it("refuses a data: URL", () => {
      expect(markdown("![x](data:text/html;base64,PHNjcmlwdD4=)")).not.toContain("<img");
    });

    it("leaves an image inside a code span as literal text", () => {
      expect(markdown("`![a](https://x.test/a.png)`")).toBe(
        "<code>![a](https://x.test/a.png)</code>",
      );
    });

    it("keeps a URL containing balanced parens intact", () => {
      // Stopping at the first `)` truncated the src and spilled the tail as text.
      expect(markdown("![a](https://x.test/Screen_(1).png)")).toBe(
        '<img src="https://x.test/Screen_(1).png" alt="a" class="comment-image" loading="lazy" referrerpolicy="no-referrer">',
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
        expect(markdown("![@octocat](https://x.test/a.png)")).toBe(
          '<img src="https://x.test/a.png" alt="@octocat" class="comment-image" loading="lazy" referrerpolicy="no-referrer">',
        );
      });

      it("escapes a user-typed quote and injects no attribute", () => {
        const img = parse('![" onerror="alert(1)](https://x.test/a.png)').querySelector("img");
        expect(img?.hasAttribute("onerror")).toBe(false);
        expect(img?.getAttribute("alt")).toBe('" onerror="alert(1)');
        expect(img?.getAttribute("class")).toBe("comment-image");
      });

      // The safe direction to fail: a stashed code span inside an alt is
      // refused by the alt charset, so it renders as text rather than risking
      // a `<code>` tag inside the attribute.
      it("declines to make an image when the alt holds a code span", () => {
        expect(parse("![`a`](https://x.test/a.png)").querySelector("img")).toBeNull();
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

    it("refuses an unquoted src with an onerror payload — stays literal text", () => {
      const rendered = markdown("<img src=x onerror=alert(1)>");
      expect(rendered).not.toContain("<img");
      const host = document.createElement("div");
      host.innerHTML = rendered;
      expect(host.querySelector("img")).toBeNull();
      expect(host.querySelector("[onerror]")).toBeNull();
    });

    it("refuses a javascript: src", () => {
      const rendered = markdown('<img src="javascript:alert(1)">');
      expect(rendered).not.toContain("<img");
    });

    it("refuses a data: src", () => {
      const rendered = markdown('<img src="data:text/html;base64,PHNjcmlwdD4=">');
      expect(rendered).not.toContain("<img");
    });

    it("refuses a protocol-relative src", () => {
      const rendered = markdown('<img src="//evil.example/x.png">');
      expect(rendered).not.toContain("<img");
    });

    it("drops an onload attribute but still renders the image from a valid src", () => {
      const img = parse('<img src="https://x.test/a.png" onload="alert(1)">').querySelector("img");
      expect(img).not.toBeNull();
      expect(img?.getAttribute("src")).toBe("https://x.test/a.png");
      expect(img?.hasAttribute("onload")).toBe(false);
      expect(img?.getAttributeNames().toSorted()).toEqual(
        ["alt", "class", "loading", "referrerpolicy", "src"].toSorted(),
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
      const rendered = markdown('before <img src="https://x.test/a.png" no closing bracket');
      expect(rendered).not.toContain("<img");
      expect(rendered).toContain("before");
    });

    it("leaves a raw <img inside a code span as literal text", () => {
      expect(markdown('`<img src="https://x.test/a.png">`')).toBe(
        "<code>&lt;img src=&quot;https://x.test/a.png&quot;&gt;</code>",
      );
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
      const rendered = markdown(body);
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
      expect(t10k).toBeLessThan(5000);
    });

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
      it("uses the first src, and refuses the tag when that first one is invalid — never falls through to a later valid src", () => {
        const rendered = markdown('<img src="javascript:alert(1)" src="https://x.test/legit.png">');
        expect(rendered).not.toContain("<img");
        const host = document.createElement("div");
        host.innerHTML = rendered;
        expect(host.querySelector("img")).toBeNull();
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
      it("refuses a tag whose alt smuggles a stashed code span, rather than expanding it into <code> markup inside the attribute", () => {
        // Before the fix, restoring code/fence marks AFTER splicing tags
        // back in let a backtick span typed inside `alt="…"` expand into
        // live `<code>` markup nested inside the emitted attribute value —
        // benign only because the `<code>`/`<pre>` templates happen to carry
        // no attributes of their own today.
        const host = parse('<img src="https://x.test/a.png" alt="`CODESPAN`">');
        expect(host.querySelector("img")).toBeNull();
        // The code span itself still renders — as ordinary, inert text —
        // rather than the CODESPAN text vanishing from the page.
        expect(host.querySelector("code")?.textContent).toBe("CODESPAN");
      });

      it("refuses a tag whose src smuggles a stashed code span, rather than splicing garbage into a live src", () => {
        const host = parse('<img src="https://x.test/a`INNER`c.png" alt="q">');
        expect(host.querySelector("img")).toBeNull();
        expect(host.querySelector("code")?.textContent).toBe("INNER");
      });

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
});

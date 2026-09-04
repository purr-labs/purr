import { describe, expect, it } from "vitest";

import { escapeHtml, markdown } from "./markdown.ts";

/** Renders a comment body and hands back the parsed DOM to assert against. */
const parse = (source: string): HTMLElement => {
  const host = document.createElement("div");
  host.innerHTML = markdown(source);
  return host;
};

describe("escapeHtml", () => {
  it("escapes markup characters, quotes included", () => {
    expect(escapeHtml('<a href="x">&</a>')).toBe("&lt;a href=&quot;x&quot;&gt;&amp;&lt;/a&gt;");
    expect(escapeHtml("it's")).toBe("it&#39;s");
  });
});

describe("markdown", () => {
  it("renders inline code and headings", () => {
    expect(markdown("# Title\nuse `foo()`")).toBe("<h1>Title</h1>use <code>foo()</code>");
  });

  it("keeps fenced code free of inline markdown processing", () => {
    // Newlines inside restored blocks still become <br>, as in the original renderer.
    expect(markdown("```ts\n**not bold**\n```")).toBe("<pre><code>**not bold**<br></code></pre>");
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

  it("links well-known bot logins the same as a human's — no [bot] suffix to special-case", () => {
    // Verified live: GitHub's GraphQL `login` field on a `Bot` actor never
    // carries the REST API's `[bot]` suffix (that's a REST-only artifact —
    // `dependabot[bot]` in `gh api search/issues`, but plain `dependabot` from
    // `gh api graphql`'s `author{login}`). purr's comment-body pipeline is
    // GraphQL-only, so these plain logins are exactly what it ever sees.
    for (const login of ["copilot", "claude", "dependabot", "github-actions"]) {
      expect(markdown(`cc @${login}`)).toBe(
        `cc <a href="https://github.com/${login}" class="mention-link" target="_blank" rel="noreferrer">@${login}</a>`,
      );
    }
  });

  it("links a hyphenated bot login (Copilot's PR-review bot)", () => {
    expect(markdown("cc @copilot-pull-request-reviewer")).toBe(
      'cc <a href="https://github.com/copilot-pull-request-reviewer" class="mention-link" target="_blank" rel="noreferrer">@copilot-pull-request-reviewer</a>',
    );
  });

  it("would NOT linkify a literal [bot] suffix, were one ever to reach this renderer", () => {
    // Defensive documentation, not a live code path today (see the test
    // above): the login charset is `[A-Za-z0-9-]+`, which stops at `[` — a
    // REST-sourced `dependabot[bot]` string would linkify only the
    // `dependabot` part and leave `[bot]` as trailing plain text, rather than
    // 404ing on a mangled href or throwing.
    expect(markdown("cc @dependabot[bot]")).toBe(
      'cc <a href="https://github.com/dependabot" class="mention-link" target="_blank" rel="noreferrer">@dependabot</a>[bot]',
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
        '<img src="https://x.test/a.png" alt="shot.png" class="comment-image" loading="lazy">',
      );
    });

    it("accepts an empty alt", () => {
      expect(markdown("![](https://x.test/a.png)")).toBe(
        '<img src="https://x.test/a.png" alt="" class="comment-image" loading="lazy">',
      );
    });

    it("still renders a plain link as a link", () => {
      expect(markdown("[docs](https://x.test/d)")).toBe(
        '<a href="https://x.test/d" target="_blank" rel="noreferrer">docs</a>',
      );
    });

    it("handles an image and a link in one comment", () => {
      expect(markdown("![a](https://x.test/a.png) see [docs](https://x.test/d)")).toBe(
        '<img src="https://x.test/a.png" alt="a" class="comment-image" loading="lazy"> see ' +
          '<a href="https://x.test/d" target="_blank" rel="noreferrer">docs</a>',
      );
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
        '<img src="https://x.test/Screen_(1).png" alt="a" class="comment-image" loading="lazy">',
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
          '<img src="https://x.test/a.png" alt="@octocat" class="comment-image" loading="lazy">',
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
});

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
        ["alt", "class", "loading", "src"].toSorted(),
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
      const body = Array.from(
        { length: 10_000 },
        (_unused, i) => `<img src="https://x.test/${i}.png" alt="${i}">`,
      ).join(" ");
      // Timed around `markdown()` itself, not the DOM parse below — jsdom
      // constructing 10,000 real `<img>` elements (and their own load
      // lifecycle) is a cost of the TEST HARNESS, not of this module's
      // string transform, and would drown out a regression here.
      const start = performance.now();
      const rendered = markdown(body);
      const elapsed = performance.now() - start;
      const host = document.createElement("div");
      host.innerHTML = rendered;
      expect(host.querySelectorAll("img.comment-image")).toHaveLength(10_000);
      // Generous ceiling: this is a single linear pass, so a healthy result
      // is low milliseconds; anything near this ceiling would already say
      // something regressed to quadratic-or-worse behavior.
      expect(elapsed).toBeLessThan(500);
    });

    it("renders a mix of markdown images and raw HTML images in one body", () => {
      const host = parse('![md](https://x.test/a.png) and <img src="https://x.test/b.png">');
      expect(host.querySelectorAll("img.comment-image")).toHaveLength(2);
    });
  });
});

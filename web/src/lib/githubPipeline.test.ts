// Unit 2 of the rendering pipeline.
//
// GitHub's rendered output is cmark-gfm PLUS an HTML post-processing pipeline.
// This module is purr's equivalent of that second stage: the decorations no
// markdown parser provides. Measured against GitHub's live renderer, this stage
// accounts for more of the difference than the parser choice does.
//
// The decorations run over markdown-it's TOKEN STREAM, not over an HTML string.
// That is the whole point of the module's shape: a token stream distinguishes
// text from code spans, fenced blocks, and attribute values for free, which is
// what the retired `markdown.ts` needed its stash-and-restore marker machinery
// to approximate. Every "does not apply inside …" test below is therefore a test
// of that design decision, not an incidental edge case.

import { describe, expect, it } from "vitest";
import MarkdownIt from "markdown-it";

import { webUrl } from "@purr/github-refs";

import { githubPipeline } from "./githubPipeline.ts";

const GITHUB = (path: string): string => webUrl("https://github.com", path);
const ENTERPRISE = (path: string): string => webUrl("https://ghe.example:8443", path);

/** A markdown-it instance with only the pipeline plugin applied, on github.com unless told otherwise. */
const render = (
  source: string,
  options: Parameters<typeof githubPipeline>[1] = {},
): HTMLElement => {
  const md = new MarkdownIt({ html: true, linkify: true, breaks: true });
  md.use(githubPipeline, { webUrl: GITHUB, ...options });
  const host = document.createElement("div");
  host.innerHTML = md.render(source);
  return host;
};

const renderWithPipeline = (
  source: string,
  options: Parameters<typeof githubPipeline>[1] = {},
): string => render(source, options).innerHTML;

const repo = { owner: "faux-org", repo: "demo" };

describe("githubPipeline", () => {
  describe("emoji shortcodes", () => {
    it("substitutes a shortcode with its Unicode emoji", () => {
      expect(render("Ship it :tada:").textContent).toContain("🎉");
      expect(render("Ship it :tada:").textContent).not.toContain(":tada:");
    });

    it("substitutes several in one line", () => {
      const text = render("nice :+1: :rocket:").textContent ?? "";
      expect(text).toContain("👍");
      expect(text).toContain("🚀");
    });

    it("leaves an unknown shortcode as literal text", () => {
      expect(render("build :not_a_real_emoji: ok").textContent).toContain(":not_a_real_emoji:");
    });

    it("leaves Object.prototype property names as literal text", () => {
      const text = render("see :constructor: :\\_\\_proto\\_\\_: :toString:").textContent ?? "";
      expect(text).toContain(":constructor:");
      expect(text).toContain(":__proto__:");
      expect(text).toContain(":toString:");
      expect(render("happy :smile:").textContent).toContain("😄");
    });

    it("does not substitute inside an inline code span", () => {
      const host = render("use `:tada:` literally");
      expect(host.querySelector("code")?.textContent).toBe(":tada:");
    });

    it("does not substitute inside a fenced block", () => {
      const host = render("```\nconst x = ':tada:';\n```");
      expect(host.querySelector("pre")?.textContent).toContain(":tada:");
      expect(host.querySelector("pre")?.textContent).not.toContain("🎉");
    });

    it("does not substitute inside a link href", () => {
      const host = render("[l](https://x.test/a:tada:b)");
      expect(host.querySelector("a")?.getAttribute("href")).toBe("https://x.test/a:tada:b");
    });
  });

  describe("issue and pull request references", () => {
    it("links a bare #123 against the current repository", () => {
      const host = render("fixed in #187", { repo });
      const link = host.querySelector("a");
      expect(link?.textContent).toBe("#187");
      expect(link?.getAttribute("href")).toBe("https://github.com/faux-org/demo/issues/187");
    });

    it("links a cross-repository owner/repo#123 reference", () => {
      const host = render("see cli/cli#4242", { repo });
      const link = host.querySelector("a");
      expect(link?.textContent).toBe("cli/cli#4242");
      expect(link?.getAttribute("href")).toBe("https://github.com/cli/cli/issues/4242");
    });

    it("links the GH-123 form GitHub also recognizes", () => {
      expect(render("GH-187", { repo }).querySelector("a")?.getAttribute("href")).toBe(
        "https://github.com/faux-org/demo/issues/187",
      );
    });

    it("builds every reference and mention on the Enterprise origin", () => {
      const host = render("@octocat fixed #187, GH-188 and cli/cli#4242", {
        repo,
        webUrl: ENTERPRISE,
      });
      expect([...host.querySelectorAll("a")].map((a) => a.getAttribute("href"))).toEqual([
        "https://ghe.example:8443/octocat",
        "https://ghe.example:8443/faux-org/demo/issues/187",
        "https://ghe.example:8443/faux-org/demo/issues/188",
        "https://ghe.example:8443/cli/cli/issues/4242",
      ]);
    });

    it("renders references and mentions as text while no web origin is known", () => {
      const host = render("@octocat fixed #187, GH-188 and cli/cli#4242", {
        repo,
        webUrl: undefined,
      });
      expect(host.querySelector("a")).toBeNull();
      expect(host.textContent?.trim()).toBe("@octocat fixed #187, GH-188 and cli/cli#4242");
    });

    it("leaves authored links alone while no web origin is known", () => {
      const host = render("[docs](https://x.test/a) <https://x.test/b> [top](#top) www.x.test", {
        repo,
        webUrl: undefined,
      });
      expect([...host.querySelectorAll("a")].map((a) => a.getAttribute("href"))).toEqual([
        "https://x.test/a",
        "https://x.test/b",
        "#top",
        "http://www.x.test",
      ]);
    });

    it("leaves #123 as plain text when no repository context is supplied", () => {
      // The composer preview and any context-free caller must not guess a repo.
      const host = render("fixed in #187");
      expect(host.querySelector("a")).toBeNull();
      expect(host.textContent).toContain("#187");
    });

    it("does not link a #fragment inside a URL", () => {
      const host = render("https://x.test/page#123", { repo });
      expect(host.querySelectorAll("a")).toHaveLength(1);
      expect(host.querySelector("a")?.getAttribute("href")).toBe("https://x.test/page#123");
    });

    it("does not link inside a code span", () => {
      const host = render("the literal `#187` token", { repo });
      expect(host.querySelector("code")?.querySelector("a")).toBeNull();
      expect(host.querySelector("code")?.textContent).toBe("#187");
    });

    it("does not link a bare # or a non-numeric reference", () => {
      const host = render("# is a heading char, #abc is not a ref", { repo });
      expect(host.querySelector("a")).toBeNull();
    });
  });

  describe("mentions", () => {
    // Mentions are emitted as an anchor with only href; the `mention-link` class
    // is added during sanitization by markdown.ts's decorator, from
    // `sanitizeHtml`'s per-element hook.
    it("links a bare @login", () => {
      const host = render("cc @octocat", { resolveMentionUrl: (l) => `https://github.com/${l}` });
      const link = host.querySelector("a");
      expect(link?.textContent).toBe("@octocat");
      expect(link?.getAttribute("href")).toBe("https://github.com/octocat");
    });

    it("links an Enterprise Managed User's whole login, shortcode included", () => {
      const host = render("cc @mona-cat_octo, thanks", {
        resolveMentionUrl: (l) => `https://acme.ghe.com/${l}`,
      });
      const link = host.querySelector("a");
      expect(link?.textContent).toBe("@mona-cat_octo");
      expect(link?.getAttribute("href")).toBe("https://acme.ghe.com/mona-cat_octo");
    });

    it("never cuts a mention inside a run that is no shortcode", () => {
      const host = render("cc @foo_bar1234567890", {
        resolveMentionUrl: (l) => `https://github.com/${l}`,
      });
      expect(host.querySelector("a")?.textContent).toBe("@foo");
    });

    it("honors resolveMentionUrl rather than assuming github.com/<login>", () => {
      // A GitHub App's real profile is /apps/<slug>; the plain guess 404s.
      const host = render("cc @copilot-pull-request-reviewer", {
        resolveMentionUrl: (l) => `https://github.com/apps/${l}`,
      });
      expect(host.querySelector("a")?.getAttribute("href")).toBe(
        "https://github.com/apps/copilot-pull-request-reviewer",
      );
    });

    it("does not linkify an email-like mid-word @", () => {
      const host = render("mail me at foo@bar.test", {
        resolveMentionUrl: (l) => `https://github.com/${l}`,
      });
      expect(host.querySelector("a[href*='github.com']")).toBeNull();
      expect(host.querySelector("a")?.getAttribute("href")).toBe("mailto:foo@bar.test");
    });

    it("does not linkify inside a code span or fenced block", () => {
      const opts = { resolveMentionUrl: (l: string) => `https://github.com/${l}` };
      expect(render("`@octocat`", opts).querySelector("a")).toBeNull();
      expect(render("```\n@octocat\n```", opts).querySelector("a")).toBeNull();
    });

    it("never builds an anchor out of characters outside the login charset", () => {
      // Scoped to what THIS layer owns. Stripping a raw `<script>` the author
      // typed is `sanitizeHtml`'s job (it runs last, and asserts exactly that);
      // this unit renders with `html: true`, so such a tag legitimately passes
      // through here untouched. What must hold at this layer is narrower and
      // just as important: a hostile "login" may never smuggle characters into
      // the anchor's href or attributes. The login charset is [A-Za-z0-9-], so
      // matching stops at the first quote.
      const host = render('@a"onmouseover="alert(1)', {
        resolveMentionUrl: (l) => `https://github.com/${l}`,
      });
      const link = host.querySelector("a");
      expect(link?.getAttribute("href")).toBe("https://github.com/a");
      expect(link?.textContent).toBe("@a");
      expect(link?.hasAttribute("onmouseover")).toBe(false);
    });

    it("declines to linkify when the login charset does not match at all", () => {
      const host = render('@"><b>x</b>', { resolveMentionUrl: (l) => `https://github.com/${l}` });
      expect(host.querySelector("a")).toBeNull();
    });

    it("does not mistake <a> inside raw tag attributes for an open link", () => {
      const host = render('<img alt="<a href=x>" src="https://x.example/a.png"> hi @bob', {
        resolveMentionUrl: (l) => `https://github.com/${l}`,
      });
      const link = host.querySelector("a");
      expect(link?.textContent).toBe("@bob");
      expect(link?.getAttribute("href")).toBe("https://github.com/bob");
    });
  });

  describe("GFM autolink literals", () => {
    // GFM autolinks a `www.`-prefixed host by its SHAPE, not by consulting a
    // TLD list, and it does NOT autolink a bare domain. markdown-it's
    // `linkify-it` does the opposite on both counts, which is wrong in a way
    // that matters here: with its fuzzy matching on, a review comment
    // mentioning `README.md` or `build.sh` turns the FILENAME into a link,
    // because `md` and `sh` are ccTLDs.
    const href = (source: string): string | null => {
      const link = render(source).querySelector("a");
      return link ? link.getAttribute("href") : null;
    };

    it.each([
      ["README.md"],
      ["run build.sh first"],
      ["edit main.py"],
      ["see index.io"],
      ["the file.tar.gz"],
    ])("does not turn a filename into a link: %s", (source) => {
      expect(href(source)).toBeNull();
    });

    it("does not autolink a bare domain, as GFM does not", () => {
      expect(href("example.com")).toBeNull();
      expect(href("visit foo.bar.baz")).toBeNull();
    });

    it("autolinks a www. host regardless of whether its TLD is well known", () => {
      expect(href("www.example.com")).toBe("http://www.example.com");
      // The case that motivated this: `test` is not in any TLD list, and
      // GitHub links it anyway because it validates shape.
      expect(href("www.host.test")).toBe("http://www.host.test");
      expect(href("www.internal.corp/path")).toBe("http://www.internal.corp/path");
    });

    it("rejects a www. host with an underscore in its last two segments", () => {
      // GFM's domain rule, verified against GitHub: `www.a_b.c_d.com` is not a
      // link, while an underscore further left is fine.
      expect(href("www.a_b.c_d.com")).toBeNull();
      expect(href("www.a_b.example.com")).toBe("http://www.a_b.example.com");
    });

    it("keeps balanced parens and trims trailing punctuation", () => {
      expect(href("www.x.com/a(b)c")).toBe("http://www.x.com/a(b)c");
      expect(href("Visit www.commonmark.org.")).toBe("http://www.commonmark.org");
      expect(href("(www.commonmark.org)")).toBe("http://www.commonmark.org");
    });

    it("applies GFM's email rule, not linkify-it's", () => {
      // Each expectation verified against GitHub's live renderer. The domain
      // may contain `_` and a segment may begin with `-`, but the domain may
      // NOT contain `+`, must contain at least one `.`, and may not end in
      // `-`/`_`. linkify-it disagrees on several of these.
      expect(href("a@b_c.example")).toBe("mailto:a@b_c.example");
      expect(href("a@-b.example")).toBe("mailto:a@-b.example");
      expect(href("a.b-c_d+e@f-g.h_i.example")).toBe("mailto:a.b-c_d+e@f-g.h_i.example");
      expect(href("a@b.c")).toBe("mailto:a@b.c");
      expect(href("hello@mail+xyz.example")).toBeNull();
      expect(href("a@b")).toBeNull();
      expect(href("a@b.example-")).toBeNull();
    });

    it("claims an email before the mention rule can take its domain", () => {
      // The bug this pins: when the email was not recognised, `@bar` in
      // `foo+@bar.example.com` was matched as an @MENTION and linked to a
      // GitHub profile — turning an address in a comment into a link to a user
      // who may not exist. The email alternative starts earlier in the text, so
      // it wins, and no mention is produced.
      const host = render("foo+@bar.example.com", {
        resolveMentionUrl: (l) => `https://github.com/${l}`,
      });
      expect(host.querySelector("a")?.getAttribute("href")).toBe("mailto:foo+@bar.example.com");
    });

    it("still autolinks scheme-qualified URLs and emails", () => {
      expect(href("see https://x.test/a")).toBe("https://x.test/a");
      expect(href("mail a@b.example")).toBe("mailto:a@b.example");
    });

    it("does not autolink inside a code span or an existing link", () => {
      expect(render("`www.example.com`").querySelector("a")).toBeNull();
      expect(render("[t](https://x.test) www.example.com").querySelectorAll("a")).toHaveLength(2);
    });
  });

  describe("raw script markup", () => {
    it("escapes a script tag into visible text rather than deleting it", () => {
      // Verified against GitHub's live renderer: `<script>alert(1)</script>` in a
      // comment body comes back as `&lt;script&gt;alert(1)&lt;/script&gt;` —
      // GitHub SHOWS the source rather than silently swallowing it, which is the
      // more useful outcome for a reviewer reading what someone actually wrote.
      // This is a FIDELITY behavior, not this layer's security guarantee;
      // `sanitizeHtml` remains the boundary and independently drops any script
      // element that reaches it.
      const host = render("before\n\n<script>alert(1)</script>\n\nafter");
      expect(host.querySelector("script")).toBeNull();
      expect(host.textContent).toContain("<script>alert(1)</script>");
    });

    it("does not turn an HTML comment containing <script> into visible text", () => {
      const html = renderWithPipeline("before\n\n<!-- <script>alert(1)</script> -->\n\nafter");
      expect(html).not.toContain("script");
      expect(html).not.toContain("&lt;!--");
      expect(html).toContain("<p>before</p>");
      expect(html).toContain("<p>after</p>");

      const inlineHtml = renderWithPipeline("hi <!-- <script>alert(1)</script> --> there");
      expect(inlineHtml).not.toContain("script");
      expect(inlineHtml).not.toContain("&lt;!--");
      expect(inlineHtml).toContain("<p>hi  there</p>");
    });

    // Cutting the inner `<!---->` out of `<!-<!---->-` would forge a `<!--` the
    // author never wrote, and it would comment out the rest of the body: text
    // GitHub shows (it reads `<!-<!---->` as one bogus comment) hidden in purr.
    it("never forges a comment opener out of the text around a comment", () => {
      const host = render("<div>\n<!-<!---->- shown\n</div>\n\nafter");
      expect(host.textContent).toContain("- shown");
      expect(host.querySelector("p")?.textContent).toBe("after");

      const link = render('hi <a title="<!-<!---->-">x</a> there').querySelector("a");
      expect(link?.getAttribute("title")).toBe("<!-<!---->-");
    });

    // HTML closes a comment at `<!-->`, `<!--->` and `--!>` too. Read as still
    // open, the text after them looks like more comment, and a token that
    // seems to be one comment from end to end is dropped with that text in it.
    it.each([
      ["<!-->", "one"],
      ["<!--->", "two"],
      ["<!-- a --!>", "three"],
    ])("shows the text after a comment closed by %s", (opener, word) => {
      expect(render(`${opener} ${word} <!-- x -->\n\nafter`).textContent).toContain(word);
    });

    it("demotes a script that follows a comment closed by <!-->", () => {
      expect(renderWithPipeline("<!--> <script>alert(1)</script> <!-- -->")).toContain(
        "&lt;script&gt;alert(1)&lt;/script&gt;",
      );
    });

    // cmark-gfm's tagfilter ends the name at space, tab, CR, LF, `>` or `/>`: any
    // other tag is left for the sanitizer, as on GitHub. (Inside an HTML block,
    // where markdown-it keeps text it wouldn't take as an inline tag.)
    it.each([
      ["<script/>", true],
      ["<SCRIPT\tsrc=x>", true],
      ["</style >", true],
      ["<script/example>", false],
      ["<scripts>", false],
      ["<script\vx>", false],
      ["<script\fx>", false],
    ])("applies the tagfilter to %s: %s", (tag, filtered) => {
      const md = new MarkdownIt({ html: true });
      md.use(githubPipeline, { webUrl: GITHUB });
      const html = md.render(`<div>\n${tag}\n</div>`);
      expect(html).toContain(filtered ? `&lt;${tag.slice(1)}` : tag);
    });

    // A lazy `<!--[\s\S]*?-->` rescans the rest of the text from every opener
    // when none closes: quadratic, ~5 s for this body.
    it("reads many unclosed comment openers in linear time", () => {
      const md = new MarkdownIt({ html: true });
      md.use(githubPipeline, { webUrl: GITHUB });
      const body = `<div>${"<!--a".repeat(50_000)}`;
      const started = performance.now();
      md.render(body);
      expect(performance.now() - started).toBeLessThan(250);
    });

    it("still demotes a real <script> tag outside an HTML comment to visible escaped text", () => {
      const html = renderWithPipeline("<!-- safe --><script>alert(1)</script>");
      expect(html).toContain("&lt;script&gt;alert(1)&lt;/script&gt;");
      expect(html).not.toContain("&lt;!--");
      expect(html).not.toContain("<script>");

      const inlineHtml = renderWithPipeline("hi <!-- safe --> <script>alert(1)</script>");
      expect(inlineHtml).toContain("&lt;script&gt;alert(1)&lt;/script&gt;");
      expect(inlineHtml).not.toContain("&lt;!--");
      expect(inlineHtml).not.toContain("<script>");
    });
  });

  describe("file mode", () => {
    it("does not link @mentions or #123 / GH-123 / owner/repo#123 in file mode, but keeps emojis and autolinks", () => {
      const html = renderWithPipeline(
        "cc @octocat on #123, GH-45, cli/cli#9 :tada: www.example.com a@b.example",
        { mode: "file", repo: { owner: "octo", repo: "smoke" } },
      );
      expect(html).toContain("cc @octocat on #123, GH-45, cli/cli#9 🎉");
      expect(html).toContain('href="http://www.example.com"');
      expect(html).toContain('href="mailto:a@b.example"');
      expect(html).not.toContain("github.com");
    });
  });
});

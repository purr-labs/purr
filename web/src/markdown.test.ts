import { describe, expect, it } from "vitest";

import { escapeHtml, markdown } from "./markdown.ts";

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

    // escapeHtml runs first, so a quote in the alt text cannot close the
    // attribute and inject a new one (e.g. onerror=).
    it("cannot break out of the alt attribute", () => {
      const rendered = markdown('![" onerror="alert(1)](https://x.test/a.png)');
      expect(rendered).not.toContain('onerror="alert(1)"');
      expect(rendered).toContain("&quot;");
    });

    it("leaves an image inside a code span as literal text", () => {
      expect(markdown("`![a](https://x.test/a.png)`")).toBe(
        "<code>![a](https://x.test/a.png)</code>",
      );
    });
  });
});

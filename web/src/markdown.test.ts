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
});

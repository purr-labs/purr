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
});

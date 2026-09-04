import { describe, expect, it } from "vitest";

import { escapeHtml, markdown } from "./markdown.ts";

describe("escapeHtml", () => {
  it("escapes markup characters", () => {
    expect(escapeHtml('<a href="x">&</a>')).toBe('&lt;a href="x"&gt;&amp;&lt;/a&gt;');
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
});

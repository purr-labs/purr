import { describe, expect, it } from "vitest";

import {
  getImgScanStatsForTests,
  markdown,
  markdownFile,
  parseMarkdownFileTokens,
  resetImgScanStatsForTests,
  resolveRepoRelativePath,
  slugifyHeading,
} from "./markdown.ts";

const parse = (html: string): HTMLElement => {
  const host = document.createElement("div");
  host.innerHTML = html;
  return host;
};

describe("markdownFile", () => {
  it("never leaves a relative link to resolve against purr's own server", () => {
    // No resolver (or one that has no page to offer yet): the link keeps its text, loses its href.
    const body = "See [setup](./setup.md#install), [sec](#deploy) and [ext](https://x.test/a).";
    for (const options of [
      { filePath: "docs/guide.md" },
      { filePath: "docs/guide.md", resolveLinkUrl: () => null },
    ]) {
      const links = [...parse(markdownFile(body, options).html).querySelectorAll("a")];
      expect(links.map((a) => a.textContent)).toEqual(["setup", "sec", "ext"]);
      expect(links.map((a) => a.getAttribute("href"))).toEqual([
        null,
        "#deploy",
        "https://x.test/a",
      ]);
    }
  });

  it("joins wrapped lines into one paragraph (breaks: false) while keeping hard breaks", () => {
    expect(markdownFile("line one\nline two\nline three  \nline four").html).toBe(
      "<p>line one\nline two\nline three<br>\nline four</p>",
    );
  });

  it("strips a leading UTF-8 BOM so the first heading parses as an <h1>", () => {
    expect(markdownFile("\uFEFF# First Heading\n\nBody").html).toBe(
      '<h1 id="user-content-first-heading">First Heading</h1>\n<p>Body</p>',
    );
  });

  it("generates Unicode GitHub-compatible heading slugs, reserves suffixes against collisions, and handles punctuation-only headings", () => {
    const html = markdownFile("# Foo\n## Foo\n### Foo 1\n#### ???\n##### Секция 1").html;
    expect(html).toContain('<h1 id="user-content-foo">Foo</h1>');
    expect(html).toContain('<h2 id="user-content-foo-1">Foo</h2>');
    expect(html).toContain('<h3 id="user-content-foo-1-1">Foo 1</h3>');
    expect(html).toContain('<h4 id="user-content-section">???</h4>');
    expect(html).toContain('<h5 id="user-content-секция-1">Секция 1</h5>');
  });

  it("resolves repo-relative images and links against the markdown file directory", () => {
    const html = markdownFile(
      "![ diagram ](../img/flow.png)\n\nSee [setup](./setup.md#install) and [root](/README.md) and [sec](#deploy).",
      {
        filePath: "docs/guides/deploy.md",
        resolveImageUrl: (p) => `/raw?path=${encodeURIComponent(p)}`,
        resolveLinkUrl: (p, hash) => `https://github.com/o/r/blob/head/${p}${hash}`,
      },
    ).html;
    expect(html).toContain('src="/raw?path=docs%2Fimg%2Fflow.png"');
    expect(html).toContain('href="https://github.com/o/r/blob/head/docs/guides/setup.md#install"');
    expect(html).toContain('href="https://github.com/o/r/blob/head/README.md"');
    expect(html).toContain('href="#deploy"');
  });

  it("keeps #fragment links in-pane in file mode while preserving target=_blank in comment mode (Finding #1)", () => {
    expect(markdownFile("[jump](#deploy)").html).toBe('<p><a href="#deploy">jump</a></p>');
    expect(markdown("[jump](#deploy)").html).toBe(
      '<p><a href="#deploy" target="_blank" rel="nofollow noreferrer">jump</a></p>',
    );
  });

  it("resolves img[srcset] candidates and raw <img class='comment-image'> without double-resolving parser images (Finding #2)", () => {
    const calls: string[] = [];
    const dom = parse(
      markdownFile(
        [
          "![md](./md.png)",
          '<img src="./a.png" srcset="./b.png 2x, ./c.png 3x">',
          '<img class="comment-image" src="./forged.png" srcset="./forged@2x.png 2x">',
        ].join("\n\n"),
        {
          filePath: "docs/guide.md",
          resolveImageUrl: (p) => {
            calls.push(p);
            return `/api/raw?path=${encodeURIComponent(p)}`;
          },
        },
      ).html,
    );
    const imgs = dom.querySelectorAll("img");
    expect(imgs).toHaveLength(3);
    expect(imgs[0]?.getAttribute("src")).toBe("/api/raw?path=docs%2Fmd.png");
    expect(imgs[0]?.hasAttribute("data-purr-img")).toBe(false);

    expect(imgs[1]?.getAttribute("src")).toBe("/api/raw?path=docs%2Fa.png");
    expect(imgs[1]?.getAttribute("srcset")).toBe(
      "/api/raw?path=docs%2Fb.png 2x, /api/raw?path=docs%2Fc.png 3x",
    );

    expect(imgs[2]?.getAttribute("src")).toBe("/api/raw?path=docs%2Fforged.png");
    expect(imgs[2]?.getAttribute("srcset")).toBe("/api/raw?path=docs%2Fforged%402x.png 2x");

    expect(calls).toEqual([
      "docs/md.png",
      "docs/a.png",
      "docs/b.png",
      "docs/c.png",
      "docs/forged.png",
      "docs/forged@2x.png",
    ]);
  });

  it("decodes URL-encoded repo filenames once (spaces, Unicode, literal percent) and renders above-root or encoded-traversal paths inert without calling resolvers (Finding #3 & Note #1)", () => {
    const imageCalls: string[] = [];
    const linkCalls: Array<[string, string]> = [];
    const dom = parse(
      markdownFile(
        [
          "![space](<./my image.png>)",
          "![unicode](./Секция.png)",
          "![pct](./100%.png)",
          "![pctEncoded](./100%25.png)",
          '<img src="./50%.png" alt="raw-pct">',
          "[space link](<./my doc.md#intro>)",
          "![above](../../secret.png)",
          "![encTraversal](./%2e%2e/%2e%2e/secret.png)",
          "![slashTraversal](..%2f..%2fsecret.png)",
          "![backslashTraversal](..%5c..%5csecret.png)",
          "![badHex](./%FF.png)",
          '<img src="../../raw-secret.png" srcset="../../raw-secret-2x.png 2x" alt="bad-raw">',
          "[above link](../../secret.md)",
          "[enc link](..%2f..%2fsecret.md)",
          '<a href="../../raw-secret.md">raw bad link</a>',
        ].join("\n\n"),
        {
          filePath: "docs/guide.md",
          resolveImageUrl: (p) => {
            imageCalls.push(p);
            return `/api/raw?path=${encodeURIComponent(p)}`;
          },
          resolveLinkUrl: (p, hash) => {
            linkCalls.push([p, hash]);
            return `https://github.com/o/r/blob/head/${encodeURI(p)}${hash}`;
          },
        },
      ).html,
    );

    expect(imageCalls).toEqual([
      "docs/my image.png",
      "docs/Секция.png",
      "docs/100%.png",
      "docs/100%.png",
      "docs/50%.png",
    ]);
    expect(linkCalls).toEqual([["docs/my doc.md", "#intro"]]);

    const imgs = dom.querySelectorAll("img");
    expect(imgs[0]?.getAttribute("src")).toBe("/api/raw?path=docs%2Fmy%20image.png");
    expect(imgs[1]?.getAttribute("src")).toBe(
      "/api/raw?path=docs%2F%D0%A1%D0%B5%D0%BA%D1%86%D0%B8%D1%8F.png",
    );
    expect(imgs[2]?.getAttribute("src")).toBe("/api/raw?path=docs%2F100%25.png");
    expect(imgs[3]?.getAttribute("src")).toBe("/api/raw?path=docs%2F100%25.png");
    expect(imgs[4]?.getAttribute("src")).toBe("/api/raw?path=docs%2F50%25.png");

    // All rejected/above-root images are rendered inert (no src or srcset)
    for (let i = 5; i < imgs.length; i++) {
      expect(imgs[i]?.hasAttribute("src")).toBe(false);
      expect(imgs[i]?.hasAttribute("srcset")).toBe(false);
    }

    const links = dom.querySelectorAll("a");
    expect(links[0]?.getAttribute("href")).toBe(
      "https://github.com/o/r/blob/head/docs/my%20doc.md#intro",
    );
    // All rejected/above-root links are rendered inert (no href)
    for (let i = 1; i < links.length; i++) {
      expect(links[i]?.hasAttribute("href")).toBe(false);
      expect(links[i]?.hasAttribute("target")).toBe(false);
    }
  });

  it("renders GitHub alerts (> [!NOTE], TIP, IMPORTANT, WARNING, CAUTION) as callouts", () => {
    const html = markdownFile("> [!WARNING]\n> Watch the canary dashboard.").html;
    expect(html).toContain(
      '<div class="markdown-alert markdown-alert-warning"><p class="markdown-alert-title">Warning</p><p>Watch the canary dashboard.</p></div>',
    );
    for (const [marker, kind, title] of [
      ["NOTE", "note", "Note"],
      ["TIP", "tip", "Tip"],
      ["IMPORTANT", "important", "Important"],
      ["CAUTION", "caution", "Caution"],
    ] as const) {
      const alertHtml = markdownFile(`> [!${marker}]\n> Body text.`).html;
      expect(alertHtml).toContain(
        `<div class="markdown-alert markdown-alert-${kind}"><p class="markdown-alert-title">${title}</p><p>Body text.</p></div>`,
      );
    }
  });

  it("activates the <picture>/<source> matching the app theme by removing inactive sources and stripping media from the active source", () => {
    const src = `<picture>
  <source media="(prefers-color-scheme: dark)" srcset="./logo-dark.svg 1x, ./logo-dark@2x.svg 2x">
  <source media="(prefers-color-scheme: light)" srcset="./logo-light.svg">
  <img alt="Logo" src="./logo-light.svg">
</picture>`;
    const darkDom = parse(
      markdownFile(src, {
        filePath: "docs/README.md",
        theme: "dark",
        resolveImageUrl: (p) => `/raw/${p}`,
      }).html,
    );
    const sources = darkDom.querySelectorAll("picture > source");
    expect(sources).toHaveLength(1);
    expect(sources[0]?.hasAttribute("media")).toBe(false);
    expect(sources[0]?.getAttribute("srcset")).toBe(
      "/raw/docs/logo-dark.svg 1x, /raw/docs/logo-dark@2x.svg 2x",
    );
    expect(darkDom.querySelector("picture > img")?.getAttribute("src")).toBe(
      "/raw/docs/logo-dark.svg",
    );
  });

  it("renders YAML front matter at the top of the file as a yaml code fence and does not prematurely close on indented --- or ... (Finding #5)", () => {
    const res = markdownFile("---\ntitle: Deploying\nowner: octocat\n---\n\n# Deploying");
    expect(res.fences).toEqual([{ language: "yaml", text: "title: Deploying\nowner: octocat\n" }]);
    expect(res.html).toContain(
      '<pre><code class="hl-fence">title: Deploying\nowner: octocat\n</code></pre>',
    );

    const blockScalarSrc = "---\nkey: |\n  a\n  ---\n  ...\n  b\n---\n# Heading";
    const blockScalarRes = markdownFile(blockScalarSrc);
    expect(blockScalarRes.fences).toEqual([
      { language: "yaml", text: "key: |\n  a\n  ---\n  ...\n  b\n" },
    ]);
    expect(blockScalarRes.html).toContain('<h1 id="user-content-heading">Heading</h1>');
    expect(blockScalarRes.html).not.toContain("<h2");

    const tokens = parseMarkdownFileTokens(blockScalarSrc);
    const fence = tokens.find((t) => t.type === "fence");
    const heading = tokens.find((t) => t.type === "heading_open");
    expect(fence?.map).toEqual([0, 7]);
    expect(heading?.map).toEqual([7, 8]);
  });

  it("preserves exact source line numbers after a multi-line raw img tag without mutating fenced, indented, or inline code (Review Focus #1 & Finding #4)", () => {
    const source = '<img\n  src="https://x.test/a.png"\n  alt="a"\n>\n\n## Second Section';
    const tokens = parseMarkdownFileTokens(source);
    const paragraph = tokens.find((t) => t.type === "paragraph_open");
    const heading = tokens.find((t) => t.type === "heading_open");
    expect(paragraph?.map).toEqual([0, 4]);
    expect(heading?.map).toEqual([5, 6]);
    const rendered = parse(markdownFile(source).html);
    expect(rendered.querySelector("img")?.getAttribute("src")).toBe("https://x.test/a.png");
    expect(rendered.querySelector("h2")?.getAttribute("id")).toBe("user-content-second-section");

    const fencedSrc = '```html\n<img\n  src="a"\n>\n```\n\n## After Fence';
    const fencedRes = markdownFile(fencedSrc);
    expect(fencedRes.fences).toEqual([{ language: "html", text: '<img\n  src="a"\n>\n' }]);
    const fencedTokens = parseMarkdownFileTokens(fencedSrc);
    expect(fencedTokens.find((t) => t.type === "fence")?.map).toEqual([0, 5]);
    expect(fencedTokens.find((t) => t.type === "heading_open")?.map).toEqual([6, 7]);

    const indentedSrc = '    <img\n      src="a"\n    >\n\n## After Indented';
    const indentedTokens = parseMarkdownFileTokens(indentedSrc);
    const codeBlock = indentedTokens.find((t) => t.type === "code_block");
    expect(codeBlock?.content).toBe('<img\n  src="a"\n>\n');
    expect(codeBlock?.map).toEqual([0, 3]);
    expect(indentedTokens.find((t) => t.type === "heading_open")?.map).toEqual([4, 5]);

    const inlineCodeSrc = 'Use `<img\n  src="a"\n>` in code';
    const inlineDom = parse(markdownFile(inlineCodeSrc).html);
    expect(inlineDom.querySelector("img")).toBeNull();
    expect(inlineDom.querySelector("code")?.textContent).toBe('<img   src="a" >');

    const quotedLtSrc =
      '<img\n alt="a\n <b\n <img\n c"\n src="https://x.test/a.png"\n>\n\n## After Quoted Lt';
    const quotedLtTokens = parseMarkdownFileTokens(quotedLtSrc);
    expect(quotedLtTokens.find((t) => t.type === "paragraph_open")?.map).toEqual([0, 7]);
    expect(quotedLtTokens.find((t) => t.type === "heading_open")?.map).toEqual([8, 9]);
    const quotedLtDom = parse(markdownFile(quotedLtSrc).html);
    const quotedLtImg = quotedLtDom.querySelector("img");
    expect(quotedLtImg?.getAttribute("src")).toBe("https://x.test/a.png");
    expect(quotedLtImg?.getAttribute("alt")).toBe("a\n <b\n <img\n c");
    expect(quotedLtDom.querySelector("blockquote")).toBeNull();
  });

  it("scans source at most once (O(n) chars, O(log k) lookups) across long plain paragraphs, adjacent unseparated blocks, and many multiline <img> tags", () => {
    // 1. 20,000-line plain paragraph: 0 '>' lines -> 0 characters scanned, 0 lookups
    const plain20k = "plain paragraph text without images\n".repeat(20_000);
    resetImgScanStatsForTests();
    const plainTokens = parseMarkdownFileTokens(plain20k);
    const plainStats = getImgScanStatsForTests();
    expect(plainTokens[0]?.map).toEqual([0, 20_000]);
    expect(plainStats.charsScanned).toBe(0);
    expect(plainStats.lookupSteps).toBe(0);

    // 2. Adjacent blocks without blank lines: `paragraph i\n> quote\n# heading i\n` repeated 8,000 times
    const mixedBlocks = Array.from(
      { length: 8_000 },
      (_, i) => `paragraph ${i} <img src="https://x.test/${i}.png">\n> quote\n# heading ${i}\n`,
    ).join("");
    resetImgScanStatsForTests();
    const mixedTokens = parseMarkdownFileTokens(mixedBlocks);
    const mixedStats = getImgScanStatsForTests();
    expect(mixedTokens.length).toBeGreaterThan(24_000);
    // Single-pass index: scans mixedBlocks.length characters once (vs ~4,000 * mixedBlocks.length when scanning to next blank line)
    expect(mixedStats.charsScanned).toBeLessThanOrEqual(mixedBlocks.length);
    expect(mixedStats.lookupSteps).toBe(0);

    // 3. 4,000 multiline <img> tags (12,000 lines, 4,000 '>' continuation lines) in a single paragraph
    const withImgs4000 = '<img\n  src="https://x.test/a.png"\n>\n'.repeat(4_000);
    resetImgScanStatsForTests();
    const imgTokens = parseMarkdownFileTokens(withImgs4000);
    const imgStats = getImgScanStatsForTests();
    expect(imgTokens[0]?.map).toEqual([0, 12_000]);
    // Single O(n) scan + O(log k) binary search per '>' candidate in lheading and paragraph (<= 2 * 4,000 * 13 steps)
    expect(imgStats.charsScanned).toBeLessThanOrEqual(withImgs4000.length);
    expect(imgStats.lookupSteps).toBeLessThanOrEqual(4_000 * 2 * 13);
  });

  it("returns null from resolveRepoRelativePath for external URLs, protocol-relative URLs, fragments, and paths climbing above repo root", () => {
    expect(resolveRepoRelativePath("docs/guide.md", "https://example.com/a.png")).toBeNull();
    expect(resolveRepoRelativePath("docs/guide.md", "//evil.example/a.png")).toBeNull();
    expect(resolveRepoRelativePath("docs/guide.md", "#section")).toBeNull();
    expect(resolveRepoRelativePath("docs/guide.md", "../../outside.md")).toBeNull();
    expect(resolveRepoRelativePath("docs/guide.md", "../%2e%2e/outside.md")).toBeNull();
    expect(resolveRepoRelativePath("docs/guide.md", "../README.md")).toBe("README.md");
    expect(slugifyHeading("Hello, World!")).toBe("hello-world");
  });
});

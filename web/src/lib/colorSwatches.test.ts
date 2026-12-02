import { webUrl } from "@purr/github-refs";
import { escapeHtmlWithSwatches, scanLineColors } from "@purr/highlight";
import { describe, expect, it } from "vitest";
import { resultLineHtml } from "../components/SearchPanel.tsx";
import { markdown, markdownFile } from "../markdown.ts";
import { buildMarkdownDiff } from "./markdownDiff.ts";
import { decodeHtmlText, htmlTextLength, markRanges, sliceHtml } from "./markRanges.ts";
import { sanitizeHtml } from "./sanitizeHtml.ts";
import { lineHtml } from "./useBlobHighlight.ts";

describe("scanLineColors", () => {
  it("parses #rgb, #rgba, #rrggbb, and #rrggbbaa into canonical lowercase hex", () => {
    expect(scanLineColors("a #f0a b #F0A8 c #1E293B d #ff005580 e #ffffffff f #ffff")).toEqual([
      { start: 2, end: 6, insertAt: 2, cssHex: "#ff00aa" },
      { start: 9, end: 14, insertAt: 9, cssHex: "#ff00aa88" },
      { start: 17, end: 24, insertAt: 17, cssHex: "#1e293b" },
      { start: 27, end: 36, insertAt: 27, cssHex: "#ff005580" },
      { start: 39, end: 48, insertAt: 39, cssHex: "#ffffff" },
      { start: 51, end: 56, insertAt: 51, cssHex: "#ffffff" },
    ]);
  });

  it("parses legacy comma-separated and modern space/slash rgb() and rgba() syntaxes", () => {
    expect(
      scanLineColors(
        [
          "rgb(255, 0, 85)",
          "rgba(9, 105, 218, 0.5)",
          "rgba(100%, 0%, 50%, 25%)",
          "RGB(16 185 129)",
          "rgb(16 185 129 / .5)",
          "rgba(255 0 0 / 100%)",
        ].join(" "),
      ).map((m) => m.cssHex),
    ).toEqual(["#ff0055", "#0969da80", "#ff008040", "#10b981", "#10b98180", "#ff0000"]);
  });

  it("finds inner hex/rgb literals inside var(...) fallbacks and nested calls", () => {
    expect(
      scanLineColors("color: var(--fg, #1e293b); bg: fn(rgb(var(--x, #ff0055)));").map(
        (m) => m.cssHex,
      ),
    ).toEqual(["#1e293b", "#ff0055"]);
  });

  it("matches repeated shorthands, mixed alphanumerics, quoted 3-digit decimals, and CSS-AST color_value while rejecting PR numbers, selectors, and bare hex words", () => {
    expect(
      scanLineColors("fill=\"#000\" stroke='#333' gray: #999 white: #fff mixed: #FfF alpha: #aaaa"),
    ).toHaveLength(6);
    expect(scanLineColors("exact \"#123\" and '#456'")).toHaveLength(2);
    expect(
      scanLineColors("color: #123; border-color: #bed; outline: #cafe;", {
        cssColorCols: new Set([7, 27, 42]),
      }),
    ).toEqual([
      { start: 7, end: 11, insertAt: 7, cssHex: "#112233" },
      { start: 27, end: 31, insertAt: 27, cssHex: "#bbeedd" },
      { start: 42, end: 47, insertAt: 42, cssHex: "#ccaaffee" },
    ]);

    expect(
      scanLineColors(
        [
          "PR #153, Stack #131, // #252, Blocked by #1005, `#187`, octo/purr#128, vscode#333964",
          'issueNotes: "Tracked in PR #153, #252, and Stack #131 (octo/purr#128)",',
          "Related tracking: PR #153 and https://example.com/palette#10b981.",
          "# Theme tokens in TOML (#fade comment opener is ignored; #bed, #cab, #cafe, #dead, #face, #beef)",
          'Prose inline code `#fade` and `#bed` and multi-word string "selector #bed or #fade note"',
          'querySelector("#add") and page.locator(\'#bed\') and selector = "#fade"',
          "#fade internal note",
        ].join("\n"),
      ),
    ).toEqual([]);
  });

  it("rejects URLs, member access, method calls, hyphenated CSS IDs, SHAs, and invalid rgb calls", () => {
    const nonColors = [
      "https://example.com/page#ff0055",
      "this.#fade",
      "#fade()",
      "#bed[data-open]",
      "#add-btn",
      "#fab-icon",
      "#define",
      "###abc",
      "#1a2b3c4",
      "#5b6cfef29a",
      "&#123;",
      "srgb(255, 0, 0)",
      "my_rgb(255, 0, 0)",
      "--rgb(255, 0, 0)",
      "rgb(r, g, b)",
      "rgb(256, 0, 0)",
      "rgba(0, 0, 0, 1.5)",
      "rgb(255, 50%, 0)",
    ].join("\n");
    expect(scanLineColors(nonColors)).toEqual([]);
  });
});

describe("escapeHtmlWithSwatches & Markdown / Diff surfaces", () => {
  it("places swatches outside enclosing quotes without changing plain-text offsets", () => {
    const plain = 'const c = "#ff0055"; rgba(9, 105, 218, 0.5);';
    const html = escapeHtmlWithSwatches(plain);

    expect(html).toBe(
      'const c = <span class="color-swatch" style="--swatch-color:#ff0055"></span>&quot;#ff0055&quot;; ' +
        '<span class="color-swatch" style="--swatch-color:#0969da80"></span>rgba(9, 105, 218, 0.5);',
    );
    expect(htmlTextLength(html)).toBe(plain.length);
    expect(decodeHtmlText(html)).toBe(plain);
    expect(escapeHtmlWithSwatches("#0969da")).toBe(
      '<span class="color-swatch" style="--swatch-color:#0969da"></span>#0969da',
    );
  });

  it("keeps downstream markRanges as a single unbroken <mark> and preserves sliceHtml boundaries", () => {
    const decorated = escapeHtmlWithSwatches("color: #ff0055;");
    const marked = markRanges(
      decorated,
      [{ start: 7, end: 14 }],
      "find-current",
      ' data-find="current"',
    );
    expect(marked).toBe(
      'color: <span class="color-swatch" style="--swatch-color:#ff0055"></span><mark class="find-current" data-find="current">#ff0055</mark>;',
    );

    expect(sliceHtml(decorated, 0, 7)).toBe("color: ");
    expect(sliceHtml(decorated, 7, 14)).toBe(
      '<span class="color-swatch" style="--swatch-color:#ff0055"></span>#ff0055',
    );
    expect(sliceHtml(decorated, 8, 14)).toBe("ff0055");
  });

  it("renders swatches across plain-text lines, search results, markdown inline code/prose/fences, and markdown diffs while deferring known-language code to server AST", () => {
    expect(lineHtml(null, 1, "background: #10b981;", "notes.txt")).toBe(
      'background: <span class="color-swatch" style="--swatch-color:#10b981"></span>#10b981;',
    );
    expect(lineHtml(null, 1, "#f0a { color: #10b981; }", "tokens.css")).toBe(
      "#f0a { color: #10b981; }",
    );

    expect(
      resultLineHtml(
        null,
        {
          line: 1,
          text: "color: rgb(255, 0, 85);",
          matchStart: 7,
          matchEnd: 22,
        },
        "notes.txt",
      ),
    ).toBe(
      'color: <span class="color-swatch" style="--swatch-color:#ff0055"></span><mark>rgb(255, 0, 85)</mark>;',
    );
    expect(
      resultLineHtml(
        null,
        {
          line: 1,
          text: "this.#f0a = 1;",
          matchStart: 5,
          matchEnd: 9,
        },
        "palette.ts",
      ),
    ).toBe("this.<mark>#f0a</mark> = 1;");

    const comment = markdown(
      "Switched `#0969da` to rgba(16, 185, 129, 0.5) in #123456 and [#ff0055](https://example.com) and www.example.com/#10b981",
      undefined,
      undefined,
      {
        owner: "octo",
        repo: "purr",
      },
      (path) => webUrl("https://github.com", path),
    );
    expect(comment.html).toContain(
      '<code><span class="color-swatch" style="--swatch-color:#0969da"></span>#0969da</code>',
    );
    expect(comment.html).toContain(
      '<span class="color-swatch" style="--swatch-color:#10b98180"></span>rgba(16, 185, 129, 0.5)',
    );
    expect(comment.html).toContain(
      '<a href="https://github.com/octo/purr/issues/123456" target="_blank" rel="nofollow noreferrer">#123456</a>',
    );
    expect(comment.html).toContain(
      '<a href="https://example.com" target="_blank" rel="nofollow noreferrer">#ff0055</a>',
    );
    expect((comment.html.match(/color-swatch/g) ?? []).length).toBe(2);

    const fileMd = markdownFile(
      "```css\n#f0a { color: #3b82f6; }\n```\n\n```text\nplain #3b82f6\n```\n\nRelated tracking: PR #153 and [docs](https://example.com/palette#10b981).\n",
    );
    expect(fileMd.html).toContain('<code class="hl-fence">#f0a { color: #3b82f6; }\n</code>');
    expect(fileMd.html).toContain(
      'plain <span class="color-swatch" style="--swatch-color:#3b82f6"></span>#3b82f6',
    );
    expect(fileMd.html).toContain("Related tracking: PR #153");
    expect((fileMd.html.match(/color-swatch/g) ?? []).length).toBe(1);
    expect(fileMd.fences).toEqual([
      { language: "css", text: "#f0a { color: #3b82f6; }\n" },
      { language: null, text: "plain #3b82f6\n" },
    ]);

    const mdDiff = buildMarkdownDiff({
      file: {
        oldPath: "README.md",
        path: "README.md",
        oldBlob: "a",
        newBlob: "b",
        status: "modified",
        binary: false,
        displayPath: "README.md",
        additions: 1,
        deletions: 1,
        hunks: [
          {
            header: "@@ -1 +1 @@",
            oldStart: 1,
            newStart: 1,
            lines: [
              { type: "del", oldNumber: 1, newNumber: null, text: "Accent: `#ff0000`" },
              { type: "add", oldNumber: null, newNumber: 1, text: "Accent: `#00ff00`" },
            ],
          },
        ],
      },
      baseText: "Accent: `#ff0000`\n",
      headText: "Accent: `#00ff00`\n",
    });
    expect(sanitizeHtml(mdDiff.lines[0]?.leftHtml ?? "")).toContain(
      'style="--swatch-color:#ff0000"',
    );
    expect(sanitizeHtml(mdDiff.lines[0]?.rightHtml ?? "")).toContain(
      'style="--swatch-color:#00ff00"',
    );
  });
});

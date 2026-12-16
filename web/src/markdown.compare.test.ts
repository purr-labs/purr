// Before/After image pairs in a Markdown artifact (spec §5.11): recognised in the render's own
// parse, with the sources the render gave the two images.
import { describe, expect, it } from "vitest";
import { markdownBlock } from "./markdown.ts";

const A = "https://example.com/a.png";
const B = "https://example.com/b.png";
const C = "https://example.com/c.png";

/** Every image is minted, as the asset route would: `/minted/<name>`. */
const mint = (url: string): string | null => `/minted/${url.split("/").pop() ?? ""}`;

const compareOf = (
  text: string,
  resolve: (url: string) => string | null = mint,
): ReturnType<typeof markdownBlock>["compare"] =>
  markdownBlock(text, "doc", undefined, resolve, undefined, undefined, { recognizeCompare: true })
    .compare;

const PAIR = {
  before: { src: "/minted/a.png", alt: "old" },
  after: { src: "/minted/b.png", alt: "new" },
};

describe("Before/After compare recognition", () => {
  it("shape (a): Before and After headings, one image each, with the minted sources", () => {
    expect(compareOf(`## Before\n\n![old](${A})\n\n## After\n\n![new](${B})\n`)).toEqual(PAIR);
  });

  it("shape (a) at any heading level, in any case, trimmed, with content around it", () => {
    expect(
      compareOf(
        `# Visual report\n\nIntro text.\n\n#### before  \n\n![old](${A})\n\n###### AFTER\n\n![new](${B})\n`,
      ),
    ).toEqual(PAIR);
  });

  it("shape (b): a Before | After table with one row of one image per cell", () => {
    expect(
      compareOf(
        `Some notes.\n\n| Before | After |\n| --- | --- |\n| ![old](${A}) | ![new](${B}) |\n`,
      ),
    ).toEqual(PAIR);
  });

  it("a section ends at the next heading of any kind, so a later image isn't counted", () => {
    expect(
      compareOf(`## Before\n![old](${A})\n## After\n![new](${B})\n## Appendix\n![c](${C})\n`),
    ).toEqual(PAIR);
    expect(
      compareOf(`## Before\n![old](${A})\n## Appendix\n![c](${C})\n## After\n![new](${B})\n`),
    ).toEqual(PAIR);
  });

  it("a third image in the shape means no compare", () => {
    expect(
      compareOf(`## Before\n\n![old](${A})\n![extra](${C})\n\n## After\n\n![new](${B})\n`),
    ).toBeUndefined();
  });

  it("a missing image means no compare", () => {
    expect(compareOf(`## Before\n\nNothing here.\n\n## After\n\n![new](${B})\n`)).toBeUndefined();
    expect(compareOf(`## Before\n\n![old](${A})\n`)).toBeUndefined();
    expect(
      compareOf(`| Before | After |\n| --- | --- |\n| ![old](${A}) | none |\n`),
    ).toBeUndefined();
  });

  it("a second pair means no compare", () => {
    const pair = `## Before\n\n![old](${A})\n\n## After\n\n![new](${B})\n\n`;
    expect(compareOf(pair + pair)).toBeUndefined();
    expect(
      compareOf(`${pair}| Before | After |\n| --- | --- |\n| ![old](${A}) | ![new](${B}) |\n`),
    ).toBeUndefined();
    expect(
      compareOf(
        `| Before | After |\n| --- | --- |\n| ![old](${A}) | ![new](${B}) |\n| ![old](${A}) | ![new](${B}) |\n`,
      ),
    ).toBeUndefined();
  });

  it("a raw-HTML <img> in the shape means no compare, even beside its Markdown image", () => {
    expect(
      compareOf(`## Before\n\n<img src="${A}" alt="old">\n\n## After\n\n![new](${B})\n`),
    ).toBeUndefined();
    expect(
      compareOf(`## Before\n\n![old](${A})\n\n<img src="${C}">\n\n## After\n\n![new](${B})\n`),
    ).toBeUndefined();
    expect(
      compareOf(`## Before\n\n![old](${A}) <img src="${C}">\n\n## After\n\n![new](${B})\n`),
    ).toBeUndefined();
    expect(
      compareOf(
        `| Before | After |\n| --- | --- |\n| ![old](${A}) <img src="${C}"> | ![new](${B}) |\n`,
      ),
    ).toBeUndefined();
  });

  it("an image the view doesn't show (blocked, data:) means no compare", () => {
    const blockA = (url: string): string | null => (url === A ? null : mint(url));
    expect(
      compareOf(`## Before\n\n![old](${A})\n\n## After\n\n![new](${B})\n`, blockA),
    ).toBeUndefined();
    expect(
      compareOf(
        `## Before\n\n![old](data:image/png;base64,AAAA)\n\n## After\n\n![new](${B})\n`,
        (url) => url,
      ),
    ).toBeUndefined();
  });

  it("text alone, or other headings and tables, offer nothing", () => {
    expect(compareOf("## Before\n\nSome text.\n\n## After\n\nMore text.\n")).toBeUndefined();
    expect(
      compareOf(`| Old | New |\n| --- | --- |\n| ![old](${A}) | ![new](${B}) |\n`),
    ).toBeUndefined();
    expect(compareOf(`## Screens\n\n![old](${A})\n\n## More\n\n![new](${B})\n`)).toBeUndefined();
  });

  it("a block that doesn't ask is rendered exactly as before, with no compare", () => {
    const text = `## Before\n\n![old](${A})\n\n## After\n\n![new](${B})\n\nA @mention, #12, **bold** and a [link](https://example.com).\n`;
    const plain = markdownBlock(text, "doc", undefined, mint);
    const asked = markdownBlock(text, "doc", undefined, mint, undefined, undefined, {
      recognizeCompare: true,
    });
    expect(asked.compare).toEqual(PAIR);
    expect("compare" in plain).toBe(false);
    expect(asked.html).toBe(plain.html);
  });
});

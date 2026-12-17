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

  it("only a complete pair counts: a Before | After table without its images neither matches nor cancels", () => {
    const headingPair = `## Before\n\n![old](${A})\n\n## After\n\n![new](${B})\n`;
    const textTable = `| Before | After |\n| --- | --- |\n| slow | fast |\n\n`;
    // Text only: just a table, after the pair (inside its After section) or before it.
    expect(compareOf(`${headingPair}\n${textTable}`)).toEqual(PAIR);
    expect(compareOf(`${textTable}${headingPair}`)).toEqual(PAIR);
    // Partial (one image, one text cell): just a table too.
    const partialTable = `| Before | After |\n| --- | --- |\n| ![c](${C}) | none |\n\n`;
    expect(compareOf(`${partialTable}${headingPair}`)).toEqual(PAIR);
    expect(compareOf(`${headingPair}\n${partialTable}`)).toEqual(PAIR);
    // A complete image table is a second pair.
    const imageTable = `| Before | After |\n| --- | --- |\n| ![old](${A}) | ![new](${B}) |\n\n`;
    expect(compareOf(`${imageTable}${headingPair}`)).toBeUndefined();
    // Two rows of images are two pairs; with a text row, the table isn't complete.
    const twoRows = `| Before | After |\n| --- | --- |\n| ![old](${A}) | ![new](${B}) |\n| ![c](${C}) | ![c](${C}) |\n\n`;
    expect(compareOf(`${twoRows}${headingPair}`)).toBeUndefined();
    const imageAndTextRows = `| Before | After |\n| --- | --- |\n| ![c](${C}) | ![c](${C}) |\n| slow | fast |\n\n`;
    expect(compareOf(`${imageAndTextRows}${headingPair}`)).toEqual(PAIR);
  });

  it("only a complete pair counts: Before / After headings without their images neither match nor cancel", () => {
    const table = `| Before | After |\n| --- | --- |\n| ![old](${A}) | ![new](${B}) |\n\n`;
    // A Before heading with no image, or with no After beside it, leaves the table the one pair.
    expect(compareOf(`${table}## Before\n\nNothing yet.\n\n## After\n\n![c](${C})\n`)).toEqual(
      PAIR,
    );
    expect(compareOf(`${table}## Before\n\n![c](${C})\n`)).toEqual(PAIR);
    expect(compareOf(`${table}## After\n\n![c](${C})\n![c](${C})\n`)).toEqual(PAIR);
    // A stray text-only Before heading beside a complete heading pair changes nothing.
    expect(
      compareOf(`## Before\n\nIntro.\n\n## Before\n\n![old](${A})\n\n## After\n\n![new](${B})\n`),
    ).toEqual(PAIR);
    // Two complete Before sections are ambiguous.
    expect(
      compareOf(
        `## Before\n\n![c](${C})\n\n## Before\n\n![old](${A})\n\n## After\n\n![new](${B})\n`,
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

  it("a Markdown image inside a raw <picture> means no pair: the browser picks what it shows", () => {
    // The picture's source shows (minted) while its Markdown fallback is held: a pair of the
    // fallback would wait on a Load the page never offers.
    const resolve = (url: string) => (url === C ? { held: { url } } : mint(url));
    const rendered = markdownBlock(
      `## Before\n\n<picture><source srcset="${A}">![old](${C})</picture>\n\n## After\n\n![new](${B})\n`,
      "doc",
      undefined,
      resolve,
      undefined,
      undefined,
      { recognizeCompare: true },
    );
    expect(rendered.compare).toBeUndefined();
    expect(rendered.compareFound).toBeUndefined();
    expect(rendered.compareHeld).toBeUndefined();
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

  it("a pair whose images have no source yet is found, with no compare until they have", () => {
    const text = `## Before\n\n![old](${A})\n\n## After\n\n![new](${B})\n`;
    const found = (resolve: (url: string) => string | null) =>
      markdownBlock(text, "doc", undefined, resolve, undefined, undefined, {
        recognizeCompare: true,
      });
    // The first pass, before the dispositions: no sources.
    const pending = found(() => null);
    expect(pending.compare).toBeUndefined();
    expect(pending.compareFound).toBe(true);
    expect(found(mint)).toMatchObject({ compare: PAIR, compareFound: true });
    expect("compareFound" in markdownBlock("## Before\n\nText.\n", "doc", undefined, mint)).toBe(
      false,
    );
    expect(
      "compareFound" in
        markdownBlock("Plain.\n", "doc", undefined, mint, undefined, undefined, {
          recognizeCompare: true,
        }),
    ).toBe(false);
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

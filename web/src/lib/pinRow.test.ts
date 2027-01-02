import type { CodeBlock, Side } from "@purr/api-types";
import { createElement, type ReactElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";

// The block extractor's own answers (test/blocksExtract.test.ts pins them).
import oneLine from "../../../test/fixtures/oneLineBlocks.json";
import openers from "../../../test/fixtures/openerBlocks.json";
import { SplitColgroup, UnifiedColgroup } from "../components/DiffPane.tsx";
import type { PinnedRow } from "./hunkPins.ts";
import { decodeHtmlText } from "./markRanges.ts";
import {
  emptyPinRow,
  fillPinRow,
  type PinColumns,
  pinRowContent,
  type PinRowContent,
} from "./pinRow.ts";

interface Source {
  lines: string[];
  blocks: CodeBlock[];
}

// oxlint-disable-next-line typescript/no-unsafe-type-assertion -- JSON has no literal types
const SOURCES = { ...openers, oneLine } as unknown as Record<
  keyof typeof openers | "oneLine",
  Source
>;

const pinned = (block: number, omittedBefore = false, side: Side = "RIGHT"): PinnedRow => ({
  block: { side, block, depth: 0, openRow: null, closeRow: 1, named: false },
  omittedBefore,
});

const contentAt = (
  name: keyof typeof SOURCES,
  line: number,
  over: { side?: Side; omittedBefore?: boolean; tint?: PinRowContent["tint"] } = {},
): PinRowContent => {
  const { blocks, lines } = SOURCES[name];
  const index = blocks.findIndex((block) => block.start.line === line);
  expect(index, `a block opens on line ${line}`).toBeGreaterThanOrEqual(0);
  return pinRowContent(
    pinned(index, over.omittedBefore, over.side),
    blocks,
    lines,
    over.tint ?? null,
  );
};

/** `lines` with a hole where line `number` was. */
const without = (lines: readonly string[], number: number): string[] => {
  const some: string[] = [];
  for (const [at, line] of lines.entries()) if (at !== number - 1) some[at] = line;
  return some;
};

const UNIFIED: PinColumns = { view: "unified", blame: false, moveLane: true };
const SPLIT: PinColumns = { view: "split", blame: false, moveLane: true };

const newRow = (): HTMLTableRowElement => document.createElement("tr");
const rowOf = (content: PinRowContent, columns: PinColumns = UNIFIED): HTMLTableRowElement => {
  const tr = newRow();
  fillPinRow(tr, content, columns);
  return tr;
};
const buttonIn = (tr: Element): HTMLButtonElement => {
  const buttons = tr.querySelectorAll("button");
  expect(buttons).toHaveLength(1);
  return buttons[0]!;
};
const tooltipOf = (tr: Element): string | null =>
  tr.querySelector("[data-pin-tooltip]")!.getAttribute("title");
const cellsOf = (tr: Element, kind: string): HTMLElement[] => [
  ...tr.querySelectorAll<HTMLElement>(`[data-pin-cell="${kind}"]`),
];
const textOf = (tr: Element, part: string): string =>
  tr.querySelector(`[data-pin-${part}]`)?.textContent ?? "";
const bracketsIn = (html: string): (string | null)[] => {
  const holder = document.createElement("div");
  holder.innerHTML = html;
  return [...holder.querySelectorAll("[data-pin-bracket]")].map((mark) => mark.textContent);
};

describe("an opener's text", () => {
  it("joins one written over several lines, with its indentation and colours", () => {
    const { html, fullText, line, side } = contentAt("typescript", 2);
    expect(decodeHtmlText(html)).toBe("  if ( a && b ) {");
    expect(html).toContain('<span class="hl-keyword">if</span>');
    expect(fullText).toBe("if (a && b) {");
    expect([side, line]).toEqual(["RIGHT", 2]);
  });

  it("keeps the whole line of one that starts or ends inside it", () => {
    expect(decodeHtmlText(contentAt("typescript", 10).html)).toBe("  } else {");
    expect(contentAt("typescript", 10).fullText).toBe("} else {");
    expect(decodeHtmlText(contentAt("typescript", 20).html)).toBe('\tif (名 === "𝒳") { // both');
  });

  it("leaves out blank lines and the space at the ends of lines", () => {
    const { html, fullText } = contentAt("typescript", 13);
    expect(decodeHtmlText(html)).toBe(
      '\tconst 名 = "𝒳", go = ( x: Map<string, "a&b">, y = "<i>", ) => {',
    );
    expect(fullText).toBe('const 名 = "𝒳", go = (x: Map<string, "a&b">, y = "<i>",) => {');
  });

  it.each([
    ["commentsTypescript", 1, "  if ( a && (b || c) ) {", "if (a && (b || c)) {"],
    ["commentsTsx", 1, "  if ( a && (b || c) ) {", "if (a && (b || c)) {"],
    ["commentsJavascript", 1, "  if ( a && (b || c) ) {", "if (a && (b || c)) {"],
    ["commentsJsx", 1, "  if ( a && (b || c) ) {", "if (a && (b || c)) {"],
    ["commentsTypescript", 8, "  } else if ( d ) {", "} else if (d) {"],
    ["commentsPython", 1, 'if ( a and b == "# c" ):', 'if (a and b == "# c"):'],
    ["commentsPython", 7, "elif (d ):", "elif (d):"],
    ["commentsGo", 3, "func f( a int, b int, ) {", "func f(a int, b int,) {"],
    ["commentsGo", 7, "\tif a > 0 && b > 0 {", "if a > 0 && b > 0 {"],
  ] as const)("has no comments once joined: %s, line %i", (name, line, joined, plain) => {
    const { html, fullText } = contentAt(name, line);
    expect(decodeHtmlText(html)).toBe(joined);
    expect(fullText).toBe(plain);
    expect(html).not.toMatch(/hl-comment|color-swatch/);
    expect(bracketsIn(html)).toEqual(name === "commentsPython" ? [] : ["{"]);
  });

  it("keeps a comment after an opener on one line", () => {
    expect(contentAt("commentsTypescript", 13).fullText).toBe("} else { // last");
    expect(contentAt("commentsPython", 10).fullText).toBe("else:  # last");
    expect(decodeHtmlText(contentAt("commentsGo", 10).html)).toBe("\t} else { // last");
  });

  it.each([
    ["literalsTypescript", 1, "if (a === `foo…"],
    ["literalsTypescript", 4, "} else if (b === `…"],
    ["literalsWrapped", 1, "if (a && b === `foo…"],
    ["literalsTypescript", 11, '} else if (`${x}` && c === "y") {'],
    // Its lines have the colours of the other language.
    ["literalsTypescript", 14, "} else if (d === css`color: red;…"],
    ["literalsTypescript", 18, '} else if (e === "one…'],
    ["literalsTsx", 1, "if (a === `foo…"],
    ["literalsTsx", 24, 'if (a === <Item title="one…'],
    ["literalsTsx", 31, '<Item title="one…'],
    ["literalsJavascript", 1, "if (a === `foo…"],
    ["literalsJavascript", 14, "} else if (d === css`color: red;…"],
    ["literalsJsx", 1, "if (a === `foo…"],
    ["literalsJsx", 24, 'if (a === <Item title="one…'],
    ["literalsJsx", 31, '<Item title="one…'],
    ["literalsPython", 1, 'if a == """foo…'],
    ["literalsPython", 4, 'elif b == f"""{x}…'],
    ["literalsPython", 7, 'elif c == """…'],
    ["literalsPython", 11, 'elif d == ("one" "two"):'],
    ["literalsPython", 14, 'elif e == f"""{x +…'],
    ["literalsPython", 17, 'elif g == f"""{x:{w}…'],
    ["literalsPython", 20, 'elif h == f"""{x…'],
    // A brace has the colour of the keyword beside it.
    ["literalsPython", 23, "elif i == f'''start…"],
    ["literalsPython", 26, "elif j == f'''{not x…"],
    ["literalsGo", 4, "if a == `foo…"],
    ["literalsGo", 7, "} else if b == `…"],
    ["literalsGo", 11, '} else if c == "x" + "y" {'],
    ["literalsJava", 1, 'if (a.equals("""…'],
    ["literalsJava", 5, '} else if (b.equals("x" + "y")) {'],
    ["literalsKotlin", 2, 'if (a == """foo…'],
    ["literalsKotlin", 5, '} else if (b == """${x}…'],
    // A name in a string has no colour of its own.
    ["literalsKotlin", 8, '} else if (c == """foo…'],
    ["literalsKotlin", 11, '} else if (d == """foo $x…'],
    ["literalsKotlin", 14, '} else if (e == """$x…'],
    ["literalsKotlin", 17, '} else if (g == "$x" || h == "y") {'],
    ["literalsKotlin", 20, '} else if (i == $$"""foo $$x…'],
    ["literalsKotlin", 23, '} else if (j == $$"""foo…'],
    ["literalsKotlin", 26, '} else if (k == $$"""$${x}…'],
    ["literalsKotlin", 29, '} else if (l == "${x}") {'],
    ["literalsCsharp", 1, 'if (a == @"foo…'],
    ["literalsCsharp", 4, '} else if (b == $@"{x}…'],
    ["literalsCsharp", 7, '} else if (c == $"""…'],
    ["literalsCsharp", 11, '} else if (d == "x" + "y") {'],
    ["literalsCsharp", 14, '} else if (e == $"{x}") {'],
    ["literalsCsharp", 17, '} else if (f == $"{x}") {'],
    ["literalsCsharp", 21, '} else if (g == $"{x}" && h) {'],
    ["literalsSwift", 1, 'if a == """…'],
    ["literalsSwift", 6, '} else if b == #"""…'],
    ["literalsSwift", 10, '} else if let c = d["x"], c == "\\(y)" || c == "z" {'],
    ["literalsRuby", 1, "if a(<<~X,…"],
    ["literalsRuby", 6, "elsif c(<<~X, 1,…"],
    ["literalsRuby", 12, 'elsif "#{e}…'],
    ["literalsRuby", 15, 'elsif h == :"i…'],
    ["literalsRuby", 18, `elsif k == "l" && m == '"'`],
    ["literalsBash", 1, 'if [ "$a…'],
    ["literalsBash", 4, "elif [[ $d == $'e…"],
    ["literalsBash", 8, "elif [[ ${g:-h…"],
    ["literalsBash", 11, "elif cat <<X |…"],
    ["literalsBash", 16, `elif [ "$m" = 'n' ] && [ "$o" = "p" ]; then`],
  ] as const)("stops at a line break inside a literal: %s, line %i", (name, line, plain) => {
    const content = contentAt(name, line);
    expect(content.fullText).toBe(plain);
    // The row shows where the lines were joined.
    expect(decodeHtmlText(content.html).trim().replace("( ", "(")).toBe(plain);
    const tr = rowOf(content);
    // Python's colon is left out before the conditions.
    const named = content.elseOf ? plain.replace(/:$/, "") : plain;
    expect(tooltipOf(tr)!.startsWith(named)).toBe(true);
    expect(
      buttonIn(tr).getAttribute("aria-label")!.startsWith(`Go to line ${line}: ${named}`),
    ).toBe(true);
  });

  it.each(["nestedTypescript", "nestedTsx", "nestedJavascript", "nestedJsx"] as const)(
    "stops at a line break inside a template after another backtick: %s",
    (name) => {
      for (const [line, plain] of [
        [1, "if (a === html`<b>${html`<i>…"],
        [4, "} else if (b === css`a {${css`color:…"],
        [7, '} else if (c === "`" + css`color:…'],
        [10, "} else if (/`/.test(d) && d === css`color:…"],
        [13, "} else if (e && f) {"],
      ] as const)
        expect(contentAt(name, line).fullText).toBe(plain);
      expect(contentAt(name, 16).elseOf).toBe(
        'if (a === html`<b>${html`<i>…, else if (b === css`a {${css`color:…, else if (c === "`" + ' +
          "css`color:…, else if (/`/.test(d) && d === css`color:…, else if (e && f)",
      );
    },
  );

  it.each(["nestedTypescript", "nestedTsx"] as const)(
    "stops at a line break inside a template literal type: %s",
    (name) => expect(contentAt(name, 19).fullText).toBe("function f(a: `one…"),
  );

  it.each([
    [1, "static int f(int a…"],
    [7, "if (a > MAX…"],
    [13, "} else if (a && b) {"],
    // Its own line goes on after a backslash.
    [21, "#if defined(ONE) && defined(TWO)"],
    [25, "#elif defined(THREE) || defined(FOUR)"],
  ] as const)("stops before a directive, which has its line to itself: line %i", (line, plain) => {
    expect(contentAt("directivesC", line).fullText).toBe(plain);
  });

  it.each([
    [1, "@if $a == 1 and // why…"],
    [5, "} @else if $c == url(http://d.e/#f) or $g {"],
    [9, "} @else if $h // why…"],
    [17, `.a, .b[href^="http://c"], .d > &:hover {`],
  ] as const)("stops after a comment without the colour of one: line %i", (line, plain) => {
    expect(contentAt("commentsScss", line).fullText).toBe(plain);
  });

  it.each([
    ["joinedMake", 1, "ifeq ($(OS), Windows)"],
    ["joinedMake", 11, "all: a.o b.o"],
    ["joinedPhp", 2, 'function f(string $a = "// x", int $b = 1,): ?int {'],
    ["joinedPhp", 7, 'if ($a === "x…'],
    ["joinedPhp", 10, "} elseif ($a === <<<EOT…"],
    ["joinedPhp", 14, '} else if ($a === "# x" && $b) {'],
    ["joinedRust", 2, "fn f(&self, a: &str,) -> bool where T: B, {"],
    ["joinedRust", 9, 'if a == "x…'],
    ["joinedRust", 13, '} else if a == "// x" && b {'],
    ["joinedSql", 1, "INSERT INTO a (b, c) VALUES ("],
    ["joinedDockerfile", 1, "FROM --platform=linux/amd64 node:20 AS build"],
    ["joinedHtml", 1, '<a href="http://x.y/#z" title=w >'],
    ["joinedHtml", 8, '<p class="a…'],
    ["joinedXml", 2, `<b xmlns="http://x" c='"'>`],
    ["joinedXml", 6, '<b c="x…'],
    ["joinedGraphql", 2, 'a(x: "y # z" z: 1) {'],
    ["joinedJson", 2, '"a // b": {'],
    ["joinedMarkdown", 1, "Two lines of `code`"],
    ["joinedMarkdown", 7, "### Three ###"],
    ["joinedCss", 1, '.a, .b[href="http://x"], #c {'],
    ["oneLineData", 1, '"a # b": # why'],
    ["oneLineData", 4, "- name: one"],
    ["oneLineData", 5, "run: |"],
  ] as const)("reads as its language writes it: %s, line %i", (name, line, plain) => {
    expect(contentAt(name, line).fullText).toBe(plain);
  });

  it.each([
    // Commands, statements and keys that only a line break ends.
    ["breaksBash", 1, "if echo Hi!…"],
    ["breaksRuby", 1, "if (foo…"],
    ["breaksRuby", 7, "elsif (foo; bar)"],
    ["breaksJavascript", 1, "if ((() => { return…"],
    ["breaksJavascript", 6, "} else if (a(() => { b(); return c; })) {"],
    ["breaksTypescript", 1, "if (a.some((b) => { c(b)…"],
    ["breaksGo", 4, "if err := poll(func() error { n++…"],
    ["breaksKotlin", 7, "if (d.any { e -> f(e)…"],
    ["breaksSwift", 1, "if a.contains(where: { b in c(b)…"],
    ["breaksBlood", 2, "if a.any({ c()…"],
    ["breaksYaml", 1, "? a: 1…"],
    // A `;` that ends nothing.
    ["endsBash", 1, "if echo \\;…"],
    ["endsBash", 10, 'elif echo ";"…'],
    ["endsJavascript", 1, 'if (a(() => { b = ";"…'],
    ["endsYaml", 1, "? a: x;…"],
    // Words and brackets that need one before them.
    ["endsBash", 4, "elif { false…"],
    ["endsBash", 13, "elif [ $(for c in d e…"],
    ["endsBash", 17, "elif [ $(if g…"],
    ["endsBash", 21, "elif [ $(case i in j) k…"],
    ["endsGo", 4, "if a(func() { switch b { case 1: c()…"],
    ["endsJavascript", 6, "} else if (d(() => { switch (e) { case 1: f()…"],
    ["endsJavascript", 14, "} else if (g(() => { if (h) i()…"],
    ["endsRuby", 1, "if a(if b…"],
    ["endsRuby", 5, "elsif d(begin; e…"],
    ["endsRuby", 10, "elsif g(case h when i…"],
    // And where they have it, or need none.
    ["endsBash", 7, "elif { a; }; then"],
    ["endsBash", 25, "elif [ $(case i in j) k ;; esac) ]; then"],
    ["endsBash", 29, "elif (l); then"],
    ["endsBash", 32, "elif { m & }; then"],
    ["endsBash", 35, "elif test n = \\\\ || o; then"],
    ["endsRuby", 14, "elsif k(while l do m end)"],
    // What starts in another branch of `#if` than its bracket starts after that.
    ["branchesC", 4, "void live(void) {"],
    ["branchesC", 15, "void g(int b…"],
    // Those that don't.
    ["breaksKotlin", 2, "val b: Int get() {"],
    ["breaksKotlin", 13, "h@ for (i in j) {"],
    // Two halves of a word.
    ["breaksBash", 4, "elif test -f foo…"],
    ["breaksBash", 7, 'elif test "$a"…'],
    ["breaksCss", 6, ".a…"],
    ["breaksRuby", 4, "elsif a(`b…"],
    // What has its line to itself.
    ["breaksC", 2, "if (a…"],
    ["breaksCsharp", 1, "if (a ||…"],
    ["breaksMarkdown", 1, "> Two…"],
    // A comment that was read as code, and two slashes that are none.
    ["breaksScss", 1, "@if $a// why…"],
    ["breaksPython", 1, "if (a // b and c // d):"],
  ] as const)("stops where a space would say something else: %s, line %i", (name, line, plain) => {
    expect(contentAt(name, line).fullText).toBe(plain);
  });

  it.each([
    ["breaksCss", 1, ".parent/**/:hover, .other b {"],
    ["breaksScss", 6, ".a/**/.b, .c {"],
  ] as const)("keeps a comment that parts two words: %s, line %i", (name, line, plain) => {
    const { html, fullText } = contentAt(name, line);
    expect(fullText).toBe(plain);
    expect(decodeHtmlText(html)).toBe(plain);
  });

  it("has neither the `then` after a shell's conditions nor the backslashes in them", () => {
    expect(contentAt("literalsBash", 20).fullText).toBe("elif r");
    expect(contentAt("literalsBash", 23).elseOf).toBe(
      "if [ \"$a…, elif [[ $d == $'e…, elif [[ ${g:-h…, elif cat <<X |…, " +
        `elif [ "$m" = 'n' ] && [ "$o" = "p" ], elif q, elif r`,
    );
  });

  it.each([
    ["quotesTypescript", 1, `if (a === 'say "' && /["]/.test(b) && c === "d") {`],
    ["quotesTypescript", 7, `} else if ("e" === f && '"' + 'it"s' === g) {`],
    ["quotesTypescript", 12, `} else if (h === '$' && i && j === '\${' && k === "\${" && l) {`],
    ["quotesTypescript", 16, `} else if (m === "\\"\${" && n) {`],
    ["quotesGo", 4, "if a == '$' && b {"],
    ["quotesCsharp", 1, `if (a == @"b:\\" && c == '"') {`],
    ["statementsBash", 41, `elif [ "$r" = 'say "' ] && s; then`],
  ] as const)("goes on after a quote that is text: %s, line %i", (name, line, plain) =>
    expect(contentAt(name, line).fullText).toBe(plain),
  );

  it("looks at a string with many escaped quotes once", { timeout: 1_000 }, () =>
    expect(contentAt("statementsBash", 44).fullText).toBe(
      `elif [ "${'\\"'.repeat(28)}$t" = u ] && v; then`,
    ),
  );

  it.each([
    [1, "while read -r a…"],
    [7, "if b"],
    [11, "elif c && d || ! e | f"],
    [17, "elif [[ g && h ]]; then"],
    [20, "elif i; j"],
    [24, "elif { k…"],
    [29, 'elif m "$(…'],
  ] as const)("stops where a shell's next command starts on a new line: line %i", (line, plain) => {
    expect(contentAt("statementsBash", line).fullText).toBe(plain);
  });

  it("is cut when it is very long, and stays well formed", () => {
    const { html, fullText } = contentAt("longOpener", 1);
    for (const text of [decodeHtmlText(html), fullText]) {
      expect(text.length).toBeGreaterThan(990);
      expect(text.length).toBeLessThanOrEqual(1001);
      expect(text).toMatch(/^function f\( ?p0 = .*…$/);
      expect(text.isWellFormed()).toBe(true);
    }
    const holder = document.createElement("div");
    holder.innerHTML = html;
    expect(holder.innerHTML).toBe(html.replaceAll("&quot;", '"'));
    expect(holder.textContent).toBe(decodeHtmlText(html));
  });

  it("has no carriage returns", () => {
    expect(contentAt("crlf", 1).html).not.toContain("\r");
    expect(decodeHtmlText(contentAt("crlf", 1).html)).toBe("if ( a ) {");
    expect(contentAt("crlf", 1).fullText).toBe("if (a) {");
    expect(contentAt("crlf", 5)).toMatchObject({ fullText: "} else {", elseOf: "if (a)" });
  });

  it("stops at a line that is missing, as the rest would read as the whole", () => {
    const { blocks, lines } = SOURCES.typescript;
    const some = without(lines, 3);
    expect(pinRowContent(pinned(1), blocks, some, null).fullText).toBe("if (");
    const none = pinRowContent(pinned(1), blocks, [], null);
    expect(none).toMatchObject({ line: 2, html: "", fullText: "" });
    expect(buttonIn(rowOf(none)).getAttribute("aria-label")).toBe("Go to line 2");
  });
});

describe("an opener's bracket", () => {
  it.each([
    ["typescript", 1, "{", "function f(a: string, b: string) "],
    ["typescript", 2, "{", "  if ( a && b ) "],
    ["typescript", 13, "{", '\tconst 名 = "𝒳", go = ( x: Map<string, "a&b">, y = "<i>", ) => '],
    ["typescript", 20, "{", '\tif (名 === "𝒳") '],
    ["crlf", 1, "{", "if ( a ) "],
    ["oneLine", 1, "{", "if (aaa && b) "],
    ["tsx", 2, "<Menu.Item", "  "],
  ] as const)("is one element: %s, line %i", (name, line, bracket, before) => {
    const { html } = contentAt(name, line);
    expect(bracketsIn(html)).toEqual([bracket]);
    expect(decodeHtmlText(html.slice(0, html.indexOf("<span data-pin-bracket")))).toBe(before);
  });

  it("is not there without marks, or when its line is missing", () => {
    expect(bracketsIn(contentAt("python", 6).html)).toEqual([]);
    const { blocks, lines } = SOURCES.typescript;
    const { html } = pinRowContent(pinned(1), blocks, lines.slice(0, 4), null);
    expect(decodeHtmlText(html)).toBe("  if ( a && b");
    expect(bracketsIn(html)).toEqual([]);
  });
});

describe("what an else is the alternative to", () => {
  it("lists the branches before it in order, those that are no blocks too", () => {
    expect(contentAt("typescript", 10).elseOf).toBe(
      'if (a && b), else if (a === "<i>&"), else if (b)',
    );
    expect(contentAt("typescript", 8).elseOf).toBe('if (a && b), else if (a === "<i>&")');
    expect(contentAt("typescript", 2).elseOf).toBeNull();
  });

  it("reads as written in Python", () => {
    expect(contentAt("python", 2).elseOf).toBe("if a");
    expect(contentAt("python", 6).elseOf).toBe("if a, elif b == {}, elif c, elif d");
  });

  it("keeps the first of too many, whole, and says that there are more", () => {
    const { elseOf } = contentAt("long", 6);
    const written = SOURCES.long.lines
      .slice(0, 5)
      .map((line) => decodeHtmlText(line).replace(": go()", ""));
    const kept = elseOf!.split(", ");
    expect(kept.at(-1)).toBe("…");
    expect(kept.slice(0, -1)).toEqual(written.slice(0, kept.length - 1));
    expect(elseOf!.length).toBeLessThanOrEqual(305);
    // The next one would not have fitted.
    expect(written.slice(0, kept.length).join(", ").length).toBeGreaterThan(300);
    const tr = rowOf(contentAt("long", 6));
    expect(tooltipOf(tr)).toBe(`else, after: ${elseOf}`);
    expect(buttonIn(tr).getAttribute("aria-label")).toBe(`Go to line 6: else, after: ${elseOf}`);
  });

  it("cuts a first one that is too long by itself", () => {
    const { elseOf } = contentAt("long", 9);
    expect(elseOf).toMatch(/^if part_0 and part_1 and .*…$/);
    expect(elseOf!.length).toBeLessThanOrEqual(301);
  });

  it("is left out when any branch on the way can't be trusted", () => {
    const { blocks } = SOURCES.cut;
    expect(blocks.map(({ elseCut }) => elseCut)).toEqual([true, undefined]);
    expect(contentAt("cut", 5).elseOf).toBeNull();
    expect(contentAt("cut", 7).elseOf).toBeNull();
  });

  it("keeps a colon or a brace that is part of a shell's condition", () => {
    expect(contentAt("statementsBash", 44).elseOf).toBe(
      `if grep -q o:, elif test "$p" = {, elif q:, elif [ "$r" = 'say "' ] && s`,
    );
  });

  it.each([
    ["joinedMake", 8, "ifeq ($(OS), Windows), else ifdef MAC"],
    ["joinedPhp", 17, 'if ($a === "x…, elseif ($a === <<<EOT…, else if ($a === "# x" && $b)'],
    ["joinedRust", 17, 'if a == "x…, else if a == "// x" && b'],
    ["directivesC", 16, "if (a > MAX…, else if (a && b)"],
    ["directivesC", 29, "#if defined(ONE) && defined(TWO), #elif defined(THREE) || defined(FOUR)"],
    [
      "commentsScss",
      13,
      "@if $a == 1 and // why…, @else if $c == url(http://d.e/#f) or $g, @else if $h // why…",
    ],
  ] as const)("is in its language's own words: %s, line %i", (name, line, conditions) => {
    expect(contentAt(name, line).elseOf).toBe(conditions);
  });

  it("doesn't join the commands of a shell's conditions", () => {
    expect(contentAt("endsBash", 38).elseOf).toMatch(
      /^if echo \\;…, elif { false…, elif { a; }, elif echo ";"…, elif \[ \$\(for c in d e…, /,
    );
    expect(contentAt("breaksBash", 14).elseOf).toBe(
      'if echo Hi!…, elif test -f foo…, elif test "$a"…, elif :',
    );
  });

  it("has no comments from a condition over several lines", () => {
    expect(contentAt("commentsTypescript", 13).elseOf).toBe("if (a && (b || c)), else if (d)");
    expect(contentAt("commentsPython", 10).elseOf).toBe('if (a and b == "# c"), elif (d)');
    expect(contentAt("commentsGo", 10).elseOf).toBe("if a > 0 && b > 0");
  });

  it("has a condition up to a line break inside a literal", () => {
    const templates =
      'if (a === `foo…, else if (b === `…, else if (`${x}` && c === "y"), else if (d === css`color: red;…, ' +
      'else if (e === "one…';
    for (const name of [
      "literalsTypescript",
      "literalsTsx",
      "literalsJavascript",
      "literalsJsx",
    ] as const)
      expect(contentAt(name, 21).elseOf).toBe(templates);
    expect(contentAt("literalsWrapped", 8).elseOf).toBe("if (a && b === `foo…");
    expect(contentAt("literalsTsx", 27).elseOf).toBe('if (a === <Item title="one…');
    expect(contentAt("literalsPython", 29).elseOf).toBe(
      'if a == """foo…, elif b == f"""{x}…, elif c == """…, elif d == ("one" "two"), ' +
        'elif e == f"""{x +…, elif g == f"""{x:{w}…, elif h == f"""{x…, ' +
        "elif i == f'''start…, elif j == f'''{not x…",
    );
    expect(contentAt("literalsGo", 14).elseOf).toBe(
      'if a == `foo…, else if b == `…, else if c == "x" + "y"',
    );
  });

  it("is left out when any line of the else itself is missing", () => {
    // Alone, the conditions would read as those the code is under.
    for (const [name, line, missing] of [
      ["typescript", 10, 10],
      ["commentsTypescript", 8, 8],
      ["commentsTypescript", 8, 10],
      ["commentsTypescript", 8, 11],
    ] as const) {
      const { blocks, lines } = SOURCES[name];
      const index = blocks.findIndex(({ start }) => start.line === line);
      expect(contentAt(name, line).elseOf).not.toBeNull();
      const { elseOf } = pinRowContent(pinned(index), blocks, without(lines, missing), null);
      expect(elseOf, `${name}, line ${missing}`).toBeNull();
    }
  });

  it("is left out when the text of a branch is missing", () => {
    const { blocks, lines } = SOURCES.typescript;
    const some = without(lines, 4);
    expect(pinRowContent(pinned(3), blocks, some, null).elseOf).toBeNull();
  });
});

describe("a pinned row", () => {
  it("has one button, named after the line it goes to", () => {
    const tr = rowOf(contentAt("typescript", 2));
    const button = buttonIn(tr);
    expect(button.type).toBe("button");
    expect(tooltipOf(tr)).toBe("if (a && b) {");
    expect(button.getAttribute("aria-label")).toBe("Go to line 2: if (a && b) {");
  });

  it("has a tooltip that isn't read out after the name", () => {
    const tr = rowOf(contentAt("typescript", 2));
    // A title on the button, or on a cell, would be its description.
    expect([tr, ...tr.children, buttonIn(tr)].filter((el) => el.hasAttribute("title"))).toEqual([]);
    expect(tr.querySelector("[title]")!.closest('[aria-hidden="true"]')).not.toBeNull();
  });

  it("shows the conditions after an else, and names them", () => {
    const tr = rowOf(contentAt("typescript", 10));
    expect(textOf(tr, "code")).toBe("  } else {");
    expect(textOf(tr, "else")).toBe('if (a && b), else if (a === "<i>&"), else if (b)');
    expect(buttonIn(tr).getAttribute("aria-label")).toBe(
      'Go to line 10: } else {, after: if (a && b), else if (a === "<i>&"), else if (b)',
    );
    expect(textOf(rowOf(contentAt("typescript", 2)), "else")).toBe("");
  });

  it("is named without the colon of its own before the conditions, but with any other", () => {
    const nameOf = (name: keyof typeof SOURCES, line: number) =>
      buttonIn(rowOf(contentAt(name, line))).getAttribute("aria-label");
    expect(nameOf("python", 6)).toBe(
      "Go to line 6: else, after: if a, elif b == {}, elif c, elif d",
    );
    // A shell's `:` is a command.
    expect(nameOf("breaksBash", 11)).toMatch(/^Go to line 11: elif :, after: if echo Hi!…, /);
  });

  it("says beside its number where levels were left out", () => {
    const guttersOf = (omittedBefore: boolean, columns: PinColumns) =>
      cellsOf(rowOf(contentAt("typescript", 2, { omittedBefore }), columns), "gutter").map(
        (cell) => cell.textContent,
      );
    expect(guttersOf(true, UNIFIED)).toEqual(["", "⋯2"]);
    expect(guttersOf(true, SPLIT)).toEqual(["", "⋯2"]);
    expect(guttersOf(false, UNIFIED)).toEqual(["", "2"]);
  });

  it("never makes markup of the source", () => {
    const tr = rowOf(contentAt("typescript", 13));
    expect(textOf(tr, "code")).toContain('y = "<i>"');
    expect(tr.querySelector("i")).toBeNull();
    expect(rowOf(contentAt("typescript", 10)).querySelector("i")).toBeNull();
  });

  it("is no diff row to anything that looks for one", () => {
    for (const columns of [UNIFIED, SPLIT, { ...SPLIT, blame: true }]) {
      const tr = rowOf(contentAt("typescript", 2, { omittedBefore: true, tint: "add" }), columns);
      const names = [tr, ...tr.querySelectorAll("*")].flatMap((el) => el.getAttributeNames());
      const own = names.filter((name) => name.startsWith("data-"));
      expect(own).toContain("data-pin-row");
      expect(own.filter((name) => !name.startsWith("data-pin-"))).toEqual([]);
      // The widths of the diff's own code are measured by these.
      expect(tr.querySelector("td[class]")).toBeNull();
    }
  });

  it("says on every cell of its side where a click goes, and its tint", () => {
    const tr = rowOf(contentAt("typescript", 2, { side: "LEFT", tint: "del" }));
    const cells = [...tr.children].map((cell) => [
      cell.getAttribute("data-pin-side"),
      cell.getAttribute("data-pin-line"),
      cell.getAttribute("data-pin-tint"),
    ]);
    expect(cells).toEqual(Array.from({ length: 4 }, () => ["LEFT", "2", "del"]));
    expect(textOf(tr, "marker")).toBe("−");
  });

  it("has its number in its side's gutter", () => {
    const numbersOf = (side: Side, columns: PinColumns) =>
      cellsOf(rowOf(contentAt("typescript", 2, { side }), columns), "gutter").map(
        (cell) => cell.textContent,
      );
    expect(numbersOf("LEFT", UNIFIED)).toEqual(["2", ""]);
    expect(numbersOf("RIGHT", UNIFIED)).toEqual(["", "2"]);
    expect(numbersOf("LEFT", SPLIT)).toEqual(["2", ""]);
    expect(numbersOf("RIGHT", SPLIT)).toEqual(["", "2"]);
    expect(numbersOf("LEFT", { ...UNIFIED, view: "one-column" })).toEqual(["2"]);
    expect(numbersOf("RIGHT", { ...UNIFIED, view: "one-column" })).toEqual(["2"]);
  });

  it("fills one side of a split row, and leaves the other alone", () => {
    const tr = rowOf(contentAt("typescript", 2, { side: "LEFT" }), SPLIT);
    const sides = () => [...tr.children].map((cell) => cell.getAttribute("data-pin-side"));
    expect(sides()).toEqual(["LEFT", "LEFT", null, null, null]);
    expect(textOf(tr, "marker")).toBe("");
    const button = buttonIn(tr);
    fillPinRow(tr, contentAt("typescript", 10, { side: "RIGHT" }), SPLIT);
    expect(sides()).toEqual(["LEFT", "LEFT", null, "RIGHT", "RIGHT"]);
    const [left, right] = tr.querySelectorAll("button");
    expect(left).toBe(button);
    // The two can be the same line, and are read out one after the other.
    expect(left!.getAttribute("aria-label")).toBe("Go to old line 2: if (a && b) {");
    expect(right!.getAttribute("aria-label")).toContain("Go to line 10: } else {");
  });
});

describe("a pinned row's cells", () => {
  const KINDS = new Map([
    ["200px", "blame"],
    ["56px", "gutter"],
    ["16px", "lane"],
  ]);
  const columnsOf = (colgroup: ReactElement): string[] => {
    const table = document.createElement("table");
    table.innerHTML = renderToStaticMarkup(colgroup);
    return [...table.querySelectorAll("col")].map((col) => KINDS.get(col.style.width) ?? "code");
  };

  for (const blame of [false, true]) {
    for (const moveLane of [false, true]) {
      it.each([
        ["unified", createElement(UnifiedColgroup, { blameOpen: blame, oneSided: null, moveLane })],
        [
          "one-column",
          createElement(UnifiedColgroup, { blameOpen: blame, oneSided: "added", moveLane }),
        ],
        [
          "split",
          createElement(SplitColgroup, {
            ratio: 50,
            tableWidthPx: 1000,
            blameOpen: blame,
            moveLane,
          }),
        ],
      ] as const)(`are the diff's columns: %s, blame ${blame}, lane ${moveLane}`, (view, group) => {
        const tr = rowOf(contentAt("typescript", 2), { view, blame, moveLane });
        const kinds = [...tr.children].map((cell) => cell.getAttribute("data-pin-cell"));
        expect(kinds).toEqual(columnsOf(group));
      });
    }
  }
});

describe("refilling a pinned row", () => {
  const expectEmpty = (cells: readonly Element[]): void => {
    for (const cell of cells) {
      expect(cell.textContent).toBe("");
      expect(cell.querySelector("button")).toBeNull();
      expect(cell.getAttributeNames()).toEqual(["data-pin-cell"]);
    }
  };

  const changesOf = (tr: HTMLTableRowElement, change: () => void): MutationRecord[] => {
    const observer = new MutationObserver(() => {});
    observer.observe(tr, {
      subtree: true,
      childList: true,
      attributes: true,
      characterData: true,
    });
    change();
    const records = observer.takeRecords();
    observer.disconnect();
    return records;
  };

  it("writes nothing when nothing changed", () => {
    const tr = rowOf(contentAt("typescript", 10));
    const again = contentAt("typescript", 10);
    expect(changesOf(tr, () => fillPinRow(tr, again, { ...UNIFIED }))).toEqual([]);
  });

  it("writes only what changed", () => {
    const tr = rowOf(contentAt("typescript", 10));
    const omitted = contentAt("typescript", 10, { omittedBefore: true });
    const records = changesOf(tr, () => fillPinRow(tr, omitted, UNIFIED));
    expect(records).toHaveLength(1);
    expect(tr.textContent).toContain("⋯");
  });

  it.each([UNIFIED, SPLIT, { ...UNIFIED, view: "one-column" as const }])(
    "keeps its elements, and is as a new one: $view",
    (columns) => {
      const contents = [
        contentAt("typescript", 10, { tint: "add", omittedBefore: true }),
        // The same line, in another version of the file.
        { ...contentAt("typescript", 10), elseOf: "if (z)" },
        { ...contentAt("typescript", 10), fullText: "else {", elseOf: "if (z)" },
        contentAt("typescript", 2),
        contentAt("typescript", 13, { tint: "add" }),
        // Another side's only where a row has no sides of its own.
        ...(columns.view === "split"
          ? []
          : [contentAt("typescript", 10, { side: "LEFT", tint: "del", omittedBefore: true })]),
        contentAt("python", 6),
      ];
      const tr = rowOf(contents[0]!, columns);
      const cells = [...tr.children];
      const button = buttonIn(tr);
      for (const content of contents) {
        fillPinRow(tr, content, columns);
        expect(tr.outerHTML).toBe(rowOf(content, columns).outerHTML);
      }
      expect([...tr.children]).toEqual(cells);
      expect(buttonIn(tr)).toBe(button);
    },
  );

  it.each([UNIFIED, { ...UNIFIED, view: "one-column" as const }])(
    "is empty as a whole after either side is emptied: $view",
    (columns) => {
      const never = [...rowOf(contentAt("typescript", 2), columns).children].map((cell) =>
        cell.getAttribute("data-pin-cell"),
      );
      for (const side of ["LEFT", "RIGHT"] as const) {
        const tr = rowOf(
          contentAt("typescript", 10, { tint: "add", omittedBefore: true }),
          columns,
        );
        emptyPinRow(tr, side);
        expect([...tr.children].map((cell) => cell.getAttribute("data-pin-cell"))).toEqual(never);
        expectEmpty([...tr.children]);
      }
    },
  );

  it("empties one side of a split row as if it had never been filled", () => {
    const left = contentAt("typescript", 2, { side: "LEFT", tint: "del", omittedBefore: true });
    const right = contentAt("typescript", 10, { tint: "add", omittedBefore: true });
    for (const [side, stays] of [
      ["LEFT", right],
      ["RIGHT", left],
    ] as const) {
      const tr = rowOf(left, { ...SPLIT, blame: true });
      fillPinRow(tr, right, { ...SPLIT, blame: true });
      emptyPinRow(tr, side);
      expect(tr.outerHTML).toBe(rowOf(stays, { ...SPLIT, blame: true }).outerHTML);
      expectEmpty([...tr.children].slice(...(side === "LEFT" ? [0, 3] : [4])));
    }
  });

  it("writes nothing for a side that is empty already", () => {
    const tr = rowOf(contentAt("typescript", 2, { side: "LEFT" }), SPLIT);
    expect(changesOf(tr, () => emptyPinRow(tr, "RIGHT"))).toEqual([]);
    emptyPinRow(tr, "LEFT");
    expect(changesOf(tr, () => emptyPinRow(tr, "LEFT"))).toEqual([]);
    const bare = newRow();
    expect(changesOf(bare, () => emptyPinRow(bare, "LEFT"))).toEqual([]);
  });

  it.each([UNIFIED, SPLIT])("fills an emptied row like a new one, reusing it: $view", (columns) => {
    const tr = rowOf(contentAt("typescript", 10, { tint: "add", omittedBefore: true }), columns);
    const cells = [...tr.children];
    const button = buttonIn(tr);
    for (const line of [10, 2]) {
      emptyPinRow(tr, "RIGHT");
      fillPinRow(tr, contentAt("typescript", line), columns);
      expect(tr.outerHTML).toBe(rowOf(contentAt("typescript", line), columns).outerHTML);
    }
    expect([...tr.children]).toEqual(cells);
    expect(buttonIn(tr)).toBe(button);
  });

  it("has other cells for other columns", () => {
    const content = contentAt("typescript", 2);
    const tr = rowOf(content, SPLIT);
    for (const columns of [
      UNIFIED,
      { ...UNIFIED, moveLane: false },
      { ...UNIFIED, moveLane: false, blame: true },
      SPLIT,
    ]) {
      fillPinRow(tr, content, columns);
      expect(tr.outerHTML).toBe(rowOf(content, columns).outerHTML);
    }
  });
});

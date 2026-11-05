import { describe, expect, it } from "vitest";

import { diffBlock, type BlockDiff } from "./blockDiff.ts";

/** `text` with each segment in [brackets]. */
const marked = (text: string, segments: { start: number; end: number }[]): string => {
  let out = "";
  let at = 0;
  for (const { start, end } of segments) {
    out += `${text.slice(at, start)}[${text.slice(start, end)}]`;
    at = end;
  }
  return out + text.slice(at);
};

/**
 * Renders a block diff as text: one entry per split row, `old | new`, with
 * each marked segment in [brackets] and `·` for an empty side. Reads like
 * the split view, so a failing expectation shows what a reviewer would see.
 */
const render = (
  oldLines: string[],
  newLines: string[],
  diff: BlockDiff = diffBlock(oldLines, newLines),
): string[] => {
  return diff.rows.map(
    ([o, n]) =>
      `${o === null ? "·" : marked(oldLines[o]!, diff.oldMarks[o]!)} | ${n === null ? "·" : marked(newLines[n]!, diff.newMarks[n]!)}`,
  );
};

/** A line of 50 tokens that appear nowhere else. */
const filler = (tag: string, line: number): string =>
  Array.from({ length: 50 }, (_, k) => `${tag}${line}x${k}`).join(" ");

describe("diffBlock", () => {
  it("sits an edited line beside its new version, not beside a line inserted above it", () => {
    expect(
      render(
        [
          "  const isAvatarView = !!cardContent.avatarData;",
          "  const isImageView = !!cardContent.imageData;",
        ],
        [
          "  const { avatarData, imageData } = cardContent;",
          "  const isAvatarView = !!avatarData;",
          "  const isImageView = !!imageData;",
        ],
      ),
    ).toEqual([
      "· |   const { avatarData, imageData } = cardContent;",
      "  const isAvatarView = !![cardContent.]avatarData; |   const isAvatarView = !!avatarData;",
      "  const isImageView = !![cardContent.]imageData; |   const isImageView = !!imageData;",
    ]);
  });

  it("marks only the new option when a call is rewrapped across lines", () => {
    expect(
      render(
        ["const user = await fetchUser(id, { cache: true });"],
        ["const user = await fetchUser(id, {", "  cache: true,", "  retry: 3,", "});"],
      ),
    ).toEqual([
      "const user = await fetchUser(id, { cache: true }); | const user = await fetchUser(id, {",
      "· |   cache: true[,]",
      "· |   [retry: 3,]",
      "· | });",
    ]);
  });

  it("leaves new lines unmarked when a few lines are replaced by many", () => {
    const oldLines = ["  company: Locals['company'],", "  user: Locals['user'],", ") => {"];
    const newLines = [
      "const legacyFilter = ({",
      "  company,",
      "  user,",
      "}: Pick<Locals, 'company' | 'user'>) =>",
      "  isOwner(user, company) ? {} : { $or: [{ email: user.email }] };",
      "",
      "/** `context` is the user's; `null` takes the legacy owner check. */",
      "const findInvitations = async ({",
      "  visitIds,",
      "  company,",
      "  user,",
      "  context,",
      "}: Pick<Locals, 'company' | 'user'> & {",
      "  context: Context | null;",
      "}) => {",
    ];
    const { newMarks } = diffBlock(oldLines, newLines);
    // Most of the new side is new code: its lines that kept nothing (the
    // comment among them, mid-block) are insertions, so the line coloring
    // and their syntax colors are left alone.
    for (const line of [2, 4, 6, 7, 9, 11, 13]) {
      expect(newMarks[line], newLines[line]).toEqual([]);
    }
    // Lines that kept text from the old side still show what changed.
    for (const line of [1, 3, 12]) {
      expect(newMarks[line]!.length, newLines[line]).toBeGreaterThan(0);
    }
  });

  it("keeps a rewrap's new line marked when a long line is added at the block's edge", () => {
    const one = ["const user = await fetchUser(id, { cache: true });"];
    const many = [
      "const user = await fetchUser(id, {",
      "  cache: true,",
      "  retry: 3,",
      "});",
      "// Additional documentation explaining how callers should handle network failures and retry exhausted requests.",
    ];
    expect(diffBlock(one, many).newMarks[2], "the added option").not.toEqual([]);
    expect(diffBlock(many, one).oldMarks[2], "the removed option").not.toEqual([]);
  });

  it("marks only the inserted words when prose reflows", () => {
    expect(
      render(
        [
          "Purr keeps the reader's place when the diff changes, so a",
          "reviewer never loses their spot while comments load or the",
          "context setting is changed.",
        ],
        [
          "Purr keeps the reader's place when the diff changes under them,",
          "so a reviewer never loses their spot while comments load or",
          "the context setting is changed.",
        ],
      ),
    ).toEqual([
      "Purr keeps the reader's place when the diff changes, so a | Purr keeps the reader's place when the diff changes [under them],",
      "reviewer never loses their spot while comments load or the | so a reviewer never loses their spot while comments load or",
      "context setting is changed. | the context setting is changed.",
    ]);
  });

  it("marks the dropped name when a multi-line import collapses onto one line", () => {
    expect(
      render(
        [
          "import {",
          "  computeIntraline,",
          "  markRanges,",
          "  renderPairHtml,",
          '} from "./lib";',
        ],
        ['import { computeIntraline, renderPairHtml } from "./lib";'],
      ),
    ).toEqual([
      "import { | ·",
      '  computeIntraline, | import { computeIntraline, renderPairHtml } from "./lib";',
      "  [markRanges,] | ·",
      "  renderPairHtml[,] | ·",
      '} from "./lib"; | ·',
    ]);
  });

  it("marks the dedent when a Python block loses its `if`", () => {
    expect(render(["if flag:", "    a()", "    b()"], ["a()", "b()"])).toEqual([
      "if flag: | ·",
      "[    ]a() | a()",
      "[    ]b() | b()",
    ]);
  });

  it("marks only the removed part of a partial dedent", () => {
    expect(render(["        return total"], ["    return total"])).toEqual([
      "    [    ]return total |     return total",
    ]);
  });

  it("marks a tab turned into spaces on both sides", () => {
    expect(render(["\tx = 1"], ["    x = 1"])).toEqual(["[\t]x = 1 | [    ]x = 1"]);
  });

  it("marks a space added inside a string", () => {
    expect(render(['    x = "a b"'], ['    x = "a  b"'])).toEqual([
      '    x = "a b" |     x = "a [ ]b"',
    ]);
  });

  it("leaves a whole function added below an edit unmarked, and marks the edit", () => {
    expect(
      render(
        ["  return foo(a);"],
        ["  return foo(a, b);", "}", "", "export function helper() {", "  return 42;"],
      ),
    ).toEqual([
      "  return foo(a); |   return foo(a[, b]);",
      "· | }",
      "· | ",
      "· | export function helper() {",
      "· |   return 42;",
    ]);
  });

  it("leaves a whole function added above an edit unmarked, and marks the edit", () => {
    expect(
      render(["  x(a);"], ["function helper() {", "  return 42;", "}", "  x(a, bb);"]),
    ).toEqual(["· | function helper() {", "· |   return 42;", "· | }", "  x(a); |   x(a[, bb]);"]);
  });

  it("falls back to positional rows with no marks when the block is rewritten", () => {
    expect(render(["aaa bbb", "ccc ddd"], ["xxx yyy", "zzz www"])).toEqual([
      "aaa bbb | xxx yyy",
      "ccc ddd | zzz www",
    ]);
    expect(render(["function alpha() { return 1; }"], ["class Beta extends Gamma {}"])).toEqual([
      "function alpha() { return 1; } | class Beta extends Gamma {}",
    ]);
  });

  it("merges a change's words into one mark across the spaces between them", () => {
    expect(render(["alpha beta gamma"], ["beta alpha gamma"])).toEqual([
      "[alpha beta] gamma | [beta alpha] gamma",
    ]);
  });

  it("puts every line in exactly one row, in order on each side", () => {
    const oldLines = ["a = 1", "b = 2", "c = 3", "unrelated old", "d = 4"];
    const newLines = ["new first", "a = 1;", "c = 3;", "b = 2;", "d = 4;", "new last"];
    const { rows } = diffBlock(oldLines, newLines);
    const olds = rows.flatMap(([o]) => (o === null ? [] : [o]));
    const news = rows.flatMap(([, n]) => (n === null ? [] : [n]));
    expect(olds).toEqual([0, 1, 2, 3, 4]);
    expect(news).toEqual([0, 1, 2, 3, 4, 5]);
  });

  it("stays fast on a large reformat and pairs each old line with its first new line", () => {
    const oldLines = Array.from({ length: 300 }, (_, i) => `  call${i}(a, b, c);`);
    const newLines = oldLines.flatMap((_, i) => [
      `  call${i}(`,
      "    a,",
      "    b,",
      "    c,",
      "  );",
    ]);
    const start = performance.now();
    const diff = diffBlock(oldLines, newLines);
    expect(performance.now() - start).toBeLessThan(250);
    expect(diff.rows.filter(([o, n]) => o !== null && n !== null)).toHaveLength(300);
    expect(diff.rows[5]).toEqual([1, 5]);
    expect(diff.oldMarks.every((marks) => marks.length === 0)).toBe(true);
    // The only real change: a trailing comma after `c` on every call.
    expect(render(oldLines, newLines, diff).slice(0, 5)).toEqual([
      "  call0(a, b, c); |   call0(",
      "· |     a,",
      "· |     b,",
      "· |     c[,]",
      "· |   );",
    ]);
  });

  it("marks a replaced word whole unless the two words share most of their letters", () => {
    const oldLines = Array.from(
      { length: 40 },
      (_, i) => `  const item${i} = compute(${i}, "left");`,
    );
    const newLines = Array.from(
      { length: 40 },
      (_, i) => `  const item${i} = compute(${i}, "right");`,
    );
    const diff = diffBlock(oldLines, newLines);
    expect(render(["return value1;"], ["return value2;"])).toEqual([
      "return value[1]; | return value[2];",
    ]);
    expect(render(oldLines, newLines, diff)[0]).toBe(
      '  const item0 = compute(0, "[left]"); |   const item0 = compute(0, "[right]");',
    );
  });

  it("does not overflow the stack on a huge, mostly matching block", () => {
    const oldLines = Array.from({ length: 18_000 }, (_, i) => `    call${i}(a, b, c, d);`);
    const newLines = oldLines.map((line) => line.slice(2));
    oldLines[0] = `oldStart ${oldLines[0]}`;
    newLines[0] = `newStart ${newLines[0]}`;
    // Edited at both ends, so the shared middle is not trimmed away as a prefix
    // or suffix: Myers itself returns all ~200,000 of its matches.
    oldLines[17_999] += " oldEnd";
    newLines[17_999] += " newEnd";
    const diff = diffBlock(oldLines, newLines);
    expect(diff.rows).toHaveLength(18_000);
    expect(render(oldLines, newLines, diff)[1]).toBe(
      "  [  ]call1(a, b, c, d); |   call1(a, b, c, d);",
    );
  });

  it("pairs the rows of a large re-indent in bounded time", () => {
    const oldLines = Array.from({ length: 20_000 }, (_, i) => `    call${i}(a, b, c, d);`);
    const newLines = oldLines.map((line) => line.slice(2));
    const start = performance.now();
    const diff = diffBlock(oldLines, newLines);
    expect(performance.now() - start).toBeLessThan(1500);
    expect(diff.rows.every(([o, n]) => o === n)).toBe(true);
  });

  it("keeps a match that continues across a line break", () => {
    expect(
      render(
        ["const unchangedPrefixName = longOldIdentifier(", "    arg, oldLongTail);"],
        ["const unchangedPrefixName = longNewIdentifier(", "  arg, newLongTail);"],
      ),
    ).toEqual([
      "const unchangedPrefixName = long[Old]Identifier( | const unchangedPrefixName = long[New]Identifier(",
      "  [  ]arg, [old]LongTail); |   arg, [new]LongTail);",
    ]);
  });

  it("marks the changed letters of a line that is one word", () => {
    expect(render(["value1"], ["value2"])).toEqual(["value[1] | value[2]"]);
    expect(render(["foo(1)", "    value1"], ["foo(2)", "    value2"])).toEqual([
      "foo([1]) | foo([2])",
      "    value[1] |     value[2]",
    ]);
  });

  it("marks changed spacing next to a replaced word", () => {
    expect(render(['const message = "a old b";'], ['const message = "a  new b";'])).toEqual([
      'const message = "a [old] b"; | const message = "a [ new] b";',
    ]);
    expect(render(["return old  "], ["return new"])).toEqual(["return [old  ] | return [new]"]);
  });

  it("keeps a shared symbol between two partly renamed words", () => {
    expect(render(["return aa + bb;"], ["return aaa + bbb;"])).toEqual([
      "return aa + bb; | return aa[a] + bb[b];",
    ]);
  });

  it("sits each line beside its look-alike when two pairings tie", () => {
    expect(
      render(["const a = x;", "const b = y;"], ["const z = x;", "const a = xx;", "const b = yy;"]),
    ).toEqual([
      "· | const z = x;",
      "const a = x; | const a = x[x];",
      "const b = y; | const b = y[y];",
    ]);
  });

  it("leaves whitespace unmarked when asked to", () => {
    const diff = diffBlock(["    x = 1  "], ["x  = 2"], { whitespace: "none" });
    expect(render(["    x = 1  "], ["x  = 2"], diff)).toEqual(["    x = [1]   | x  = [2]"]);
  });

  it("marks indentation and spacing but not trailing whitespace when asked to", () => {
    const diff = diffBlock(["    x = 1  "], ["x  = 2"], { whitespace: "except-trailing" });
    expect(render(["    x = 1  "], ["x  = 2"], diff)).toEqual(["[    ]x = [1]   | x [ ]= [2]"]);
    expect(
      render(
        ["return old  "],
        ["return new"],
        diffBlock(["return old  "], ["return new"], {
          whitespace: "except-trailing",
        }),
      ),
    ).toEqual(["return [old]   | return [new]"]);
  });

  it("never lets anchoring lose the letters a partly renamed word keeps", () => {
    // Anchoring on `const a =` would also pair the return statements' `;`
    // across lines and mark `value1` / `value2;` whole; the plain diff keeps
    // `value` and so wins (it pairs `const a = x` with its look-alike, as
    // before anchoring existed).
    expect(
      render(
        ["return value1;", "const a = x;"],
        ["return value2;", "const d = x;", "const a = xx;"],
      ),
    ).toEqual([
      "return value[1]; | return value[2];",
      "const [a] = x; | const [d] = x;",
      "· | const a = xx;",
    ]);
  });

  it("returns in bounded time with no marks for a huge one-line rewrite", () => {
    const oldText = Array.from({ length: 5000 }, (_, i) => `t${i}`).join(" ");
    const newText = Array.from({ length: 5000 }, (_, i) => `u${i}`).join(" ");
    const start = performance.now();
    const diff = diffBlock([oldText], [newText]);
    expect(performance.now() - start).toBeLessThan(500);
    expect(diff).toEqual({ rows: [[0, 0]], oldMarks: [[]], newMarks: [[]] });
  });

  it("pairs lines by similarity when the block is past the token diff's budget", () => {
    // 1,100 distinct tokens per side, none shared: past MAX_EDITS, so the
    // fallback runs. Lines 0 and 1 swap places and gain a suffix.
    const oldLines = [
      "  alpha(one, two, three);",
      "  beta(four, five, six);",
      ...Array.from({ length: 22 }, (_, line) => filler("o", line)),
    ];
    const newLines = [
      ...Array.from({ length: 22 }, (_, line) => filler("n", line)),
      "  alpha(one, two, three, seven);",
      "  beta(four, five, six, eight);",
    ];
    const diff = diffBlock(oldLines, newLines);
    const paired = diff.rows.filter(([o, n]) => o !== null && n !== null && o < 2);
    expect(paired).toEqual([
      [0, 22],
      [1, 23],
    ]);
    expect(render(oldLines, newLines, diff).find((row) => row.startsWith("  alpha"))).toBe(
      "  alpha(one, two, three); |   alpha(one, two, three[, seven]);",
    );
  });
});

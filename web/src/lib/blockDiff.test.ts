import { describe, expect, it } from "vitest";

import { diffBlock, type BlockDiff, type WhitespaceMarks } from "./blockDiff.ts";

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

const isHigh = (code: number): boolean => code >= 0xd800 && code <= 0xdbff;
const isLow = (code: number): boolean => code >= 0xdc00 && code <= 0xdfff;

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

  it("marks wrapped call and block headers whose body continues outside the block", () => {
    expect(render(["  void invoke("], ["  enqueueWork("])).toEqual([
      "  [void invoke]( |   [enqueueWork](",
    ]);
    expect(render(["  } catch (err) {"], ["  } finally {"])).toEqual([
      "  } [catch (err)] { |   } [finally] {",
    ]);
    // A stray closing paren inside an added edge comment must not cancel the
    // edited line's unclosed `(`.
    expect(render(["  void invoke("], ["  // step 1) dispatch", "  enqueueWork("])).toEqual([
      "· |   // step 1) dispatch",
      "  [void invoke]( |   [enqueueWork](",
    ]);
  });

  it("still treats balanced or multi-clause rewrites as rewritten", () => {
    // Call closed inside the block (`);` on line 2): nothing continues outside.
    expect(render(["  alpha(", "    first,", "  );"], ["  omega(", "    second,", "  );"])).toEqual(
      ["  alpha( |   omega(", "    first, |     second,", "  ); |   );"],
    );
    // Multi-clause header replaced before `{`.
    expect(
      render(["  if (user.isActive && canEdit(doc)) {"], ["  for (const item of pendingQueue) {"]),
    ).toEqual(["  if (user.isActive && canEdit(doc)) { |   for (const item of pendingQueue) {"]);
    // Unrelated statements/properties sharing only `,`, `:`, `;`, or asymmetric `}`.
    expect(render(['  logger.info("stopping");'], ["  const deadline = Date.now() + 5;"])).toEqual([
      '  logger.info("stopping"); |   const deadline = Date.now() + 5;',
    ]);
    expect(render(["  enableLegacyMetrics: true,"], ["  maxRetryAttempts: 3,"])).toEqual([
      "  enableLegacyMetrics: true, |   maxRetryAttempts: 3,",
    ]);
    expect(render(["  resolution: {integrity: sha512-3lu07fgy191}"], ["}"])).toEqual([
      "  resolution: {integrity: sha512-3lu07fgy191} | }",
    ]);
    // A single shared word in a much longer unrelated line does not carry the block.
    expect(
      render(
        ["/parser@5.2.6:"],
        ["  // buffer layout render the effect before the cache settles, so the parser never runs"],
      ),
    ).toEqual([
      "/parser@5.2.6: |   // buffer layout render the effect before the cache settles, so the parser never runs",
    ]);
  });

  it("keeps marks and split-row pairing when a long identifier or string literal changes", () => {
    expect(
      render(["  return calculateLegacySubtotalAmount;"], ["  return computedFallbackPrice;"]),
    ).toEqual(["  return [calculateLegacySubtotalAmount]; |   return [computedFallbackPrice];"]);
    expect(render(["  x = computeOldDefaultValue();"], ["  x = nextFallback;"])).toEqual([
      "  x = [computeOldDefaultValue()]; |   x = [nextFallback];",
    ]);
    expect(
      render(
        ['  id: "legacy_customer_portal_v1",', '  title: "legacy_customer_portal_title_v1",'],
        [
          "  createdAt: now,",
          '  id: "enterprise_dashboard",',
          '  title: "enterprise_dashboard_title",',
        ],
      ),
    ).toEqual([
      "· |   createdAt: now,",
      '  id: "[legacy_customer_portal_v1]", |   id: "[enterprise_dashboard]",',
      '  title: "[legacy_customer_portal_]title[_v1]", |   title: "[enterprise_dashboard_]title",',
    ]);
  });

  it("matches camelCase, PascalCase, acronym, and snake_case subwords and snaps tiny coincidences", () => {
    expect(render(["const u = getUserById(id);"], ["const u = findUserByEmail(id);"])).toEqual([
      "const u = [get]UserBy[Id](id); | const u = [find]UserBy[Email](id);",
    ]);
    expect(
      render(["const n = MAX_OLD_RETRY_COUNT;"], ["const n = DEFAULT_OLD_RETRY_LIMIT;"]),
    ).toEqual(["const n = [MAX]_OLD_RETRY_[COUNT]; | const n = [DEFAULT]_OLD_RETRY_[LIMIT];"]);
    expect(render(["new DOMParser()"], ["new SAXParser()"])).toEqual([
      "new [DOM]Parser() | new [SAX]Parser()",
    ]);
    expect(render(["  const gracefulCleanup = () => {"], ["  onCleanup('db', () =>"])).toEqual([
      "  [const graceful]Cleanup [=] () => [{] |   [on]Cleanup[('db',] () =>",
    ]);
    // Tiny coincidental subwords (`in` in long identifiers, `p` prefix, bare `_`)
    // snap cleanly to the whole identifier.
    expect(render(["return inFlightRequests;"], ["return inQueue;"])).toEqual([
      "return [inFlightRequests]; | return [inQueue];",
    ]);
    expect(render(["return _alpha;"], ["return _omega;"])).toEqual([
      "return [_alpha]; | return [_omega];",
    ]);
    expect(
      render(
        ["  const pOutline2 = service.outline(", '    "target-old",'],
        ["  const pFormatting = service.formatting(", '    "fmt-old",', '    "fmt-new",'],
      ),
    ).toEqual([
      "  const [pOutline2] = service.[outline]( |   const [pFormatting] = service.[formatting](",
      '    "[target]-old", |     "[fmt]-old",',
      '· |     "fmt-new",',
    ]);
    // Adding a camelCase prefix (`results` → `orderedResults`) still keeps the shared suffix.
    expect(render(["const r = results[i];"], ["const r = orderedResults[i];"])).toEqual([
      "const r = [r]esults[i]; | const r = [orderedR]esults[i];",
    ]);
  });

  it("marks leading indentation changes on paired rows even when their first tokens also changed", () => {
    expect(render(["    void invoke("], ["  enqueueWork("])).toEqual([
      "  [  void invoke]( |   [enqueueWork](",
    ]);
    const hiddenWs = diffBlock(["    void invoke("], ["  enqueueWork("], { whitespace: "none" });
    expect(render(["    void invoke("], ["  enqueueWork("], hiddenWs)).toEqual([
      "    [void invoke]( |   [enqueueWork](",
    ]);
  });

  it("handles idioms across Rust, Go, Python, C++, CSS, JSX, YAML, SQL, and non-Latin scripts", () => {
    // Rust: lifetime + visibility + snake_case wrapped function signature
    expect(
      render(["pub fn parse_old_header<'a>("], ["pub(crate) fn parse_new_header<'a>("]),
    ).toEqual(["pub fn parse_[old]_header<'a>( | pub[(crate)] fn parse_[new]_header<'a>("]);
    // Go: short-var call head + struct tag literal
    expect(render(["\tif err := startLegacyPool("], ["\tif err := spawnWorkerGroup("])).toEqual([
      "\tif err := [startLegacyPool]( | \tif err := [spawnWorkerGroup](",
    ]);
    expect(
      render(
        ['\tID string `json:"legacy_portal_id,omitempty"`'],
        ['\tID string `json:"workspace_id,omitempty"`'],
      ),
    ).toEqual([
      '\tID string `json:"[legacy_portal_id],omitempty"` | \tID string `json:"[workspace_id],omitempty"`',
    ]);
    // Python: async def + snake_case + significant indent
    expect(
      render(["    def _load_cached_profile("], ["    async def _fetch_remote_profile("]),
    ).toEqual(["    def [_load_cached]_profile( |     [async] def [_fetch_remote]_profile("]);
    // C++: namespace + template + PascalCase subwords
    expect(
      render(
        ["  return std::make_unique<LegacyRenderTarget>("],
        ["  return std::make_shared<ModernRenderTarget>("],
      ),
    ).toEqual([
      "  return std::make_[unique]<[Legacy]RenderTarget>( |   return std::make_[shared]<[Modern]RenderTarget>(",
    ]);
    // CSS: kebab-case custom property + hex color
    expect(
      render(
        ["  --sidebar-border-legacy-color: #1f2428;"],
        ["  --sidebar-border-active-color: #2b3137;"],
      ),
    ).toEqual([
      "  --sidebar-border-[legacy]-color: #[1f2428]; |   --sidebar-border-[active]-color: #[2b3137];",
    ]);
    // JSX: closing component tag
    expect(render(["    </FileSymbolsContext.Provider>"], ["    </FileSymbolsProvider>"])).toEqual([
      "    </FileSymbols[Context.Provider]> |     </FileSymbols[Provider]>",
    ]);
    // YAML + SQL
    expect(
      render(
        ["  image: ghcr.io/acme/legacy-worker:v1.4.2"],
        ["  image: ghcr.io/acme/queue-consumer:v2.0.0"],
      ),
    ).toEqual([
      "  image: ghcr.io/acme/[legacy-worker]:v[1].[4.2] |   image: ghcr.io/acme/[queue-consumer]:v[2].[0.0]",
    ]);
    expect(
      render(["  LEFT JOIN user_legacy_sessions s ON"], ["  INNER JOIN user_active_sessions s ON"]),
    ).toEqual([
      "  [LEFT] JOIN user_[legacy]_sessions s ON |   [INNER] JOIN user_[active]_sessions s ON",
    ]);
    // Non-Latin scripts (Hebrew + CJK) and surrogate-pair emoji
    expect(render(['const msg = "מצב: 🚀 פעיל";'], ['const msg = "מצב: 🎉 הושלם";'])).toEqual([
      'const msg = "מצב: [🚀 פעיל]"; | const msg = "מצב: [🎉 הושלם]";',
    ]);
    expect(
      render(['const title = "設定: 旧バージョン";'], ['const title = "設定: 新バージョン";']),
    ).toEqual(['const title = "設定: [旧]バージョン"; | const title = "設定: [新]バージョン";']);
  });

  it("preserves prototype safety, glued affixes, middle insertions, whitespace, and bracket balance", () => {
    // Object.prototype names (`constructor`) are never treated as brackets.
    expect(render(["alpha beta gamma constructor"], ["omega theta sigma constructor"])).toEqual([
      "alpha beta gamma constructor | omega theta sigma constructor",
    ]);

    // Glued partly-kept replacements keep punctuation between them unmarked.
    expect(render(["return obj1.val1;"], ["return obj2.val2;"])).toEqual([
      "return obj[1].val[1]; | return obj[2].val[2];",
    ]);
    expect(render(["return arr1[idx1];"], ["return arr2[idx2];"])).toEqual([
      "return arr[1][idx[1]]; | return arr[2][idx[2]];",
    ]);
    expect(render(["return fn1(arg1);"], ["return fn2(arg2);"])).toEqual([
      "return fn[1](arg[1]); | return fn[2](arg[2]);",
    ]);

    // Unsplit ↔ split word edits preserve both prefix and suffix affixes.
    expect(render(["const x = foobar;"], ["const x = foo_bar;"])).toEqual([
      "const x = foobar; | const x = foo[_]bar;",
    ]);
    expect(render(["const x = userid;"], ["const x = userId;"])).toEqual([
      "const x = user[i]d; | const x = user[I]d;",
    ]);
    expect(render(["const x = v2beta1;"], ["const x = v2beta1_test;"])).toEqual([
      "const x = v2beta1; | const x = v2beta1[_test];",
    ]);
    expect(render(["const x = myvar;"], ["const x = my_new_var;"])).toEqual([
      "const x = myvar; | const x = my[_new_]var;",
    ]);

    // Whitespace changes next to camelCase replacements and added prefix keywords.
    expect(render(['const m = "a oldName b";'], ['const m = "a  newVal b";'])).toEqual([
      'const m = "a [oldName] b"; | const m = "a [ newVal] b";',
    ]);
    expect(render(["return oldName  "], ["return newVal"])).toEqual([
      "return [oldName  ] | return [newVal]",
    ]);
    expect(render(["    oldFunc(x)"], ["  newCall(x)"])).toEqual([
      "  [  oldFunc](x) |   [newCall](x)",
    ]);
    expect(render(["    results[i];"], ["  orderedResults[i];"])).toEqual([
      "  [  r]esults[i]; |   [orderedR]esults[i];",
    ]);
    expect(render(["    computeValue(x);"], ["  await computeValue(x);"])).toEqual([
      "  [  ]computeValue(x); |   [await] computeValue(x);",
    ]);

    // Whole-line deletion stays unmarked on its own row alongside an edit above it.
    expect(
      render(["if (a) { return f(x); }", "return f(x);"], ["if (b) { return f(x); }"]),
    ).toEqual(["if ([a]) { return f(x); } | if ([b]) { return f(x); }", "return f(x); | ·"]);

    // Brackets inside string/regex literals and multi-line block splits never corrupt untouched delimiters.
    expect(render(['fn({ msg: "1) hi", a: 1 });'], ['fn({ msg: "hi", a: 1 });'])).toEqual([
      'fn({ msg: "[1)] hi", a: 1 }); | fn({ msg: "hi", a: 1 });',
    ]);
    expect(
      render(
        ["if (isReady) {", "  stepOne(x);", "  stepTwo(y);", "}"],
        ["if (isReady) {", "  stepOne(x);", "}", "if (isEnabled) {", "  stepTwo(y);", "}"],
      )[0],
    ).toBe("if (isReady) { | if (isReady) {");

    // Subword boundary preservation (`firstUserAccount`), hash anti-confetti (`sha512-...`),
    // and detached-underscore suppression.
    expect(render(["return firstUserAccount;"], ["return nextUserAccount;"])).toEqual([
      "return [first]UserAccount; | return [next]UserAccount;",
    ]);
    expect(
      render(
        ["return _veryLongUnrelatedIdentifierAlpha;"],
        ["return _completelyDifferentIdentifierInBeta;"],
      ),
    ).toEqual([
      "return [_veryLongUnrelated]Identifier[Alpha]; | return [_completelyDifferent]Identifier[InBeta];",
    ]);
    expect(
      render(
        ['integrity: "sha512-r2pA9kLm3mNp2qRs5jKl3mNp6tUv2wXy5zAb8cA=="'],
        ['integrity: "sha512-x8qB1mNo4aBc9qDe2fGh7mIj4kLm8wNo1zPq3rS=="'],
      ),
    ).toEqual([
      'integrity: "sha512-[r2pA9kLm3mNp2qRs5jKl3mNp6tUv2wXy5zAb8cA]==" | integrity: "sha512-[x8qB1mNo4aBc9qDe2fGh7mIj4kLm8wNo1zPq3rS]=="',
    ]);

    // Appending a long clause onto an intact short line still marks the appended clause,
    // while a coincidental 1-word overlap in a multi-line block stays unmarked.
    expect(
      render(
        ["  return ok;"],
        [
          "  return ok && validatePermissions(user, org, role, context, options) && isReady(state, config);",
        ],
      ),
    ).toEqual([
      "  return ok; |   return ok [&& validatePermissions(user, org, role, context, options) && isReady(state, config)];",
    ]);
    expect(
      render(
        ["const a = computeFirst(x);", "/parser@5.2.6:"],
        [
          "const a = computeFirst(x, opts);",
          "  // buffer layout render the effect before the cache settles, so the parser never runs",
        ],
      ),
    ).toEqual([
      "const a = computeFirst(x); | const a = computeFirst(x[, opts]);",
      "/parser@5.2.6: |   // buffer layout render the effect before the cache settles, so the parser never runs",
    ]);

    // Collapsed import with a removed leading `type` modifier does not mark continuation indent.
    expect(
      render(
        ["import {", "  type computeIntraline,", "  renderPairHtml,", '} from "./lib";'],
        ['import { computeIntraline, renderPairHtml } from "./lib";'],
      ),
    ).toEqual([
      "import { | ·",
      '  [type] computeIntraline, | import { computeIntraline, renderPairHtml } from "./lib";',
      "  renderPairHtml[,] | ·",
      '} from "./lib"; | ·',
    ]);

    // 40 lines of 2,500-char base64 strings and 400x400 fallback blocks stay fast.
    const b64Old = Array.from({ length: 40 }, (_, i) => `const k${i} = "${"aB3dE7".repeat(420)}";`);
    const b64New = Array.from({ length: 40 }, (_, i) => `const k${i} = "${"xY9zW2".repeat(420)}";`);
    const tb = performance.now();
    diffBlock(b64Old, b64New);
    expect(performance.now() - tb).toBeLessThan(250);

    const hugeOld = Array.from({ length: 400 }, (_, l) =>
      Array.from({ length: 400 }, (__, k) => `o${l}x${k}`).join(" "),
    );
    const hugeNew = Array.from({ length: 400 }, (_, l) =>
      Array.from({ length: 400 }, (__, k) => `n${l}x${k}`).join(" "),
    );
    const th = performance.now();
    expect(diffBlock(hugeOld, hugeNew).rows).toHaveLength(400);
    expect(performance.now() - th).toBeLessThan(500);

    // Multi-line gap merge, shifted-index indent, mid-block mutual noise suppression,
    // mismatched-bracket O(N) scan, and 2,500-vs-1 minified fallback bounds.
    expect(
      render(
        ["  const x = 1;", "  const gracefulCleanup = () => {"],
        ["  const x = 2;", "  onCleanup('db', () =>"],
      ),
    ).toEqual([
      "  const x = [1]; |   const x = [2];",
      "  [const graceful]Cleanup [=] () => [{] |   [on]Cleanup[('db',] () =>",
    ]);
    expect(
      render(["  // old comment", "    computeValue(x);"], ["  await computeValue(x);"]),
    ).toEqual(["  // old comment | ·", "  [  ]computeValue(x); |   [await] computeValue(x);"]);
    expect(
      render(
        ["const a = computeFirst(x);", "/parser@5.2.6:", "const b = computeSecond(y);"],
        [
          "const a = computeFirst(x, opts);",
          "  // buffer layout render the effect before the cache settles, so the parser never runs",
          "const b = computeSecond(y, opts);",
        ],
      ),
    ).toEqual([
      "const a = computeFirst(x); | const a = computeFirst(x[, opts]);",
      "/parser@5.2.6: |   // buffer layout render the effect before the cache settles, so the parser never runs",
      "const b = computeSecond(y); | const b = computeSecond(y[, opts]);",
    ]);

    const tMis = performance.now();
    diffBlock(
      [`a ${"(".repeat(20_000)}${"]".repeat(20_000)}`],
      [`b ${"(".repeat(20_000)}${"]".repeat(20_000)}`],
    );
    expect(performance.now() - tMis).toBeLessThan(200);

    const shortMany = Array.from({ length: 2500 }, (_, i) => `const x${i} = ${i};`);
    const minifiedOne = [Array.from({ length: 40_000 }, (_, i) => `m${i}`).join(";")];
    const tMin = performance.now();
    expect(diffBlock(shortMany, minifiedOne).rows).toHaveLength(2500);
    expect(performance.now() - tMin).toBeLessThan(300);

    // Many plain inserted lines between two edited lines neither bail out nor mis-pair.
    const oldOuter = ["  const a = computeFirst(x);", "  const b = computeSecond(y);"];
    const newOuter = [
      "  const a = computeFirst(x, opts);",
      ...Array.from({ length: 12 }, (_, i) => `  const step${i} = validateInput(step, ${i}, cfg);`),
      "  const b = computeSecond(y, opts);",
    ];
    const outerDiff = diffBlock(oldOuter, newOuter);
    expect(outerDiff.rows[0]).toEqual([0, 0]);
    expect(outerDiff.rows[13]).toEqual([1, 13]);
    expect(render(oldOuter, newOuter, outerDiff)[0]).toBe(
      "  const a = computeFirst(x); |   const a = computeFirst(x[, opts]);",
    );
    expect(render(oldOuter, newOuter, outerDiff)[13]).toBe(
      "  const b = computeSecond(y); |   const b = computeSecond(y[, opts]);",
    );

    // 50x50 lines of 600 distinct tokens past Myers' budget stay fast (<1s; was ~38s).
    const bigOld = Array.from({ length: 50 }, (_, l) =>
      Array.from({ length: 600 }, (__, k) => `o${l}t${k}`).join(" "),
    );
    const bigNew = Array.from({ length: 50 }, (_, l) =>
      Array.from({ length: 600 }, (__, k) => `n${l}t${k}`).join(" "),
    );
    const t0 = performance.now();
    const bigRes = diffBlock(bigOld, bigNew);
    expect(performance.now() - t0).toBeLessThan(1000);
    expect(bigRes.rows).toHaveLength(50);
  });

  it("upholds row, segment, surrogate-pair, and whitespace invariants across random blocks", () => {
    const atoms = [
      "void",
      "return",
      "const",
      "oldHelper",
      "newHelperInQueue",
      "getUserById",
      "MAX_OLD_COUNT",
      "_private_id",
      "DOMParser",
      "value1",
      "value2",
      "results",
      "orderedResults",
      "(",
      ")",
      "{",
      "}",
      ";",
      ",",
      "=",
      "🚀",
      "🎉",
      "שלום",
      "日本語",
      " ",
      "  ",
      "\t",
    ];
    let seed = 0x9e3779b9;
    const next = (): number => {
      seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
      return seed / 2 ** 32;
    };
    const pick = <T>(items: readonly T[]): T => items[Math.floor(next() * items.length)]!;
    const makeLine = (): string => {
      let out = pick(["", "  ", "    ", "\t"]);
      const count = Math.floor(next() * 7);
      for (let k = 0; k < count; k += 1) out += pick(atoms);
      if (next() < 0.2) out += "  ";
      return out;
    };
    const modes: WhitespaceMarks[] = ["all", "except-trailing", "none"];
    for (let i = 0; i < 1500; i += 1) {
      const oldLines = Array.from({ length: 1 + Math.floor(next() * 4) }, makeLine);
      const identical = next() < 0.08;
      const newLines = identical
        ? [...oldLines]
        : Array.from({ length: 1 + Math.floor(next() * 4) }, (_, idx) =>
            next() < 0.5 && oldLines[idx] !== undefined
              ? `${oldLines[idx]}${pick(atoms)}`
              : makeLine(),
          );
      const ws = modes[i % modes.length]!;
      const res = diffBlock(oldLines, newLines, { whitespace: ws });

      expect(res.rows.flatMap(([o]) => (o === null ? [] : [o]))).toEqual(
        oldLines.map((_, idx) => idx),
      );
      expect(res.rows.flatMap(([, n]) => (n === null ? [] : [n]))).toEqual(
        newLines.map((_, idx) => idx),
      );
      if (identical) {
        expect(res.oldMarks.every((m) => m.length === 0)).toBe(true);
        expect(res.newMarks.every((m) => m.length === 0)).toBe(true);
      }
      for (const [lines, marks] of [
        [oldLines, res.oldMarks],
        [newLines, res.newMarks],
      ] as const) {
        lines.forEach((line, lineIdx) => {
          let prevEnd = -1;
          for (const { start, end } of marks[lineIdx]!) {
            expect(start >= 0 && start < end && end <= line.length).toBe(true);
            expect(start > prevEnd).toBe(true);
            expect(
              start > 0 && isHigh(line.charCodeAt(start - 1)) && isLow(line.charCodeAt(start)),
            ).toBe(false);
            expect(
              end < line.length && isHigh(line.charCodeAt(end - 1)) && isLow(line.charCodeAt(end)),
            ).toBe(false);
            if (ws === "none") {
              const slice = line.slice(start, end);
              expect(slice.trim().length > 0 && slice === slice.trim()).toBe(true);
            }
            prevEnd = end;
          }
        });
      }
    }
  });
});

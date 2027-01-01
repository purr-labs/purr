# Adding language support

Symbol features work in tiers. Each tier adds data for one language:
query files and table entries. The engines stay language-blind, so
adding a language never means editing engine code. If you find you
need to, stop: the engine is missing a concept, and that is a design
change, not language work.

| Tier               | What the language gets                                                | Effort                 |
| ------------------ | --------------------------------------------------------------------- | ---------------------- |
| 0. Grammar         | Syntax highlighting                                                   | an hour                |
| 1. Outline         | Hunk labels, changed-symbols menu, expand and fold, name-matched peek | half a day             |
| 2. Proven peek     | Confident `local`/`import`/`member` answers                           | 1–2 days               |
| 3. Moves           | Symbol-level move detection                                           | free with tier 1       |
| 4. Formatting-only | The "formatting only" hunk note                                       | half a day to a day    |
| 5. Blocks          | Pinned opening lines, and the line down the block you point at        | depends on the grammar |

Tiers 2, 4 and 5 are optional and independent of each other. Each
section below says what to add, which tests prove it, and when it
is done.

## Tier 0: grammar

1. Add the grammar to `grammars/manifest.json`, pinned to a
   40-character commit, with its licence. Follow `grammars/README.md`.
2. Run `bun run build:grammars` and `bun grammars/verify.ts`.
3. Map file names and extensions to the language in `languageFor`
   (`packages/highlight/src/index.ts`), and the language to its
   grammar in `src/highlight/policy.ts` (`GRAMMAR_IDS`,
   `grammarForLanguage`).

4. Try value-flow tracing on a small sample. `src/symbols/flow.ts` reads a tree
   by the node types and nesting most grammars share. Where only names differ,
   add them to its tables. Where the nesting differs too, add a view that
   presents the tree in the shared shape to the table in
   `src/symbols/flowTrees/index.ts`, which says what a view must keep; don't
   branch on the language in `flow.ts`.

Done when: files in the language highlight, and the bundle tests
(`test/desktopBundle.test.ts`) pass.

## Tier 1: outline

Outline queries are ours, written for purr. There is no upstream
equivalent to copy.

1. Write `src/symbols/queries/<grammar>.scm` and register it in
   `OUTLINE_QUERIES` (`src/symbols/queries.ts`). Capture each
   definition as `@definition.<kind>` with `@name`, using the kinds
   that already exist; look at a similar language's file first.
   - Capture the full declaration, wrappers included (export,
     decorators, templates), so spans start at the first wrapper
     token.
   - Mark top-level declarations with a root-anchored `@module_scope`
     pattern.
   - Mark partial declarations (destructuring elements, one name of
     a multi-name declaration) with `@partial`.
   - Capture visibility, export and linkage keywords as `@modifier`.
     Never capture keywords that change meaning (`async`, `static`,
     `abstract`, `const`, `data`…): moves strip `@modifier` text
     when comparing.
   - Anchor every pattern (to the root or through fields). Unanchored
     patterns that match every expression make extraction slow.
2. Only what queries can't express goes into the language's entry in
   `OUTLINE_GRAMMAR_CONFIGS` (`src/symbols/queries.ts`). Never
   compare node types in `src/symbols/extract.ts`.
3. Bump `OUTLINE_VERSION` and its source hash.

Tests:

- add the language to the per-grammar table in
  `test/outlineExtract.test.ts`: typical top-level declarations must
  come out `moduleScope: true` and `standalone: true` with the right
  span, and nested or partial ones must not;
- add a fixture for it to the golden corpus
  (`test/fixtures/outlineGolden/`).

Done when: both pass, labels read well on a real diff in the
language, and extraction time on a large file is in line with
similar languages.

## Tier 2: proven definition peek

Without this tier, peek still works by name matching. This tier adds
answers that are proven: "this is exactly the declaration". A wrong
proven answer is worse than a name match, so the bar is high.
Anything the engine can't prove must stay a name match.

Supported today: TS, TSX, JS and Python. Every language's peek also
falls back on name matching.

1. **Scope query.**
   - Vendor the upstream `locals.scm` byte for byte, at a pinned
     commit, under `src/symbols/queries/locals/vendor/<source>/`.
     Prefer the grammar repo's file; use nvim-treesitter's where it
     is missing or thin. Copy its licence, and record the source,
     commit and hash in `VENDOR_LOCALS_SOURCES`
     (`src/symbols/scopeTables.ts`).
   - Never edit a vendored file. Upstream patterns we can't use go in
     `DISABLED_VENDOR_PATTERNS`, each with its reason; each entry
     must match exactly once. Neovim-only directives are stripped by
     the loader.
   - Put purr's additions in the overlay,
     `src/symbols/queries/locals/<grammar>.scm`.
2. **Grammar table.** Add an entry to `SCOPE_GRAMMAR_TABLES`
   (`src/symbols/scopeTables.ts`), and add the grammar to
   `ScopeGrammarId` and `scopeGrammarForLanguage`. Fill in each
   field of `ScopeGrammarTable` from the language's rules. Fields
   that don't apply get an empty set. The important ones:
   - what creates a scope;
   - where declarations hoist;
   - what counts as a parameter or a pattern;
   - which positions are not references;
   - the receiver strategy (`this`, `self`, an explicit receiver
     parameter, or none);
   - identifiers and statements that make the whole file unprovable,
     like `eval` or a glob import.
3. **Module resolver.** If the language has imports, add a
   `LanguageModuleResolver` in `src/definition.ts` and register it in
   `MODULE_RESOLVERS_BY_LANGUAGE`. It maps an import to candidate
   files in the repo, and it must refuse anything ambiguous. Without
   a resolver, cross-file answers stay name matches.

The safety rules come from the engine and need no per-language work.
A proof needs exactly one declaration of the name in the file, at
module scope or in the resolving scope, in a file with no banned
constructs. A structural cross-check turns any gap in the scope query
into a name match.

Tests:

- write a conformance suite, `test/scopes.<language>.test.ts`, with
  60–100 cases. Cover:
  - every binding form (parameters, patterns, loops, handlers,
    comprehensions or closures);
  - shadowing, including same-scope redeclaration;
  - receivers;
  - imports and re-exports;
  - the language's dynamic escape hatches;
  - parse errors and very long lines.

  Each case states the expected binding or `unresolved`;

- extend `test/scopesGolden.test.ts` with a small frozen sample of
  real files in the language;
- `test/localsVendor.test.ts` checks the vendored file's hash.

Done when: the suites pass, and an adversarial review finds no
proven answer that is wrong. Expect several review rounds.

Effort, roughly:

| Language              | Effort         | Notes                                                                                         |
| --------------------- | -------------- | --------------------------------------------------------------------------------------------- |
| Go                    | about a day    | Simple block scopes, explicit receivers, packages map to directories                          |
| Rust                  | about two days | Rich patterns; same-scope shadowing keeps many locals as name matches; macros stay unresolved |
| Java, Kotlin, C#, PHP | about two days | Classes, overloading, packages                                                                |
| C, C++                | low value      | Preprocessor, headers, overloading and templates leave little that can be proven              |
| Ruby                  | low value      | Too dynamic                                                                                   |

## Tier 3: symbol moves

Moves need no per-language work. They read the outline. A grammar
takes part when its outline query captures any kind listed in
`SYMBOL_MOVE_CANDIDATE_KINDS` (`src/symbolMoves.ts`); the eligible
grammars are derived from `OUTLINE_QUERIES` and never listed by hand.

Moves depend on the outline being right in three places:
`@modifier` (only meaning-neutral keywords), `@module_scope` and
`@partial`. Small symbols move only when they are whole, top-level
declarations.

Tests: add one move case for the language to
`test/symbolMoves.test.ts`: a small function moved unchanged between
two files is a move, and the same function edited is not.

## Tier 4: formatting-only

The classifier is generic. A language joins by adding an entry to
`FORMATTING_GRAMMARS` (`src/highlight/formatting.ts`):

- optional separators: tokens, and the parents where they may be
  added or dropped;
- statement terminators that must match;
- reject rules for node types such as preprocessor lines;
- strict-adjacency parents, where adding or removing whitespace
  between tokens changes meaning.

Bump `FORMATTING_VERSION` and its hash.

**Before adding a language, check the grammar against the
language's real rules:**

- Do newlines or indentation carry meaning? If so the language is
  out (Python, YAML, Go, Kotlin, Ruby).
- Does the grammar accept code the compiler rejects? An example is a
  missing mandatory comma in Go.
- Does whitespace between tokens change meaning? Examples are CSS
  `calc(a+b)` and Sass `$x -$y`.

If any answer is yes and can't be expressed as table data, leave
the language out and add it to the documented exclusions in
`formatting.ts`. A wrong "formatting only" note is the failure that
matters.

Tests: in `test/formattingClassify.test.ts`, add reflows that must
classify as formatting-only and near misses that must not (a changed
token, a meaningful separator, a moved line break). Remove the
entry's separator rule and the positive cases must fail.

Done when: an adversarial review can't find a meaningful change that
is classified as formatting only.

## Tier 5: blocks

Pinned opening lines and the line down the current block need every
block of a file, `if`s and loops included, so they have queries of their
own. Showing nothing is better than showing a wrong block.

Supported today: TypeScript, TSX, JavaScript, JSX, Python and Go. A
language without a query shows neither; there is no fallback to the
outline.

1. **Query.** Write `src/blocks/queries/<grammar>.scm` and register it in
   `BLOCK_QUERIES` (`src/blocks/queries.ts`). Grammars that share node
   types can share a file.
   - `@block.<kind>` is the node the block starts at. Use the kinds of
     `BlockKind` (`packages/api-types`).
   - `@body` is the node that holds the brackets, or the body itself in
     a language without them. The engine knows `{}` and `[]`, or a body
     after a `:` or `=>`; a language that opens and closes its blocks in
     another way (`do` and `end`) needs a change to `blockOf`
     (`src/blocks/extract.ts`) first.
   - `@name` is the name of a function or method. An element has
     `@open.tag` and `@close.tag`, or `@self.tag`, in place of brackets.
   - `@else.in` is the statement whose branches an `else` is one of.
   - Of two patterns with the same body, the one that starts first wins,
     then the one written later.
   - **Don't nest one list of alternatives (`[…]`) inside another.**
     Tree-sitter then misses some matches and reports no error. Write
     the patterns out instead, and test each alternative.
2. **Exemptions.** Blocks around a parse error are dropped, and all of the
   file's when punctuation is missing, in an error or on its own, or an
   error holds a bracket without its pair or a tag: those can open or
   close a block somewhere else (`upsetsFile` and `parseDamage`,
   `src/blocks/parseErrors.ts`). When the
   grammar reports an error in code that is right, add a rule to
   `EXEMPTIONS` (`src/blocks/exemptions.ts`). It goes by node types, never
   by text, and matches that one shape only.
3. Bump `BLOCKS_VERSION` (`src/blocks/extract.ts`) if the blocks of any file
   can differ, so cached ones are not served, and set
   `BLOCKS_SOURCE_HASH`. `test/blocksVersion.test.ts` prints the new hash.

Tests:

- in `test/blocksExtract.test.ts`, every kind of block the query captures,
  with its start, end and brackets, and the look-alikes that are none;
- in `test/blocksParseErrors.test.ts`, for each exemption, the right code
  that keeps its blocks, and near misses with a real error that lose them;
- in `test/blocksDamage.test.ts`, the damage trial: add a fixture to
  `test/fixtures/blocks/` that parses cleanly and nests at least five deep,
  and an entry with the ways to break it. The trial breaks one place at a
  time and fails if any block is shown that the whole file doesn't have.

Done when: all three pass, and the line is right on a real diff in the
language.

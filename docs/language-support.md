# Adding language support

Symbol features work in tiers. Each tier adds data for one language:
query files and table entries. The engines stay language-blind, so
adding a language never means editing engine code. If you find you
need to, stop: the engine is missing a concept, and that is a design
change, not language work.

| Tier               | What the language gets                                                | Effort              |
| ------------------ | --------------------------------------------------------------------- | ------------------- |
| 0. Grammar         | Syntax highlighting                                                   | an hour             |
| 1. Outline         | Hunk labels, changed-symbols menu, expand and fold, name-matched peek | half a day          |
| 2. Proven peek     | Confident `local`/`import`/`member` answers                           | 1–2 days            |
| 3. Moves           | Symbol-level move detection                                           | free with tier 1    |
| 4. Formatting-only | The "formatting only" hunk note                                       | half a day to a day |

Tiers 2 and 4 are optional and independent of each other. Each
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

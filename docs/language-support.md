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

Supported today: TypeScript, TSX, JavaScript, JSX, Python, Go, Java,
Kotlin, C#, Swift, Ruby, Bash, SQL, Make, Dockerfile, C, C++, Rust, PHP,
blood, JSON, YAML, TOML, INI, CSS, SCSS, HTML, XML, GraphQL and
Markdown. A language without a query shows neither; there is no fallback
to the outline. `php_only`, for PHP without HTML or `<?php`, has none:
the PHP query names nodes that only the `php` grammar has, and no file
is read with `php_only`.

1. **Query.** Write `src/blocks/queries/<grammar>.scm` and register it in
   `BLOCK_QUERIES` (`src/blocks/queries.ts`). Grammars that share node
   types can share a file. The engine knows no language: what it can't
   see in the tree, a capture tells it.

   | Capture                              | What it is                                                                                                                                                                                                                                                                                                           |
   | ------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
   | `@block.<kind>`                      | The node the block starts at. The kinds are those of `BlockKind` (`packages/api-types`); which ones are pinned is in `web/src/lib/blockTable.ts`.                                                                                                                                                                    |
   | `@body`                              | What the block holds. If it starts and ends with `{}` or `[]`, those are the block's brackets and nothing else is needed. It can be the same node as `@block.<kind>`.                                                                                                                                                |
   | `@open` and `@close`                 | The tokens or tags that open and close the block, where the brackets of `@body` don't: `do` and `done`, `{` and `}` after the value of a `switch`, a start tag and an end tag.                                                                                                                                       |
   | `@open` alone                        | The block has no closer, and runs to the last code of `@body`: a `:` in Python, a key in YAML, a heading. It can also be written for a body that has brackets in some places only, as after `=>`; they win.                                                                                                          |
   | `@name`                              | The name of a function or method.                                                                                                                                                                                                                                                                                    |
   | `@else.in`                           | The statement whose branches an `else` is one of.                                                                                                                                                                                                                                                                    |
   | `@head`                              | The node the opener ends with, where that isn't the last code before `@body`: the condition before a shell's `then`. If that is a comment, it is the code before it. The block then has to have a `@close`.                                                                                                          |
   | `@until`                             | The node a block without a closer ends with, where `@body` goes on after it: the last line of a Make recipe, whose node also holds the `ifdef` after it. Where a query has several for one block, the last one counts.                                                                                               |
   | `@else.first` and `@else.end`        | Where each branch is inside the one before it (Ruby's `elsif`): the first of them, and the word that closes them all. The last branch ends there. Give that one a `@head`, or it is shown where the word is missing.                                                                                                 |
   | `@directive.<kind>`                  | A line that opens a block without a node around it and its end, such as `#if`. `@directive.<kind>.end` closes the nearest one; `@directive.else` closes it and opens the next branch. `@head` is the node the opener ends with; for a directive in an error, `@directive.head` is that of the nearest one before it. |
   | `@misread`                           | Code that the grammar took for something else, without an error: a word of a block read as a name, or conflict markers read as operators. The file then has no blocks.                                                                                                                                               |
   | `@misread.open` and `@misread.close` | The same, for the node a stray opening or closing word became. A pair of them side by side, with one parent, costs only the block they would have been.                                                                                                                                                              |
   | `@misread.unclosed`                  | The same, for a block without its closer: of the patterns that match it, none has a `@close`. It goes on a node of the pattern without one.                                                                                                                                                                          |
   | `@text`                              | A node whose inside is only text, whatever the grammar reads there: a `<textarea>`. No block starts in it.                                                                                                                                                                                                           |
   | `@section.<kind>.<rank>`             | A heading, where the grammar has no node for all that is under it. The block runs to the next heading of this rank or a lower number, or to the end of the file. `@head` is the node the opener ends with.                                                                                                           |
   | `@section.apart`                     | What has headings of its own, such as a quote or a list item: they end with it, and end none outside it.                                                                                                                                                                                                             |
   | `@section.comment`                   | Comments. A block under a heading doesn't end with those right before the next heading, which are about that one.                                                                                                                                                                                                    |
   - **Opener.** It ends at `@open`, or at the last code before `@body` if
     `@body` starts after `@open`: with `if` … `end`, the condition is part
     of the opener.
   - **Marks.** With an opening and a closing token, both are marked whole,
     on the line they start on. Without a closer there are none. Of a tag,
     `<name` is marked, and the name is the first named node in it, so no
     field is needed.
   - **An element that is one tag** has the tag as `@open` and its `/>` or
     `>` as `@close`.
   - **Branches without a node of their own**, such as the first one in
     Bash, have the whole statement as `@body`, and `@close` is the word the
     next branch starts with: `elif`, `else` or `fi`. C's `#if` is a
     `@directive.if`.
   - **Kinds the engine reads.** Most are only passed on. Only an `else` links
     back to the branches before it, and a `catch` is never one of those. A
     `case` is in doubt before an error (`inDoubtBeforeError`). Only a
     `function` and a `method` use `@name`. `@directive.else` closes a
     `@directive.if` or another `else`, and no other kind. Which kinds `#if`
     can split is under "Code across directives".
   - **Directives** are paired over the whole file, like brackets. If one is
     left over, none of them make blocks. A block without a closer ends
     before the directives after its last code, such as the `#endif` after a
     `case`, unless their `#if` is in it too.
   - **Code across directives.** What `#if` leaves out isn't there when the
     code runs, and no condition is evaluated. So an `if`, an `else`, a loop,
     a `switch`, a `case`, a `try`, a `block` or a `scope` is left out unless
     its start, the end of its opener and its last line are all in the same
     branch of the same `#if`, and an `else` that follows one left out says
     that it doesn't know what is before it. Any other block needs its opener's
     end and its last line in one branch; a `namespace` doesn't need that, for
     the `extern "C" {` around a header. If one of these starts in another
     branch than its bracket, that part may not be in the code at all. The
     block then starts after the last directive in its opener, and is left out
     if its `@name` is before that, or for one without a name, the last word of
     its node before the bracket: `struct`, `class`. A directive without its pair starts a
     branch of its own. The engine does this for all `@directive.if`, so
     capture every `#if`, `#else` and `#endif` the grammar has, silent if
     there is nothing to show.
   - **Of two patterns with the same `@body`**, the one that starts first
     wins, then the one written later. Of their `@body`, `@open`, `@close`,
     `@head` and `@name`, only the winner's count. An `@until`, an `@else.in`
     and a `@misread.unclosed` count in each. Two blocks come of one body only
     where it is a block itself, as in `() => [`: an `@open` alone before it
     makes a second one around it.
   - **A silent pattern makes no block.** `@block.<kind>.silent` wins over
     another pattern with the same `@body`, where that one's block would be
     wrong. An `else` after it doesn't say what it follows.
     `@directive.<kind>.silent` has its closer like any other, and says
     nothing worth showing: an include guard. Of two patterns for the same
     directive, the one written later wins.
   - **Two blocks never open at the same bracket**: the one that starts
     first is kept. A `case 1: {` and a pattern for bare braces make one
     block.
   - A block on one line is left out, and one with a `@body` and nothing
     between its two tokens, and two directives with nothing between them.
     An empty element, whose tags have no `@body`, is kept.
   - **Merge conflicts.** A block with its two ends in different sides of a
     conflict, or only one in it, is left out whatever the query says. That
     doesn't cover what a grammar makes of the code after a marker it reads
     as an operator or text: the query has to find those with `@misread`.
   - **Misread words.** Where a grammar reads any word as a command or a
     name, code without its `if` can parse without an error, and every block
     around it then ends at the wrong `fi` or `end`. No error means that
     `closers` are never asked, so the query has to find the stray words.
     Match only where the word can't be right: `echo done`, `range.end` and
     a method called `end` are fine. Use the pair where valid code can be
     misread too (Bash takes a `for` on the line after `a=1 b=2` for a command), and plain
     `@misread` for the words in between, such as `else`. Try it on real
     files: none should lose blocks that were right.
   - Names that must match, such as those of two tags, are compared in the
     query, with `#eq?`.
   - **Write children in the order they have in the code.** A pattern with
     `name: (_) "class"` doesn't compile when `class` comes first.
   - **Don't nest one list of alternatives (`[…]`) inside another.**
     Tree-sitter then misses some matches and reports no error. Write
     the patterns out instead, and test each alternative.
   - **Anchor what comes first** (`(element . (start_tag))`). A pattern that
     goes on looking for a later child does so in everything inside the node
     as well, and deep files then take many times as long.
   - **Two anchors that don't hold.** In `. (comment)* .` at the end of a
     pattern, the last anchor is ignored. An anchor after a token can skip
     other tokens: `"type" . (type_spec)` also matches `type (`.
   - **Let no two parts of a pattern range over the same children.** In
     `(_) @head . (comment)* . "then"`, each comment is tried as the head with
     every comment after it, and a few hundred of them take minutes. So does
     `name: (_) @name value: (_)` where a declaration can have many names:
     anchor the first one. The expression of a `#match?` must not read the same
     text twice either.

2. **Grammar data.** Add what differs from the default to `GRAMMARS`
   (`src/blocks/grammars.ts`), by node type:
   - `closers`: each bracket or word that opens something, with what closes
     it: `{ ...BRACKETS, do: "done", if: "fi" }`. An error with one and not
     the other in it can open or close a block somewhere else, so the whole
     file then has no blocks. Give each pair once: `if` and not also `then`.
     Code without an error inside one isn't counted, so a word with a second
     use (`x if y` in Ruby) does no harm there.
   - `tags`: the types of tags. An error with a tag in it rejects the file.
   - `annotations`: what can stand on lines of its own before a declaration
     and is part of its node. The block starts after it.
   - `isApart`: tells that the first part of a block's node is not of the
     block, by what comes after it. A C macro on a line of its own is read as
     the type of the function below it.
   - `heredocs`: the text of a literal that starts on the line before it, where
     the grammar puts it between other nodes as it does a comment. A block
     without a closer can end with it.
   - What a pinned opener over several lines needs to be shown as one. A space
     in place of a line break has to mean the same; the opener is cut with `…`
     before the first one where it doesn't (`src/blocks/joins.ts`, `joinTo` in
     the answer). Tokens over several lines, and a backslash or a comment that
     is all there is between two words, need no data.
     - `literals`: strings and the like that have other nodes in them. Most
       names are in the list all grammars share; write it out again only for a
       name that is something else in another grammar.
     - `lists`: what holds statements that a line break alone can end, where
       `a b` on one line isn't `a` and `b` on two. Not for a language that
       ends each with a `;`, and not for members (Kotlin's `get()` is beside
       its property in the class).
     - `afterEnd`: the words and brackets that need a line break or a `;`
       between them and a statement before them: a shell's `}` and `done`, Go's
       `case`. Not those that can follow it on its line, such as Ruby's `end`.
     - `ownLines`: what needs its line to itself wherever it is, such as `#if`.
     - `flowing`: text in which a line break is the same as a space.
   - `isMisread`: for code that parses without an error but wrongly, where the
     query can't find it with `@misread` because the nodes that show it can be
     any number of levels apart. It is given the whole tree, and the file has no
     blocks if it says so. HTML has one (`src/blocks/htmlTags.ts`), for an end
     tag after another element has ended its own.
   - `exemptions`: blocks around a parse error are dropped. When the grammar
     reports an error in code that is right, write a rule in
     `src/blocks/exemptions.ts` and list it here. It goes by node types,
     never by text, and matches that one shape only. It is asked about every
     node with an error in it, so it checks for itself whether that is an
     ERROR, a node with a part missing, like Swift's `()`, or the missing
     part, like the `;` C's grammar wants after a macro. It is asked
     before brackets and missing tokens are looked at, so a rule that
     doesn't look for those itself can let a wrong block through.
   - `alignsElse`: an `else` starts in the column of its statement, as in
     Python. One in another column doesn't say what it follows.
   - `inDoubtBeforeError`: kinds that an error right after a block puts in
     doubt though it has a closer. They are then left out. A `case` always
     is, as more statements can follow its braces, so name it again in a list
     of your own. Other kinds are in one where the grammar can take the braces
     of something else for theirs.
3. Bump `BLOCKS_VERSION` (`src/blocks/extract.ts`) if the blocks of any file
   can differ, so cached ones are not served, and set
   `BLOCKS_SOURCE_HASH`. `test/blocksVersion.test.ts` prints the new hash.

4. **The pinned line.** The web app joins the opener's lines and knows no
   language either (`web/src/lib/pinRow.ts`). Add openers over several lines to
   `OPENERS` in `test/blocksExtract.test.ts`: one that can be joined, with a
   comment in it, and one for each place where a line break counts, such as in
   a string and between two statements. Put the answers in
   `test/fixtures/openerBlocks.json`, and what each has to read in
   `web/src/lib/pinRow.test.ts`.

Tests go in `test/blocks/<family>.test.ts`, one file for each family of
languages, with `test/helpers/blocks.ts` and `test/helpers/blockDamage.ts`:

- every kind of block the query captures, with its start, end and marks, and
  the look-alikes that are none (`blocksOf`, `outlineOf`, `openerText`,
  `markedText`);
- for each exemption, the right code that keeps its blocks, and near misses
  with a real error that lose them;
- the damage trial (`testDamagedCode`): add a fixture to
  `test/fixtures/blocks/` that parses cleanly and nests at least five deep,
  and the ways to break it, the opening and closing words included. The trial
  breaks one place at a time and fails if any block is shown that the whole
  file doesn't have, also where the broken code parses without an error. An
  opener that wasn't damaged has to end where it did, and an `else` has to
  follow the same conditions or say that it doesn't know them.
  Damage whose blocks are right for the code as broken goes in
  `parsesAsOther`: more indentation, or a missing `else`. An opening or
  closing word rarely belongs there. Bare braces (`scope`) pass if they are
  a pair in the whole file, whatever they lost before them. For code that
  is right but in which the grammar reports errors, add a second fixture with
  `hasErrors`: it puts the exemptions to the same trial. The trial takes
  places spread evenly over the file, and puts conflicts there as well. Add
  a line they miss to `lines`, and damage that only makes other code there
  to `otherCode`, with a test of what comes out.
- the time it takes: `test/blocks/growth.test.ts` has every language with a
  query in it by itself. It takes the longest fixture of the language, puts many
  comments and many of each short piece of its code wherever they fit, and fails
  when matching and extraction take longer than the larger file accounts for.
  It only knows the syntax that is in the fixture, and repeats nothing longer
  than 80 characters. So give the fixture a short form of everything that can
  come many times in a row: a branch of a chain (`elif`), a `case`, a `catch`,
  a method in a class, and each statement, such as an `if`, in a function.
  Where indentation counts, put it at the start of a line. A branch that is
  nested in the one before it, or has no node, goes in the list of chains in
  that test. If it asks for a comment, add one to `COMMENTS` in
  `test/helpers/blockGrowth.ts`: only a grammar without comments has none.

The tests of TypeScript, JavaScript, Python and Go are in
`test/blocksExtract.test.ts`, `test/blocksParseErrors.test.ts` and
`test/blocksDamage.test.ts`. What the engine makes of each capture is in
`test/blocks/engine.test.ts`.

Done when: all three pass, the line is right on a real diff in the
language, and a pinned opener over several lines reads right.

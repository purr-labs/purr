# Demo scenarios

Each directory here is one demo scenario: a small repository's history, its change, and the review
around it. The demo provider (`src/providers/demo/`) finds every directory that holds a
`metadata.json` and offers one change for each on the landing page. The scenario with the lowest
`order` comes first and opens with one click. The desktop app carries this directory next to its
bundled server. `PURR_DEMO_DIR` points the provider at another directory.

Check a scenario with:

```sh
bun run demo:validate            # every scenario
bun run demo:validate typescript # one, by directory name
```

It reports every problem it finds (schema, paths, history, places), builds the history twice to
check the commits come out the same, then runs the review workflows end to end
(`test/demoWorkflows.test.ts`).

## Layout

```
demo/<scenario>/
  metadata.json                      the scenario (below)
  description.md                     the change's description, markdown
  commits/<commit>/metadata.json     { author, at, message, deletions?, rebasedAt? }
  commits/<commit>/files/<path>      every file the commit adds or modifies, whole
```

- `<scenario>` (the directory's name) is the scenario's stable, opaque id. `<commit>` ids are
  `[a-z0-9][a-z0-9_-]*`.
- A commit lists only what it changes on its parent. Files it doesn't name are inherited. Paths
  are relative, `/`-separated, with no `.`, `..` or `.git` segment. A commit must change
  something, must not write a file unchanged, and must not both write and delete a path.
- Files are text with LF line ends. `.gitattributes` pins `demo/** text eol=lf`, and the loader
  reads any CRLF as LF, so a Windows checkout makes the same commits, places and locators.
  Otherwise files are taken as written: `commits/` is excluded from the formatter and linter.
  Every file is a regular, non-executable file.
- Author emails are `<author>@demo.invalid`. The committer is the author, at `at`, in UTC.

## History

```json
"history": { "base": [...], "change": [...], "main": [...], "fixes": [...] }
```

1. `base`: `main` before the change, from an empty tree.
2. `change`: the change as first opened, on the base's tip.
3. `main`: `main` advanced past where the change started, also on the base's tip.
4. The author's push: each `change` commit reapplied on the advanced `main` (its own files and
   deletions, at its `rebasedAt` time), then the `fixes`.

The paths `main` touches and the paths the change touches must be disjoint, so reapplying the
change never drops one of main's edits. The validator enforces this. All four lists are
non-empty. `rebasedAt` is required on change commits and allowed nowhere else.

## metadata.json

| Field                          |                                                                                                                                                                                                                                                                                                                                                        |
| ------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `schema`                       | `1`                                                                                                                                                                                                                                                                                                                                                    |
| `language`                     | display name (`"TypeScript"`)                                                                                                                                                                                                                                                                                                                          |
| `order`                        | offer order; ties go by id                                                                                                                                                                                                                                                                                                                             |
| `change`                       | `{ name?, title, baseBranch, headBranch, display: { owner, repo } }`. `name` (51 characters at most, as is the id when it stands in) is the start of the change's name in its locators, which the provider versions: see [Versions and upgrades](#versions-and-upgrades). It defaults to the scenario id; TypeScript's is `sandbox`. Names are unique. |
| `people`                       | `{ author, requested? }`. The viewer is always `you`.                                                                                                                                                                                                                                                                                                  |
| `pushedAt`, `viewerReviewedAt` | ISO instants. The viewer's review of the first version (before `pushedAt`) is what "Since my review" reads from.                                                                                                                                                                                                                                       |
| `reviews`                      | `[{ id, author, state: APPROVED \| CHANGES_REQUESTED \| COMMENTED, at }]` on the first version                                                                                                                                                                                                                                                         |
| `threads`                      | `[{ id, anchor: { path, text }, resolved, comment: { id, author, at, body, reactions? } }]`, anchored at the first version's head, on a line its diff shows                                                                                                                                                                                            |
| `conversation`                 | `[{ id, author, at, body, reactions? }]`                                                                                                                                                                                                                                                                                                               |
| `artifacts`                    | `[{ id, number, name, format: markdown \| html, versions: [{ body, author, at, commit }] }]`, optional. Versions are oldest first. `commit` is an index into the change's commits (0 is the oldest), or `null` for the whole PR. An HTML body is a self-contained page.                                                                                |
| `inboxThreads`                 | ids of unresolved threads the tour asks the reviewer to work through; at least one                                                                                                                                                                                                                                                                     |
| `targets`                      | the places the tour points at (below)                                                                                                                                                                                                                                                                                                                  |
| `names`                        | language-specific words for the tour's prompts. `movedFunction` is required, `flowValue` optional.                                                                                                                                                                                                                                                     |

Seeded ids are unique and never take the form `demo-<kind>-<number>`, which the running demo hands
out.

### Anchors and targets

An anchor `{ path, text }` names the one line of `path` that contains `text`. If no line contains
it, the anchor is _missing_; if several lines do, it is _ambiguous_. Both are errors. `symbol`
must appear on that line; its column is where. `endText` must match a whole line exactly
(indentation included). The first such line at or after the anchor ends the span.

| Target           | Shape                                      | Resolved in                                                                  |
| ---------------- | ------------------------------------------ | ---------------------------------------------------------------------------- |
| `movedSource`    | `{ commit, path, text }`                   | `commit`'s tree: the function before it moved                                |
| `movedTarget`    | `{ commit, path, text, symbol, endText }`  | `commit`'s tree: the moved function                                          |
| `valueFlow`      | `{ commit, path, text, symbol }`           | a value passed into the moved function                                       |
| `behaviorChange` | `{ commit, path, text, endText }`          | the real behavior change, inside `movedTarget`'s file, unchanged by the push |
| `docs`           | `{ commit, path, text }`                   | a line of the documentation the change edits                                 |
| `dependency`     | `{ commit, path, text }`                   | the manifest line adding `purr-demo-cache`                                   |
| `fix`            | `{ path, text }`                           | the pushed head: a line the fixes change                                     |
| `definition`     | `{ commit, path, text, symbol }`, optional | a call site worth a definition peek                                          |

Apart from `movedSource` and `fix`, each target's file must read the same at its `commit` as at
the change's first head. `docs` and `dependency` must be files the change changes.

## Versions and upgrades

A scenario's change is offered as `demo:local:<name>-<version>#<n>`. `<version>` is 12 hex
characters hashed from everything the change's stored review depends on:

- the history: each commit's author, time, message and files, chain by chain;
- the review's seeds: each thread's id, anchored line, resolved state and comment id; the
  conversation's comment ids; each review's id, author, verdict and time; `viewerReviewedAt` and
  `pushedAt`;
- the viewer and the provider's stored-state version.

Nothing else counts. Comment bodies, reactions, artifacts, the title, order, targets, names and description
keep the version, as do how `metadata.json` is formatted, the commit ids and files outside
`commits/`.

When a release changes any of these (renames or moves a thread, for example), its change gets a
new name. The new one starts as
first opened, and the old one is no longer served: anything naming it, such as an old tab or a
queued write, is refused as a change that does not exist. Nothing written to the old change is
rewritten or deleted. Its state, marks, notes and drafts stay on disk under its own name, never
mixed with commits they weren't made on. A reset keeps the name and takes the next `<n>`. The
scenario's id (its directory name) stays the same throughout.

Never write a demo locator down: clients, tests and smoke runs take it from the answer of
`GET /api/launch` (`LaunchPayload.localChanges[i].ref`, matched by `scenario.id`). On the server
it is `demoChangeName(scenario)`.

## The shared fictional dependency

Every scenario carries `purr-demo-cache`, an npm package that exists only in the demo. It is
documentation tooling: a dev-only docs-preview cache run by an npm script (`npm run
docs:preview`), never a runtime dependency of the scenario's code. The change adds it at `1.0.0`
(`package.json` + `package-lock.json`). The author's push takes `1.0.1`, which fixes the
recorded, explicitly fictional advisory the demo shows. Its package facts come from the demo's
own recorded sample (`src/providers/demo/dependencySample.ts`). The demo never asks a registry.

## Generated churn

Generated files are recognised the way purr recognises any generated file (`src/generated.ts`):
`package-lock.json`, `*.generated.*`, or `linguist-generated` in `.gitattributes`. Include some so
the tour can show handwritten and generated churn apart.

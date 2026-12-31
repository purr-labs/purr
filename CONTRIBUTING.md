# Contributing to purr

Thanks for wanting to help. Two things to know before you open a pull request.

## purr is source-available, not open source

The source is published so it can be read, audited, and improved, but it is
not open source. See [LICENSE.md](./LICENSE.md). You are allowed to modify and
build purr for the purpose of preparing a contribution; you are not allowed to
redistribute it or run a modified copy for other purposes.

## Every contributor signs the CLA

Before a pull request can merge, its author must agree to the
[Contributor License Agreement](./CLA.md). Tick the box in the pull request's
description; a check records your agreement in a comment on the pull request.

Why: purr's license lets the maintainer sell or relicense it later. That is
only possible if every contribution comes with a license grant broad enough
to allow it. The CLA is that grant. You keep copyright in your work.

If you contribute on the clock for an employer, your employer needs to agree
too; see section 6 of the CLA.

## Development setup

See [docs/development.md](./docs/development.md). A fresh clone needs
`bun run build:grammars` once (Docker, or `PURR_GRAMMARS_DIR` set to an
existing build) before `bun run test`. Before pushing:

```bash
bun run test       # server + web test suites
bun run typecheck  # server, web, desktop
bun run lint       # oxlint (type-aware)
bun run fmt:check  # oxfmt
```

Performance budgets are measured in CI: a maintainer adds the `perf` label when
a pull request is ready for it.

Agent-authored changes should follow [AGENTS.md](./AGENTS.md).

## Third-party dependencies

The third-party notices that ship with purr are assembled when it is built,
from the tools that know what is in the build:

- the web UI's packages, from Vite's license output (`build.license`);
- the server bundle's packages, from Bun's build metafile;
- the syntax grammars, from their manifest (`grammars/manifest.json`)
  and bundled license files;
- the desktop app's Rust crates, from
  [cargo-about](https://github.com/EmbarkStudios/cargo-about)
  (`desktop/about.toml`, `desktop/about.hbs`);
- the bundled Bun runtime's own license.

There is no notices file to keep up to date. The desktop server build
assembles it:

```bash
bun run build:web && bun run build:desktop:server
# writes dist/notices/THIRD_PARTY_NOTICES.md
```

Assembling fails on a license purr does not accept. The JavaScript and grammar
checks run in every build; the Rust check runs wherever cargo-about is
installed, which release builds (`bun run release:*` and the release
workflow) and the Licenses workflow (`.github/workflows/licenses.yml`) require
and other builds do not.
Permissive licenses can be accepted, and MPL and LGPL for unmodified
third-party components. Anything else, including GPL and AGPL, fails,
because it would conflict with purr's proprietary distribution. The accepted
lists are `ACCEPTED_JS_LICENSES` and `ACCEPTED_GRAMMAR_LICENSES` in
`scripts/build-desktop-sidecar.ts` (exact license strings) and `accepted` in
`desktop/about.toml`; adding to any of them is a decision, not a fix.

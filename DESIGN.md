---
name: purr
description: Lightning-fast commit-by-commit GitHub pull request review client
colors:
  primary-indigo: "#4e58be"
  primary-foreground: "#ffffff"
  accent-interactive: "#3b47c9"
  accent-foreground: "#ffffff"
  verdict-green: "#15672d"
  verdict-foreground: "#ffffff"
  signal-danger: "#ae1d27"
  signal-warning: "#7b5100"
  signal-merged: "#6d33d1"
  canvas-base: "#fbfcfe"
  canvas-sunken: "#f1f3f9"
  canvas-raised: "#ffffff"
  ink-primary: "#181b22"
  ink-muted: "#4c5361"
  border-standard: "#d2d7e3"
  border-muted: "#e5e8f1"
typography:
  title:
    fontFamily: "-apple-system, BlinkMacSystemFont, 'SF Pro Text', 'Helvetica Neue', sans-serif"
    fontSize: "13px"
    fontWeight: 590
    lineHeight: 1.4
  body:
    fontFamily: "-apple-system, BlinkMacSystemFont, 'SF Pro Text', 'Helvetica Neue', sans-serif"
    fontSize: "13px"
    fontWeight: 400
    lineHeight: 1.45
  caption:
    fontFamily: "-apple-system, BlinkMacSystemFont, 'SF Pro Text', 'Helvetica Neue', sans-serif"
    fontSize: "12px"
    fontWeight: 510
    lineHeight: 1.4
  label:
    fontFamily: "-apple-system, BlinkMacSystemFont, 'SF Pro Text', 'Helvetica Neue', sans-serif"
    fontSize: "11px"
    fontWeight: 590
    lineHeight: 1.35
  code:
    fontFamily: "ui-monospace, SFMono-Regular, 'SF Mono', Menlo, monospace"
    fontSize: "12px"
    fontWeight: 400
    lineHeight: "20px"
rounded:
  sm: "5px"
  control: "6px"
  md: "7px"
  card: "8px"
  lg: "10px"
  pill: "999px"
spacing:
  space-1: "2px"
  space-2: "4px"
  space-3: "6px"
  space-4: "8px"
  space-5: "12px"
  space-6: "16px"
components:
  button-primary:
    backgroundColor: "{colors.primary-indigo}"
    textColor: "{colors.primary-foreground}"
    typography: "{typography.body}"
    rounded: "{rounded.control}"
    padding: "5px 12px"
  button-verdict:
    backgroundColor: "{colors.verdict-green}"
    textColor: "{colors.verdict-foreground}"
    typography: "{typography.body}"
    rounded: "{rounded.control}"
    padding: "5px 12px"
  button-secondary:
    backgroundColor: "{colors.canvas-sunken}"
    textColor: "{colors.ink-primary}"
    typography: "{typography.body}"
    rounded: "{rounded.control}"
    padding: "5px 12px"
  button-ghost:
    backgroundColor: "transparent"
    textColor: "{colors.ink-muted}"
    typography: "{typography.caption}"
    rounded: "{rounded.control}"
    padding: "5px 8px"
  segmented-item-active:
    backgroundColor: "{colors.canvas-raised}"
    textColor: "{colors.ink-primary}"
    typography: "{typography.caption}"
    rounded: "{rounded.control}"
    padding: "0 7px"
    height: "22px"
  chip-status:
    backgroundColor: "{colors.canvas-sunken}"
    textColor: "{colors.ink-muted}"
    typography: "{typography.label}"
    rounded: "{rounded.pill}"
    padding: "0 7px"
    height: "18px"
---

# Design System: purr

## Overview

**Creative North Star: "The Precision Loupe"**

purr is a high-velocity optical instrument for reading code diffs across commits. When an engineer opens a 200-file, 30,000-line pull request, every pixel of application chrome competes with eight syntax highlighting roles, intraline diff emphasis, blame heat, and review coverage marks. Accordingly, purr's interface recedes into calm, macOS-native architectural framing—hairline dividers, sunken source lists, quiet translucent controls, and crisp tabular counters—so the diff canvas commands undivided attention at 60/120fps.

Purr ships 17 theme families with two color-vision settings each. Purr Dark and Purr Light are the defaults. Every palette uses the same layout, hierarchy and review cues.

**Key Characteristics:**

- **Theme families** share contrast targets while retaining their own canvas, controls and syntax hues. Purr Light and Purr Dark use indigo primary buttons. The GitHub themes use green primary buttons and blue gutter pins inspired by Primer. GitHub Dark uses dark ink on its bright buttons. Community palettes use their accent for primary actions. Keep their characteristic foreground and syntax colors wherever they meet the contrast targets. Preserve intentional color reuse across roles. The colorblind setting uses a separate syntax palette.
- **Single interactive voice (`--primary`) + gated Merge verdict (`--green`):** Ordinary primary UI actions speak `--primary`; `--green` means GitHub truth and the irreversible Merge gate.
- **Native macOS workbench density:** Compact fixed typography (11px–13px), sunken navigator rails, raised segmented thumbs, and full keyboard reachability.
- **Zero-drift 120fps discipline:** Fixed 20px diff row geometry, CSS containment on file sections, and zero React state commits during continuous resize or scroll gestures.

## Colors

purr uses a restrained semantic token architecture resolved before first paint via `data-theme`, `data-theme-family`, and `data-color-vision` attributes on `<html>`, with translucent control fills and diff washes derived dynamically through `color-mix(in srgb, ...)`.

Mode defaults live in `web/src/styles/tokens.css` and each family's values in `web/src/styles/families.css`; the frontmatter colors are the default `purr-light` family's.

### Primary

- **Purr Indigo Primary** (`--primary` / `--primary-fg` — `#5762c8` in `purr-dark`, `#4e58be` in `purr-light`, crisp `#ffffff` ink): Powers every interactive call-to-action button (`Review` in the top toolbar, `Comment`, `Reply`, `Save`, `Sign in`) and diff-gutter `+` pins on Purr defaults; resolves to GitHub's native `--green` on `github-light` / `github-dark` and to `--accent` on community palettes.
- **Interactive accent** (`--accent`, `--accent-fg`) identifies links, mentions, focus rings, active tabs and search matches. Purr Dark uses `#97a0f7` and Purr Light uses `#3b47c9`.

### Secondary

- **Verdict and status** (`--green`, `--green-fg`) show open PRs, passing checks, progress and the Merge action. The colorblind setting switches status and diff cues to blue and orange. Named session group colors stay fixed.

### Tertiary

- **Danger and deletions** (`--red`, `--red-fg`) cover closed PRs, failed checks, destructive actions and admin warnings. Diff fills use separate tint tokens so adjusting status text leaves the code canvas stable.
- **Caution & Pending Sync** (`--yellow`): Offline outbox indicators, stale comparison notices, warning merge strips, and word-occurrence highlights.
- **Merged State** (`--purple`): GitHub's canonical "done" hue for merged PR state chips and indicators.

### Neutral

- **Diff canvas** (`--bg`) is the reading surface. All 34 combinations target at least 4.5:1 for text and syntax on context, added and removed lines, changed words, search results and occurrences. A solid underline marks search matches and a dotted underline marks symbol occurrences. The active search result uses plain text and an outline. Colorblind mode also distinguishes keywords and tags by weight and types by italics outside Markdown fences.
- **Moved blocks** are framed at both ends with a thin (1px) full-`--accent` line; hovering one end thickens both to 2px. The frame never changes row height or row colours.
- **Move arrows** run in a 16px lane between the diff sides (between the gutters and the code in unified), in the same `--accent`, from one end of a same-file move to the other; at full accent strength and 2px at rest (frames are 1px until hovered); up to three lanes, and an arrow appears only when both ends are in the same file and visible, so any other move relies on its banner (which always has Compare). Two ends split view pairs on one row get a straight arrow across the lane. Only an arrow's turns (its ends) are clickable, jumping to the other end, and only on their drawn strokes, so a turn's empty corner never covers another arrow; a straight arrow is not clickable (both ends are side by side), and copies leaving their source the same way share one turn that jumps to the nearest copy. The arrow never draws over a row's content: hunk headers and annotation rows break it, and in unified so do comment and banner rows (the line stops at the row and resumes below it). In split, comment and banner rows keep a lane cell between their halves, so the arrow runs past them in the lane beside them. Everything an arrow draws stays inside the lane, which nothing overlaps (the split resize handle sits just left of it). The lane is in every two-sided diff, so arrows never change a row height or column width.
- **Sunken Rail** (`--bg-sunken`): Receding structural ground for the left Navigator, Inspector backdrop, tab strip well, and hunk headers.
- **Raised Surface** (`--bg-raised` / `--control-raised`): Floating sheets, popovers, hovercards, composer cards, and active segmented thumbs (`--control-raised` uses a 16% light mix in dark mode for crisp lift above `--control-bg` tracks).
- **Primary and muted ink** (`--text`, `--text-muted`) must stay legible when selected rows and hover fills overlap. Mix colored badge fills against the canvas to keep their contrast predictable.

### Named Rules

**The Single Interactive Voice Rule.** Every UI submit and primary action (`Review`, `Comment`, `Reply`, `Save`) uses `--primary` with `--primary-fg` (Purr Indigo on Purr defaults), and always-mounted empty secondary composers stay quiet (`--control-bg`) until the user enters text.

**The Verdict Gate Rule.** `--green` as a solid control fill is reserved exclusively for the gated Merge action (`<Button variant="verdict">` + `MergeBox`'s joined method caret), while checkboxes and line review marks wear Purr Indigo (`--comment-pin-bg`). This preserves GitHub's "go live" muscle memory while keeping everyday review actions unified and immune to colorblind diff-hue remapping.

**The Quiet Toggle Rule.** Binary toggles (`Wrap`, `Whitespace`, `Hide reviewed`, panel switches) never fill with solid `--accent` when pressed. Active toggles step quietly onto `--control-bg` with `--hairline` framing and `--text` ink so only true primary actions carry saturated fill.

## Typography

**Body & UI Font:** System UI Sans (`-apple-system, BlinkMacSystemFont, "SF Pro Text", "Helvetica Neue", sans-serif`)
**Code & Data Font:** System Monospace (`ui-monospace, SFMono-Regular, "SF Mono", Menlo, monospace`)

**Character:** Unadorned native desktop clarity—tight macOS optical weights (510 medium, 590 semibold) handle dense chrome effortlessly, while crisp 12px monospace holds fixed 20px vertical rhythm across tens of thousands of diff lines.

### Hierarchy

- **Heading** (600 weight, 16px): the title of a walkthrough's part and of its stop, the only words meant to be read before the diff.
- **Title** (590 weight, 13px, 1.4 line-height): PR capsule title, sheet headers, and modal titles.
- **Body** (400 weight, 13px, 1.45 line-height): Markdown prose in PR descriptions, review threads, and primary list labels (65–75ch comfortable measure in prose cards).
- **Caption** (510 weight, 12px, 1.4 line-height): Toolbar controls, segmented items, buttons, file breadcrumbs, and secondary metadata.
- **Label** (590 weight, 11px, 1.35 line-height): Sentence-case navigator section headers (`Scopes`, `Commits`, `Files`), status chips, and keyboard shortcut hints.
- **Code** (400 weight, 12px, 20px exact line-height): Unified and split diff tables, hunk headers, commit SHAs, and fenced code blocks.

### Named Rules

**The Tabular Measurement Rule.** Every line number, diff churn counter (`+19 −5`), CI check ratio, and reviewed-file tally must set `font-variant-numeric: tabular-nums` so columns never jitter as counts change.

**The No-Kicker Rule.** Navigator, sheet, menu, and form section labels (`Scopes`, `Commits`, `Files`, Settings and Help headings) use calm sentence case—never tracked-out uppercase kickers above lists or headings (compact inline status micro-badges such as `AUTHOR` or `MOVED` are the sole uppercase exception).

## Layout

purr uses a fixed-viewport, non-scrolling outer desktop frame (`100vh`, `overflow-x: clip`) divided into a unified top toolbar (`Toolbar`, `44px` in browser / `52px` unified-toolbar height on macOS desktop), a `30px` multi-PR document tab strip, and a resizable three-column flex/dock workspace:

1. **Left Navigator (`260px` default, `col-resize`):** Split vertically between an upper `Scopes + Commits` rail and a lower `Files` source list, separated by a fixed compact filter bar and pinned bottom search foot.
2. **Center Diff Dock (`flex: 1`, `min-width: 0`):** Sticky `37px` file/jump bar and `28px` hunk headers above plain (`≤ 5,000` lines) or `IntersectionObserver`-chunked (`> 800` lines) diff tables isolated with `contain: layout paint`.
3. **Right Inspector (optional, `col-resize`):** Houses Conversation, Review Inbox, Notes, and (once AI is set up, or while the PR has saved questions) Ask AI tabs, with the sticky Merge Box anchored at the bottom of the Conversation scroller.

Spacing follows a tight 2px-base ladder (`2px`, `4px`, `6px`, `8px`, `12px`, `16px`). Continuous pane and split-diff resize gestures update CSS custom properties on `requestAnimationFrame` and commit React state only on `pointerup`.

## Elevation & Depth

purr conveys hierarchy primarily through **tonal surface layering** (`--bg-sunken` sidebars receding behind the flat `--bg` diff canvas, with `--bg-raised` reserved for composers and overlays) and uniform `1px solid var(--hairline)` structural seams. Shadows are never used on static cards inside panes; they appear strictly to signal tactile lift on active segmented thumbs, primary CTAs, and portaled overlays.

### Shadow Vocabulary

- **Primary Button Bevel** (`var(--shadow-tb-primary)` — `inset 0 0 0 0.5px rgba(0, 0, 0, 0.12), 0 0.5px 1px rgba(0, 0, 0, 0.18)`): Subtle tactile crispness on `--accent` primary CTAs and `--green` Merge verdict buttons.
- **Segmented Active Thumb** (`var(--shadow-seg-active)` — `0 0.5px 2px rgba(0, 0, 0, 0.18), 0 0 0 0.5px var(--hairline-soft)`): Lifts the selected pill inside a `--control-bg` segmented track.
- **Popover & Sheet Float** (`var(--shadow-pop)` — `0 10px 40px rgba(0, 0, 0, 0.28), 0 0 0 0.5px rgba(0, 0, 0, 0.18)`): Separates portaled menus, blame popovers, hovercards, and toolbar-dropped sheets from the workspace beneath.

### Named Rules

**The Declare-Once Rule.** Separate adjacent panes and inline cards with `1px solid var(--hairline)` alone, and separate floating overlays with `--shadow-pop`. Never combine heavy `1px solid var(--border)` strokes with wide drop shadows on in-flow containers.

## Shapes

Corner geometry stays crisp and compact so dense toolbars and code tables align cleanly without bubbly waste:

- **Small (`5px`, `--r-sm`):** Compact source-list rows, compact segment items, keyboard caps, and inline badges.
- **Control (`6px`, `--r-control`):** Canonical button, input, textarea, and toggle radius.
- **Medium (`7px`, `--r-md`):** Top toolbar buttons, PR capsule, and segmented control tracks.
- **Card (`8px`, `--r-card`):** Inline review thread cards, composer containers, and merge status boxes.
- **Large (`10px`, `--r-lg`):** Modal sheets, blame popovers, and rich hovercards.
- **Pill (`999px`):** Reserved strictly for `18px`-tall status chips (`open`, `Approved`) and numeric count badges—never for segmented controls or standard buttons.

## Components

### Buttons

All buttons share a single crisp silhouette (`6px` `--r-control` radius in forms/panes and `7px` `--r-md` in the `28px` top toolbar, `510`/`590` weight, `aria-busy` single-flight progressive spinner support) via `@/ui` `<Button>` and `<IconButton>` (backed by `buttonRecipe` in `panda.config.ts`).

- **Primary (`<Button variant="primary">`):** `--primary` background, `--primary-fg` text, `--shadow-tb-primary` bevel, shifting away from `--primary-fg` on hover via `--primary-hover-bg`. Used for `Review` and active composer submits (`Comment`, `Reply`, `Save`, `Sign in`).
- **Verdict (`<Button variant="verdict">`):** `--green` background, `--green-fg` text, `--shadow-tb-primary`, shifting away from `--green-fg` on hover via `--verdict-hover-bg`. Used exclusively for the two-step Merge split button and Confirm gate in `MergeBox`.
- **Secondary (`<Button>` / `variant="default"`):** `--bg-sunken` background with `1px solid var(--border)` (`--text-muted` border on hover), or `variant="quiet"` (`--control-bg`) in idle secondary composers.
- **Ghost & Quiet (`<Button variant="ghost">`, `<IconButton variant="ghost">`):** Transparent at rest with `--text-muted` ink, stepping onto `--control-bg` and `--text` on hover. Used for toolbar icons, `Cancel`, and Markdown formatting actions.
- **Danger (`<Button variant="danger">`):** Transparent with `1px solid var(--red)` and `--red` text at rest; fills solid `--red` with `--red-fg` on hover/focus.

### Segmented Controls & Toggles

One universal pick-one control across the entire application—never mismatched pill groups or solid-blue tabs.

- **Segmented (`<Segmented>` from `@/ui`):** `--control-bg` recessed track (`--r-md` `7px` outer radius, `1px` padding) holding transparent buttons that lift onto `--control-raised` with `--shadow-seg-active` and `--w-medium` when `aria-pressed="true"` / `aria-checked="true"`.
- **Binary Toggle (`<Toggle>` from `@/ui`):** Quiet button that adopts `--control-bg` fill, `--hairline` border, and `--text` ink when `aria-pressed="true"`.

### Chips & Badges

- **Style (`<Chip>` / `<Badge>` from `@/ui`):** `18px` height, `999px` pill radius, `11px` font, `0 7px` padding, borderless `--control-bg` neutral default on `<Chip>`.
- **State (`<Badge tone="success" | "done" | "danger" | "warning">`):** Semantic PR states mix `--green` (open), `--purple` (merged), `--red` (closed), or `--yellow` (draft/warning) into `transparent` with matching semantic text.

### Inputs & Composers

- **Style (`<TextInput>` / `<MarkdownEditor>`):** `--bg` field surface inside `--r-control` (`6px`) `1px solid var(--border-muted)` stroke; focus-visible adds a `3px` outer ring of `color-mix(in srgb, var(--accent) 40%, transparent)`.
- **Composer Discipline:** `Write | Preview` (`<Segmented size="mini">`) sits left and ghost formatting icons sit right on one wrapping header row. Always-mounted secondary composers (`ConversationReply`) keep their submit button quiet while `:placeholder-shown` / `data-empty="true"` holds, promoting to `--primary` as soon as a draft is typed.

### Picture Marks

- **Parts of a picture (`<PictureButton>` / `<PictureText>` from `@/ui`):** What opens code is a button with a border, what does not is flat. A state (`here`, `inFile`, `done`) never changes the size: what it adds is drawn over the upper edge, or the lower one (`flagAt`) where that would hide the tip of an arrow. Good and bad are a sign and a tint, what is outside the repository has a dashed border. Where a part stands and how large it is belongs to the drawing around it.

### Navigation

- **Source List (`[data-sb-row]` in `FilePane` / `CommitRail`):** `26px` single-line / `40px` two-line rows on `--bg-sunken`, `--r-sm` (`5px`) radius, zero transition latency (`transition: "[none]"`). Selected rows take `--selection-quiet` when unfocused and solid `--accent` (`--accent-fg`) when `[data-sidebar]:focus-within` holds keyboard focus.
- **Document Tabs (`[data-dock-tab]` in `PrDock`):** `30px` strip on `--bg-sunken`; the active PR tab steps onto `--bg` with a crisp `2px` `--accent` top edge (`inset 0 2px 0 var(--accent)`).

### PR Capsule & Blob Review Marks

- **PR Capsule (`[data-capsule]` in `Toolbar`):** Centered in the top toolbar, pairing the semantic PR state `<Badge>`, monospace `owner/repo#number`, truncated bold title, CI rollup, and tabular review progress behind container-query responsive collapsing.
- **Blob Review Marks:** Tri-state file checkboxes (unreviewed, partial, reviewed at head blob) and gutter mark pills that persist across commits whenever a file's git blob OID is unchanged.

## Do's and Don'ts

### Do:

- **Do** compose UI from sealed `@/ui` primitives (`web/src/ui/index.ts`, visual matrix at `/#__ui-gallery`) and route every theme-dependent token through `web/src/styles/tokens.css` + `panda.config.ts` (`bun run codegen`) so all 15 theme families and both color-vision modes stay contrast-pinned (`web/src/styles.test.ts`).
- **Do** use `--primary` (`<Button variant="primary">`) for primary UI actions (`--accent` for links/focus) and reserve `--green` button fills (`<Button variant="verdict">`) on Purr themes strictly for the Merge verdict gate.
- **Do** reuse the single raised-thumb `<Segmented>` primitive for every mutually exclusive view/mode switch (`Unified|Split`, `Flat|Tree`, `Write|Preview`, `3|12|Full`, Settings toggles).
- **Do** keep zero-diff surfaces (Landing, PR Finder, Session Ledger) expressive through crisp typography, keyboard caps (`<Kbd>`), and `--accent` focus choreography rather than inventing theme-breaking hard-coded colors.

### Don't:

- **Don't** create `*.module.css` files, use `!important`, override atomic Panda classes via `cx(base, override)` (add `cva`/`sva` variants instead), or write raw hex / `rgb()` / `hsl()` literals outside `tokens.css` and `families.css` (enforced by `oxlint` and `web/src/styleDiscipline.test.ts`).
- **Don't** fill pressed binary toggles (`<Toggle pressed>`) with solid `--accent` or style segmented controls as `999px` bordered pills.
- **Don't** use ALL-CAPS tracked-out kickers/eyebrows above sidebar groups or headings.
- **Don't** attach CSS transitions to list rows, diff rows, or keyboard selection highlights (`transition: "[none]"` keeps `j`/`k` and arrow stepping instant).

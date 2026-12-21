# Reviewing moved code

Purr detects code blocks that moved within a file or between files in the current
review scope. Move markers appear in both unified and split diffs, including
folder view. Detection considers all eligible changed files, even when a file is
filtered out, reviewed, collapsed, or outside the viewport.

## Seeing moves in the diff

Each end of a move is framed with a thin line in the full accent colour, in split,
unified and folder view. The frame is drawn without changing row height, so nothing
shifts when it appears. Hover either end and both ends' frames thicken, so you can
tell which two blocks belong together. Row colours are unchanged. **Compare** is still how you
compare a move and mark it reviewed.

A narrow lane column sits between the two sides in split view, and between the line
numbers and the code in unified view. It is present in every file changed on both
sides (not in wholly added or deleted files, nor in the short diff excerpts shown in
the inbox and threads), so nothing shifts when moves arrive.

- **Arrows:** when both ends of a move are in the same file, a right-angled arrow
  runs in the lane from the middle of the source block to the middle of the target
  block. It passes under hunk headers, which stay on top while they stick to the
  top of the view. In unified view it also passes under comments, banners and CI
  annotations, so it never crosses their text: the line stops at the top of such a
  row and resumes below it. In split view it runs past them in the lane beside them
  (comment and banner rows keep the lane between their halves; a CI annotation,
  which spans both sides, draws the line over itself). When split
  view shows the two ends side by side on one row (two functions that swapped
  places, for example), the arrow runs straight across the lane on that row.
- **Overlap:** up to 3 arrows run side by side. A move that does not fit gets no arrow;
  its frames and banners (with **Compare**) are still there.
- **Only when both ends are visible:** an arrow appears only when both ends are in the
  same file and in the loaded rows. Other moves (another file, or an end outside the
  loaded part of the diff) rely on their banner, which names and links the other end
  and has **Compare**, like every banner.
- **Copies:** code copied to several places in the file branches from its source to
  each copy, and each branch's ends jump along that branch. Copies on the same side of
  the source (all below it, or all above) leave it through one shared turn, which jumps
  to the nearest copy: one turn cannot go to several places. Each copy's own turn jumps
  back to the source.
- **Jumping:** click an arrow's turn at either end to go to the other end. Only the
  turns are clickable. The line between them takes no clicks: where it runs over a
  split CI annotation, the annotation's buttons and links keep working, even right
  under the line. A straight arrow
  is not clickable: both its ends are already side by side.
- **Hover:** hovering a move's frame or its arrow brightens both ends' frames and dims
  other moves' arrows (arrows are always full strength at rest). Where the arrow
  runs over a split CI annotation, that row's own content takes the pointer instead.

## Compare a move

Choose **Compare** on a **Moved to** or **Moved from** marker. The dialog shows the
original block on the left and its destination on the right, with real file paths
and line numbers. **Moved unchanged** means the text matches exactly.
**Moved with changes** includes edits or indentation changes; the comparison
highlights those differences with intra-line emphasis.

**Go to source** and **Go to destination** open the corresponding location in the
ordinary diff. Use that location to comment. Close the dialog or press Escape to
return focus to Compare without losing your review position. The code displayed in
Compare is strictly read-only and non-editable.

## Surrounding context expansion

The Compare dialog supports expanding contextual reference lines around both move endpoints:

- **Context controls:** Choose **Move only**, **3 lines**, or **12 lines** (or use **+** / **-** for bounded adjustment) in the dialog toolbar. Defaults to Move only.
- **Endpoint alignment:** Leading reference lines are bottom-aligned and trailing lines are top-aligned to seamlessly meet the moved block. If an endpoint reaches the beginning (BOF) or end of file (EOF), spacer rows preserve alignment.
- **Neutral reference lines:** Surrounding context rows render in neutral styling with real line numbers.
- **Moved block framing:** The compared move is framed as a single unified unit with an accent-colored (`var(--accent)`) outline and unambiguous "Moved block" / "End of moved block" boundary headers, cleanly distinguishing the active move from surrounding reference lines. Aligned spacers inside the move stay within the frame while context spacers remain outside.
- **Mark boundary protection:** Contextual reference lines cannot be marked reviewed. "Mark both sides reviewed" and shift-click gestures remain strictly constrained to the original move ranges.
- **Scroll stability:** Expanding context above the moved block preserves visible code position without scroll drift.

## Partially moved lines

A move does not always begin and end on a line boundary. When a statement is split
apart — for example an array literal lifted out of `const arr = [...].map(fn)` into its
own module — the first and last lines of the block carry both moved code and code that
stayed behind.

Purr records those boundaries as columns (`startColumn` / `endColumn` on each endpoint,
omitted when the whole line moved), so the comparison outlines the exact characters that
moved and leaves the surviving text de-emphasized outside the outline. The two endpoints
can disagree: extracting `const config = initializeApp({` into a standalone
`initializeApp({` gives the source a column and the destination none, because the
destination line moved in its entirety.

A partially moved line is **excluded from review marks** on both sides, and from the
coverage totals. A line mark covers a whole line, so marking one would silently claim
the surviving code too. Review those leftover fragments in the ordinary file diff; the
move can still reach a fully reviewed state from its whole-line content alone.

## Marking moves as reviewed

The Compare dialog integrates with Purr's sub-file review marks (#155), allowing
reviewers to record review progress directly within the move comparison:

- **Mark both sides reviewed:** A tri-state checkbox in the comparison header toggles
  both endpoints atomically.
  - **Checked:** Every changed line across both source (deletion) and target (addition)
    is covered.
  - **Indeterminate (dash):** Partial coverage—some lines are covered, or only one side
    has been reviewed. Clicking it completes coverage for both sides.
  - **Unchecked:** Neither endpoint is covered. Clicking it marks both sides reviewed.
- **Independent per-line marking:** Each gutter row carries an individual checkmark
  button (`Mark line reviewed` / `Unmark line reviewed`). Marking lines on the source
  (LEFT) or destination (RIGHT) operates independently and does not force-mirror to the
  opposing side, making it easy to review partial or edited moves where only one side
  requires closer scrutiny.
- **Shift-click range marking:** Clicking a gutter line number establishes an anchor;
  Shift-clicking another line number on the same side marks or unmarks the inclusive
  range `[anchor, line]` in one action.
- **Persistent coverage via durable marks:** Marks are keyed to git blob pairs and line
  intervals, persisting across rebases, branch rewrites, and file renames. Covered lines
  roll up into file-level progress bars and the tri-state file tree checkbox.
- **Reviewed indicator on the move marker:** The marker banner in the diff carries a
  chip showing whether the move has already been reviewed, from the perspective of the
  end you are looking at: `Reviewed` (both ends), `Other side reviewed`, `This side
  reviewed`, or `Partly reviewed`. Nothing is shown when no line of the move is covered,
  to keep the banner quiet. The chip's tooltip carries the counts, e.g. "0 of 4 moved
  lines reviewed here, 4 of 4 at the destination". `Other side reviewed` is the signal
  that you already reviewed this code from its other end and can skip it.
- **Revision safeguards:** Batch mark operations pin the expected base and head commit
  OIDs (`expectedBase`, `expectedHead`). If the PR head moves or a refresh occurs while
  Compare is open, stale mark attempts fail cleanly with an error banner rather than
  applying coverage to drifted lines.

## Scope matters

- **All changes:** PR base to head.
- **One commit:** its parent to that commit.
- **Selected commit range:** before the first selected commit to the last.
- **Since review:** the review anchor to head.

A deletion in one commit and insertion in a later commit form a detectable move
when the selected scope includes both. Neither commit alone has both endpoints.
Changing scope or refreshing the PR invalidates comparisons from older revisions.

## Detection limits

Matching is text-based and conservative. Small boilerplate and ambiguous duplicate
matches remain ordinary diffs. Copies whose source is retained are not moves.
Whole-file rename-only changes use Git's normal rename display. Purr does not
infer semantic equivalence or track a block's historical provenance.

Analysis follows the active whitespace mode (`shown` vs. `hidden`, preserving
significant indentation in languages such as Python and YAML), runs outside the
server's main request loop, and is cached by repository, immutable revision
pair, and whitespace mode. Large or binary inputs can be skipped; partial
analysis and failures are shown explicitly. The ordinary diff remains available.

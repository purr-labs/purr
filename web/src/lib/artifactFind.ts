// Find in the open artifact: `paneFind.ts` over what its reader shows, and going from a search
// result to its match there. A result names its place by its line of the source; the content the
// reader shows finds that place in itself (`markdownPlace.ts`, `sourcePlace`).
import { splitLines } from "@purr/search-query";

import type { DiscussionTarget } from "./discussionSearch.ts";
import {
  createPaneFind,
  displayedBlocks,
  type DisplayedBlock,
  type Landing,
  type PaneFind,
} from "./paneFind.ts";

/** Where a search matched in an artifact's source. */
export interface ArtifactPlace {
  /** From 1. */
  readonly line: number;
  /** The line, or the part of it around the match, which `start` and `end` index. */
  readonly text: string;
  readonly start: number;
  readonly end: number;
}

export const artifactPlaceOf = ({
  line,
  context,
}: Extract<DiscussionTarget, { kind: "artifact" }>): ArtifactPlace => ({
  line,
  text: context.lines[line - context.from] ?? "",
  start: context.match.start,
  end: context.match.end,
});

/**
 * Where `place`'s match starts in its line. Search takes a line's first match, so the first place
 * its excerpt fits is the one. The line's start when it doesn't fit.
 */
const columnOf = (line: string, { text, start }: ArtifactPlace): number => {
  const at = line.indexOf(text);
  return at === -1 ? 0 : at + start;
};

/** The part of `source` that `place` matched, as offsets into it. */
export const spanInSource = (
  source: string,
  place: ArtifactPlace,
): { readonly start: number; readonly end: number } => {
  let from = 0;
  for (let line = 1; line < place.line; line++) {
    const end = source.indexOf("\n", from);
    if (end === -1) break;
    from = end + 1;
  }
  const end = source.indexOf("\n", from);
  const start = from + columnOf(source.slice(from, end === -1 ? undefined : end), place);
  return { start, end: start + place.end - place.start };
};

/** The lines of an artifact as displayed, each a block, since search reads its source by line. */
export const artifactBlocks = (root: Element): DisplayedBlock[] =>
  displayedBlocks(root, "artifact", { byLine: true });

/** `place` where the source itself is shown, a block for each line that isn't blank. */
export const sourcePlace = (
  source: string,
  place: ArtifactPlace,
  blocks: readonly DisplayedBlock[],
): Landing | null => {
  const lines = splitLines(source);
  const above = lines.slice(0, place.line - 1).filter((line) => line.trim() !== "").length;
  const at = Math.min(above, blocks.length - 1);
  const block = blocks[at];
  if (!block) return null;
  const start = columnOf(block.text, place);
  return {
    match: block.text === lines[place.line - 1] ? { block: at, start } : null,
    origin: block.range({ start: Math.min(start, block.text.length - 1), end: block.text.length }),
    around: () => block.range({ start: 0, end: block.text.length }),
    item: null,
  };
};

/** The open artifact's find: there is one reader. Its content is named by its fingerprint. */
export const artifactFind: PaneFind<ArtifactPlace> = createPaneFind<ArtifactPlace>({
  blocks: artifactBlocks,
  touches: () => true,
  opensOnOthers: true,
});

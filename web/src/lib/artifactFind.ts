// Find in the open artifact: `paneFind.ts` over what its reader shows, and going from a search
// result to its match there. A result names its place by its line of the source; the content the
// reader shows finds that place in itself (`markdownPlace.ts`, `sourcePlace`).
import { splitLines, type MatchSpan } from "@purr/search-query";

import type { DiscussionTarget } from "./discussionSearch.ts";
import {
  createPaneFind,
  displayedBlocks,
  type DisplayedBlock,
  type Landing,
  type PaneFind,
} from "./paneFind.ts";

/** Where a search matched in an artifact's source: a line, from 1, and the match in that line. */
export interface ArtifactPlace extends MatchSpan {
  readonly line: number;
}

export const artifactPlaceOf = ({
  line,
  span,
}: Extract<DiscussionTarget, { kind: "artifact" }>): ArtifactPlace => ({ line, ...span });

/** The part of `source` that `place` matched, as offsets into it. */
export const spanInSource = (source: string, { line, start, end }: ArtifactPlace): MatchSpan => {
  let from = 0;
  for (let at = 1; at < line; at++) {
    const lineEnd = source.indexOf("\n", from);
    if (lineEnd === -1) break;
    from = lineEnd + 1;
  }
  return { start: from + start, end: from + end };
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
  const { start } = place;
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

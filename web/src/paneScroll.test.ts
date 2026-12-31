// The diff pane has ONE owner for programmatic scrolls: its place keeper
// (lib/placeKeeper.ts `scrollPaneBy` / `scrollPaneTo` / `revealInPane`),
// which scrolls and then takes the frame's height changes as already placed.
// A pane scroll written anywhere else would be corrected a second time by
// the keeper. Reader-place sessions (lib/useReaderPlace.ts) align the reader
// themselves while the keeper stands aside. Everything else that scrolls
// scrolls a scroller of its own, and is listed here with it.
import { readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const webSrcDir = dirname(fileURLToPath(import.meta.url));

const walk = (dir: string): string[] =>
  readdirSync(dir)
    .toSorted()
    .flatMap((entry) => {
      const full = join(dir, entry);
      return statSync(full).isDirectory() ? walk(full) : [full];
    });

/**
 * A scroll write: `scrollTop =`/`+=`/`-=`, `scrollIntoView`, `scroll(`,
 * `scrollTo(`, `scrollBy(`, and `Object.assign(…scroll…)` (a scrollTop set
 * by assigning an object).
 */
const SCROLL_WRITE =
  /\.scrollTop\s*[+-]?=(?!=)|\bscrollIntoView\b|\.scroll(?:To|By)?\s*\(|Object\.assign\([^;]*scroll/g;

/** Every file allowed to write a scroll, how many times, and what it scrolls. */
const ALLOWED: Record<string, { writes: number; scrolls: string }> = {
  "lib/findGeometry.ts": {
    writes: 1,
    scrolls: "registered code surfaces, for an explicit find landing",
  },
  "lib/placeKeeper.ts": { writes: 5, scrolls: "the diff pane: the one owner" },
  "lib/useReaderPlace.ts": { writes: 6, scrolls: "the diff pane, in a reader-place session" },
  "components/MoveComparison.tsx": {
    writes: 1,
    scrolls: "the move comparison's own body (its anchor restore); on the pane, through the keeper",
  },
  "lib/readerPlace.browserEntry.tsx": {
    writes: 2,
    scrolls: "a test page's own pane, standing in for the place keeper",
  },
  "components/WalkStop.browserEntry.tsx": {
    writes: 10,
    scrolls: "a test page's own pane and list, as a reader does",
  },
  "lib/pictureScroll.ts": {
    writes: 2,
    scrolls: "the room of a walkthrough's picture, to show the mark the reader is at",
  },
  "lib/useListDrag.ts": { writes: 1, scrolls: "the dragged list's own scroller" },
  "components/InboxPanel.tsx": { writes: 1, scrolls: "the inbox list" },
  "components/BlobPane.tsx": { writes: 1, scrolls: "the blob view" },
  "components/SessionsMenu.tsx": { writes: 1, scrolls: "the sessions menu" },
  "components/ChangedSymbolsMenu.tsx": {
    writes: 2,
    scrolls:
      "the changed-symbols menu list, to keep the arrow-key row visible and start a new filter at the top",
  },
  "components/PrSelector.tsx": {
    writes: 2,
    scrolls:
      "the PR finder / command palette listbox, to keep the arrow-key row visible and start a new search at the top",
  },
  "lib/widthHold.ts": {
    writes: 1,
    scrolls: "the Conversation pane, holding the reader's line while its width changes",
  },
  "components/artifacts/ArtifactMarkdown.tsx": {
    writes: 1,
    scrolls: "the artifact reader's own scroller, putting the Markdown view back where it was",
  },
  "components/artifacts/ArtifactReader.tsx": {
    writes: 1,
    scrolls: "the artifact reader's own scroller, by the height of the find bar over it",
  },
  "components/artifacts/useArtifactFind.tsx": {
    writes: 1,
    scrolls: "the artifact reader's own scroller, to show the current match",
  },
  "lib/matchHold.ts": {
    writes: 1,
    scrolls: "the artifact reader's own scroller, holding a match while content above it arrives",
  },
  "components/ai/AiConversation.tsx": {
    writes: 1,
    scrolls: "an AI conversation's own list, to the question just asked",
  },
  "components/ai/QuestionList.tsx": {
    writes: 1,
    scrolls: "the list of questions asked, back to where it was before one was opened",
  },
  "components/RabbitHole.tsx": {
    writes: 2,
    scrolls: "the Rabbit Hole explorer's own tree list and code preview scrollers",
  },
  "lib/showInList.ts": {
    writes: 2,
    scrolls:
      "a list of its caller (search results, a walkthrough, lines over its page), to keep its row visible",
  },
  "components/walk/KeepRow.tsx": {
    writes: 1,
    scrolls: "the list of a walkthrough, holding the reader's row while rows come above it",
  },
  "components/SearchPreviewPane.tsx": {
    writes: 1,
    scrolls: "the search preview's own scroller, to centre the match",
  },
};

const writesIn = (source: string): number =>
  source
    .split("\n")
    .filter((line) => !/^\s*(\/\/|\*|\/\*)/.test(line))
    .reduce((count, line) => count + (line.match(SCROLL_WRITE)?.length ?? 0), 0);

describe("programmatic diff-pane scrolls go through its place keeper", () => {
  it("counts every kind of scroll write, and not reads or comments", () => {
    const source = [
      "pane.scrollTop = 1;",
      "pane.scrollTop += 1;",
      "pane.scrollTop -= 1;",
      "row.scrollIntoView({ block: 'center' });",
      "pane.scroll(0, 1);",
      "pane.scrollTo({ top: 1 });",
      "pane.scrollBy(0, 1);",
      "Object.assign(pane, { scrollTop: 1 });",
      "const top = pane.scrollTop;",
      "if (pane.scrollTop === 0) {}",
      "// pane.scrollTop = 1;",
      " * row.scrollIntoView()",
      "keeper.scrollPaneBy(1); keeper.revealInPane(row);",
    ].join("\n");
    expect(writesIn(source)).toBe(8);
  });

  const files = walk(webSrcDir).filter(
    (file) =>
      /\.(ts|tsx)$/.test(file) &&
      !/\.test\.(ts|tsx)$/.test(file) &&
      !relative(webSrcDir, file).startsWith("test/"),
  );

  it("no module but the keeper, reader place and the listed scrollers writes a scroll", () => {
    const found: Record<string, number> = {};
    for (const file of files) {
      const writes = writesIn(readFileSync(file, "utf8"));
      if (writes > 0) found[relative(webSrcDir, file)] = writes;
    }
    expect(found).toEqual(
      Object.fromEntries(Object.entries(ALLOWED).map(([file, { writes }]) => [file, writes])),
    );
  });
});

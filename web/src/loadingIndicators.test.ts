// A lint-like source scan: every bare "Loading…"/"Searching…"-shaped JSX
// text node should have gone through `LoadingLine` (components/Spinner.tsx)
// by now, not stayed a plain string between tags. This does not catch a
// spinner-less string built up dynamically (e.g. `` `Opening ${x}…` `` handed
// to `LoadingLine` as a prop is fine and does not match; one concatenated
// straight into JSX text would, since it still lands between `>` and `<` in
// the source), but it does catch the shape every conversion in this change
// actually had: a literal string as a JSX child.
import { readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { describe, expect, it } from "vitest";

const SRC_ROOT = join(dirname(__filename));

/** Every `.tsx`/`.ts` source file under `web/src`, excluding tests and the
 * fixtures/test helpers directory — this is a scan of shipped UI code. */
const sourceFiles = (dir: string): string[] => {
  const out: string[] = [];
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry);
    const stat = statSync(full);
    if (stat.isDirectory()) {
      if (entry === "test") continue;
      out.push(...sourceFiles(full));
      continue;
    }
    if (!/\.(tsx|ts)$/.test(entry)) continue;
    if (entry.endsWith(".test.tsx") || entry.endsWith(".test.ts")) continue;
    out.push(full);
  }
  return out;
};

/** A bare "Loading…"/"Searching…"-family string as a literal JSX text
 * child — `>Loading…<`, not `text="Loading…"` (a `LoadingLine`/component
 * prop) and not `{someVar}` (a dynamic expression, however it resolves). */
const BARE_LOADING_TEXT = />\s*(Loading[^<{}]*…|Searching…)\s*</g;

/** How far back to look for a `<Spinner` (or `<LoadingLine`) tag already
 * accompanying the text — the two hand-built sites (Header's title, the
 * diff pane's "still locating…") put the glyph as a JSX sibling rather than
 * through `LoadingLine`'s own wrapper, so their text still lands between
 * `>` and `<` in the source; that is fine as long as the glyph is right
 * there with it. */
const ACCOMPANIED_WINDOW = 200;

describe("no bare loading text without the shared spinner", () => {
  const files = sourceFiles(SRC_ROOT);
  // Sanity: the scan itself must actually walk a real tree of files, or a
  // path typo would make every assertion below vacuously pass.
  it("found source files to scan", () => {
    expect(files.length).toBeGreaterThan(50);
  });

  for (const file of files) {
    // Spinner.tsx is the shared component ITSELF — its own doc comments
    // reference "Loading…" as prose, which is not a rendered text node.
    const rel = relative(SRC_ROOT, file);
    if (rel === "components/Spinner.tsx") continue;
    it(`${rel} has no bare "Loading…"/"Searching…" JSX text`, () => {
      const content = readFileSync(file, "utf-8");
      const unaccompanied: string[] = [];
      for (const match of content.matchAll(BARE_LOADING_TEXT)) {
        const before = content.slice(Math.max(0, match.index - ACCOMPANIED_WINDOW), match.index);
        if (/<(Spinner|LoadingLine)\b/.test(before)) continue;
        unaccompanied.push(match[0]);
      }
      expect(unaccompanied).toEqual([]);
    });
  }
});

import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { describe, expect, it } from "vitest";

// Reads the raw stylesheet rather than importing it (vitest doesn't process
// CSS) — just enough to assert the intraline emphasis tokens exist in BOTH
// the light (`:root`) and dark (`:root[data-theme="dark"]`) blocks, and that
// `.intraline` actually consumes them.
const css = readFileSync(join(dirname(__filename), "styles.css"), "utf-8");

/**
 * Extracts one selector's rule BODY (between its `{` and matching `}`) by
 * regex instead of `indexOf` bracketing — `indexOf(":root {")` paired with
 * `indexOf("*")` (the next rule happened to start with a universal
 * selector) or `indexOf("}", ...)` (the first `}` after the selector,
 * assuming no other block sits in between) both silently break if the
 * stylesheet is reordered or a new rule is inserted between the two
 * anchors. Anchoring directly on the selector text and capturing up to its
 * own closing brace has no such positional dependency; it does assume
 * neither block below has any NESTED `{`/`}` of its own, which holds here —
 * both are flat custom-property declarations.
 */
const ruleBody = (selector: string): string => {
  const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const match = new RegExp(`${escaped}\\s*\\{([^}]*)\\}`).exec(css);
  if (!match) throw new Error(`stylesheet has no rule for selector: ${selector}`);
  return match[1] ?? "";
};

const rootBlock = ruleBody(":root");
const darkBlock = ruleBody(':root[data-theme="dark"]');

describe("intraline emphasis theme tokens", () => {
  it("defines --add-emph and --del-emph in the light theme block", () => {
    expect(rootBlock).toContain("--add-emph:");
    expect(rootBlock).toContain("--del-emph:");
  });

  it("defines --add-emph and --del-emph in the dark theme block", () => {
    expect(darkBlock).toContain("--add-emph:");
    expect(darkBlock).toContain("--del-emph:");
  });

  it("gives the two themes different emphasis colors (not just copy-pasted)", () => {
    const lightAdd = /--add-emph:\s*([^;]+);/.exec(rootBlock)?.[1];
    const darkAdd = /--add-emph:\s*([^;]+);/.exec(darkBlock)?.[1];
    expect(lightAdd).toBeTruthy();
    expect(darkAdd).toBeTruthy();
    expect(lightAdd).not.toBe(darkAdd);
  });

  it("styles .intraline marks using the emphasis vars, scoped to add/del context", () => {
    expect(css).toMatch(/mark\.intraline\s*{/);
    expect(css).toContain("var(--add-emph)");
    expect(css).toContain("var(--del-emph)");
  });
});

// The header redesign (feature: header-v2): title/path shrink with an
// ellipsis, the action-button groups never do, and the theme switcher moved
// into row 1's settings slot beside the title. These pin the CSS, not the
// component markup — `Header.test.tsx`/`ContentHead.test.tsx` cover behavior.
describe("header-v2 layout", () => {
  it("shrinks the PR title with an ellipsis on one line, not a wrap", () => {
    const title = ruleBody(".pr-title");
    expect(title).toMatch(/text-overflow:\s*ellipsis/);
    expect(title).toMatch(/white-space:\s*nowrap/);
    expect(title).toMatch(/min-width:\s*0/);
  });

  it("keeps row 1 (status chip + title + settings slot) on a single line", () => {
    expect(ruleBody(".topbar-identity")).toMatch(/flex-wrap:\s*nowrap/);
  });

  it("never shrinks the icon-button group, so a long title yields before a button does", () => {
    expect(ruleBody(".btn-icon-btn")).toMatch(/flex:\s*none/);
  });

  it("shrinks the content-head path with an ellipsis, but never the action buttons", () => {
    const path = ruleBody(".content-path");
    expect(path).toMatch(/text-overflow:\s*ellipsis/);
    expect(path).toMatch(/white-space:\s*nowrap/);
    expect(path).toMatch(/min-width:\s*0/);
    expect(ruleBody(".content-actions")).toMatch(/flex:\s*none/);
  });
});

// The inbox queue is a scrolling column flexbox — flex children shrink by
// default, which squashed a long queue's cards into thin lines instead of
// scrolling. These pin the three declarations that make it scroll properly.
// #2: Write/Preview (left) and the formatting actions (right) share one
// toolbar row, split by `space-between` rather than stacked on two lines.
describe("markdown editor toolbar row", () => {
  const row = ruleBody(".md-editor-toolbar-row");

  it("lays the row out as a flex row split by space-between", () => {
    expect(row).toMatch(/display:\s*flex/);
    expect(row).toMatch(/justify-content:\s*space-between/);
  });
});

// #17: the help modal's key column wrapped mid-key ("⇧click a commit",
// "drag / ⇧click line numbers") at the old 380px/80px-column sizing.
describe("help modal sizing", () => {
  it("is wide enough for the longest key to sit on one line", () => {
    const help = ruleBody(".help");
    expect(help).toMatch(/width:\s*680px/);
  });

  it("sizes the key column to content and never wraps a key", () => {
    const dl = ruleBody(".help dl");
    expect(dl).toMatch(/grid-template-columns:\s*max-content/);
    const dt = ruleBody(".help dt");
    expect(dt).toMatch(/white-space:\s*nowrap/);
  });
});

describe("review-inbox queue scrolling", () => {
  const list = ruleBody(".inbox-list");

  it("lets the scrolling list shrink inside its flex parent", () => {
    expect(list).toMatch(/min-height:\s*0/);
    expect(list).toMatch(/overflow-y:\s*auto/);
  });

  it("keeps the scrollbar clear of the item borders", () => {
    expect(list).toMatch(/padding-right:\s*\d/);
    expect(list).toMatch(/scrollbar-gutter:\s*stable/);
  });

  it("stops the queue's children from shrinking", () => {
    expect(ruleBody(".inbox-item")).toMatch(/flex-shrink:\s*0/);
    expect(ruleBody(".inbox-file")).toMatch(/flex-shrink:\s*0/);
  });
});

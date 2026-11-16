import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const css = readFileSync(join(dirname(fileURLToPath(import.meta.url)), "diff-canvas.css"), "utf8");

/** The declarations of the rule whose selector list includes `selector`. */
const ruleFor = (selector: string): string | null => {
  for (const match of css.matchAll(/([^{}]+)\{([^}]*)\}/g)) {
    const selectors = (match[1] ?? "").split(",").map((part) => part.trim());
    if (selectors.includes(selector)) return match[2] ?? "";
  }
  return null;
};

// A drag-selected line range (for a multi-line comment) tints its whole
// rows, code included, in the selection yellow GitHub uses — not only the
// line numbers.
describe("the line range selection", () => {
  it("tints a selected unified row's code, and a selected split side's code, yellow", () => {
    for (const selector of [
      "table.diff-table tr.range-selected td.code",
      "table.diff-table td.num.range-selected + td.code",
    ]) {
      const rule = ruleFor(selector);
      expect(rule, selector).not.toBeNull();
      expect(rule).toContain("var(--line-selection)");
    }
  });

  it("tints the selected line numbers yellow too", () => {
    expect(ruleFor("tr.range-selected td.num")).toContain("var(--line-selection)");
  });
});

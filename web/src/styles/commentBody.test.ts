// Unit 4 of the rendering pipeline (see
// `docs/superpowers/specs/2026-09-22-github-flavored-markdown-rendering-design.md`).
//
// Two distinct problems live here.
//
// The reported one: `conversation.css` sized h1, h2 and h3 at 13px — the SAME
// size as `.comment-body` itself — so a heading was indistinguishable from body
// text. GitHub sizes them at roughly 2em / 1.5em / 1.25em with a bottom rule
// under h1 and h2.
//
// The consequential one: once the parser swap lands, constructs that previously
// could not render at all (tables, block quotes, task lists, <details>) start
// reaching the DOM. Unstyled, they arrive as browser-default markup that ignores
// purr's tokens. The `.comment-body summary` rules already sitting in diff.css
// were dead code for exactly this reason and are now load-bearing.
//
// These assertions pin structure and relative scale only. Whether the result
// actually LOOKS right is not assertable here and is verified in a browser.

import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { describe, expect, it } from "vitest";

const read = (name: string): string => readFileSync(join(dirname(__filename), name), "utf-8");
const css = read("prose.css") + read("diff-canvas.css");

/** The declaration block for `selector`, or a thrown error naming it. */
const ruleBody = (selector: string, source: string = css): string => {
  const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const match = new RegExp(`${escaped}\\s*\\{([^}]*)\\}`).exec(source);
  if (!match) throw new Error(`stylesheet has no rule for selector: ${selector}`);
  return match[1] ?? "";
};

/** A declaration's value within a rule body. */
const decl = (body: string, property: string): string => {
  const match = new RegExp(`(?:^|;)\\s*${property}\\s*:\\s*([^;]+)`).exec(body);
  return (match?.[1] ?? "").trim();
};

/** `font-size` as a multiple of the body size, for em/rem/px-agnostic ordering. */
const relativeSize = (selector: string): number => {
  const value = decl(ruleBody(selector), "font-size");
  const number = Number.parseFloat(value);
  if (Number.isNaN(number)) throw new Error(`no numeric font-size for ${selector}: "${value}"`);
  return /r?em/.test(value) ? number : number / 13;
};

describe("comment body headings", () => {
  it("no longer sizes h1, h2 and h3 identically to body text", () => {
    // The exact regression: one shared 13px rule for all three.
    const sizes = [".comment-body h1", ".comment-body h2", ".comment-body h3"].map(relativeSize);
    expect(new Set(sizes).size).toBe(3);
    expect(Math.min(...sizes)).toBeGreaterThan(1);
  });

  it("orders h1 > h2 > h3 > h4 > h5 >= h6", () => {
    const sizes = [1, 2, 3, 4, 5, 6].map((n) => relativeSize(`.comment-body h${String(n)}`));
    for (let i = 1; i < sizes.length; i++) {
      expect(sizes[i - 1]).toBeGreaterThanOrEqual(sizes[i]!);
    }
    expect(sizes[0]).toBeGreaterThan(sizes[2]!);
  });

  it("keeps h1 in GitHub's proportion without overwhelming a narrow column", () => {
    // GitHub uses ~2em. purr's body is denser (13px), so the multiple is capped
    // to keep an inline-comment column readable.
    const h1 = relativeSize(".comment-body h1");
    expect(h1).toBeGreaterThanOrEqual(1.4);
    expect(h1).toBeLessThanOrEqual(2);
  });

  it("gives h1 and h2 a bottom rule, as GitHub does", () => {
    for (const selector of [".comment-body h1", ".comment-body h2"]) {
      expect(decl(ruleBody(selector), "border-bottom")).not.toBe("");
    }
  });
});

describe("comment body constructs that could not previously render", () => {
  it("styles tables with collapsed borders", () => {
    expect(decl(ruleBody(".comment-body table"), "border-collapse")).toBe("collapse");
    for (const selector of [".comment-body th", ".comment-body td"]) {
      expect(decl(ruleBody(selector), "border")).not.toBe("");
    }
  });

  it("does not let a default text-align override GFM's align attribute", () => {
    // The parser deliberately converts markdown-it's inline
    // `style="text-align:X"` into GFM's `align="X"` attribute (spec §2.2). An
    // HTML presentational hint is author-origin with specificity 0, so ANY
    // `.comment-body th { text-align: … }` rule outruns it and silently flattens
    // every centred and right-aligned column to the default. Verified in
    // Chrome: with an unscoped rule, align="center" computes to `left`.
    // The default must therefore be scoped to cells carrying no align attribute.
    for (const selector of [".comment-body th", ".comment-body td"]) {
      let body = "";
      try {
        body = ruleBody(selector);
      } catch {
        continue; // no such rule at all is fine — nothing to override
      }
      expect(decl(body, "text-align")).toBe("");
    }
    expect(css).toMatch(/\.comment-body th:not\(\[align\]\)/);
  });

  it("keeps a wide table from blowing out a narrow comment column", () => {
    // Same reasoning as `.comment-image`'s max-width: an inline review comment
    // renders inside a pane that can be a few hundred pixels wide, and a
    // multi-column file-summary table is exactly what automated reviews post.
    const body = ruleBody(".comment-body table");
    expect(decl(body, "display")).toBe("block");
    expect(decl(body, "overflow-x")).toBe("auto");
    expect(decl(body, "max-width")).toBe("100%");
  });

  it("no longer relies on white-space: pre-wrap for line breaks", () => {
    // `pre-wrap` was a crutch for the retired regex renderer, which did not emit
    // block elements. The parser now emits real <p> and <br>, so preserving
    // source newlines on top of that double-spaces every soft break and adds
    // phantom gaps around every block construct.
    expect(decl(ruleBody(".comment-body"), "white-space")).not.toBe("pre-wrap");
  });

  it("gives paragraphs spacing, since they are real elements now", () => {
    expect(decl(ruleBody(".comment-body p"), "margin")).not.toBe("");
  });

  it("distinguishes a link purr will open in-app", () => {
    // Whether a GitHub link navigates inside purr or leaves for the browser is
    // otherwise invisible until clicked. See `lib/commentLinkTarget.ts`.
    expect(decl(ruleBody(".comment-body a.in-purr-link"), "text-decoration")).toContain("dotted");
  });

  it("gives the in-app marker a glyph, not only an underline", () => {
    // Checked in a browser: a dotted underline alone is indistinguishable from
    // a solid one at 13px, so the underline cannot be the whole cue.
    expect(decl(ruleBody(".comment-body a.in-purr-link::after"), "content")).not.toBe("");
  });

  it("gives inline code its own surface, not just a different font", () => {
    // A font change alone does not separate `code` from prose — GitHub fills
    // the background. Scoped away from `pre`, which already carries a surface
    // of its own; stacking a second one inside it reads as a double box.
    const body = ruleBody(".comment-body :not(pre) > code");
    expect(decl(body, "background")).not.toBe("");
  });

  it("fills inline code translucently, so it reads on every surface", () => {
    // Comment bodies render on more than one background — the conversation pane
    // is itself `--bg-sunken` — so a fixed `--bg-sunken` fill would be
    // invisible in exactly the place comments are read most.
    const background = decl(ruleBody(".comment-body :not(pre) > code"), "background");
    expect(background).toContain("color-mix");
  });

  it("styles block quotes with a leading rule and muted text", () => {
    const body = ruleBody(".comment-body blockquote");
    expect(decl(body, "border-left")).not.toBe("");
    expect(decl(body, "color")).toContain("var(--");
  });

  it("styles ordered lists, not only unordered ones", () => {
    expect(decl(ruleBody(".comment-body ol"), "padding-left")).not.toBe("");
  });

  it("removes the marker from task-list items so the checkbox stands alone", () => {
    expect(decl(ruleBody(".comment-body .task-list-item"), "list-style")).toContain("none");
  });

  it("makes <summary> a pointer affordance", () => {
    expect(decl(ruleBody(".comment-body summary"), "cursor")).toBe("pointer");
  });

  it("styles a thematic break", () => {
    expect(decl(ruleBody(".comment-body hr"), "border-top")).not.toBe("");
  });

  it("uses design tokens rather than hardcoded colors", () => {
    for (const selector of [
      ".comment-body blockquote",
      ".comment-body th",
      ".comment-body td",
      ".comment-body hr",
    ]) {
      expect(ruleBody(selector)).not.toMatch(/#[0-9a-f]{3,8}\b/i);
    }
  });
});

describe("comment body selection", () => {
  it("transforms comment cards, timeline events, and description sections so WebKit paints only selected text", () => {
    const diffPane = readFileSync(
      join(dirname(__filename), "..", "components", "DiffPane.tsx"),
      "utf-8",
    );
    expect(diffPane).toContain('transform: "[translate(0)]"');
    const convo = readFileSync(
      join(dirname(__filename), "..", "components", "ConversationPane.tsx"),
      "utf-8",
    );
    expect(convo).toContain('transform: "[translate(0)]"');
  });
});

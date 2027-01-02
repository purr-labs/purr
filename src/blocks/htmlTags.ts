import type { BlockSyntaxNode } from "./syntax.ts";

const CELLS = ["td", "th"];
const SECTIONS = ["thead", "tbody", "tfoot"];
/** What a part of a table ends: it can't be in any of these. */
const BEFORE_CELL = ["p", "caption", ...CELLS];
const BEFORE_ROW = [...BEFORE_CELL, "tr"];
const BEFORE_SECTION = [...BEFORE_ROW, ...SECTIONS];

/**
 * The elements that a start tag ends when it is in one of them, where the grammar doesn't end them.
 * A list or a table ends a paragraph too, but that is left out: `<p>` is often written around one,
 * with its `</p>` after it, and no other element is then longer than it should be.
 */
// oxlint-disable-next-line purr/no-adhoc-state -- constant: names of elements
const ENDS = new Map<string, readonly string[]>([
  ["body", ["head"]],
  ["li", ["p", "li"]],
  ["dt", ["p", "dt", "dd"]],
  ["dd", ["p", "dt", "dd"]],
  ["option", ["p", "option"]],
  ["optgroup", ["p", "option", "optgroup"]],
  ...CELLS.map((name) => [name, BEFORE_CELL] as const),
  ["tr", BEFORE_ROW],
  ...["caption", "colgroup", ...SECTIONS].map((name) => [name, BEFORE_SECTION] as const),
  // A table is in a cell of another, or ends it.
  ["table", ["table", "tr", ...SECTIONS]],
]);

/**
 * Whether an element has an end tag after another inside it has ended it: a `<li>` ends the one
 * before it, and the paragraph in that. The grammar has both go on around the new one, so an end
 * tag too many is taken for theirs, without an error.
 */
export const hasLateEndTag = (root: BlockSyntaxNode): boolean => {
  const cursor = root.walk();
  /** The elements the grammar has around the cursor. */
  const around: { name: string; isEnded: boolean }[] = [];
  /** Those of them that HTML has not ended. */
  const open: typeof around = [];
  /** The name in the start tag the cursor is at. */
  const nameHere = (): string => {
    let name = "";
    if (!cursor.gotoFirstChild()) return name;
    do {
      if (cursor.nodeType === "tag_name") name = cursor.currentNode.text.toLowerCase();
    } while (!name && cursor.gotoNextSibling());
    cursor.gotoParent();
    return name;
  };
  try {
    for (;;) {
      const type = cursor.nodeType;
      const element = around.at(-1);
      if (type === "start_tag" && element) {
        element.name = nameHere();
        const ends = ENDS.get(element.name) ?? [];
        let kept = open.length;
        for (let i = kept - 1; i >= 0; i--) {
          const { name } = open[i]!;
          if (ends.includes(name)) kept = i;
          // An open paragraph can't keep what is around it from being ended.
          else if (name !== "p") break;
        }
        for (const ended of open.splice(kept)) ended.isEnded = true;
        open.push(element);
      } else if (type === "end_tag" && element?.isEnded) {
        return true;
      }
      const isElement = type === "element";
      // Nothing else has elements in it.
      if ((isElement || type === "document" || type === "ERROR") && cursor.gotoFirstChild()) {
        if (isElement) around.push({ name: "", isEnded: false });
        continue;
      }
      while (!cursor.gotoNextSibling()) {
        if (!cursor.gotoParent()) return false;
        if (cursor.nodeType === "element" && around.pop() === open.at(-1)) open.pop();
      }
    }
  } finally {
    cursor.delete();
  }
};

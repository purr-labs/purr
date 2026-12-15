// GitHub task lists (`- [ ]` / `- [x]`): flipping one item in the source text. The renderer
// (`markdown.ts`) tags each checkbox with its item's source line; a click hands that line here.

/** A list item's marker and the `[ ]`/`[x]` after it, under any blockquote prefixes. */
const TASK_ITEM = /^((?:[ \t]*>)*[ \t]*(?:[-*+]|\d+[.)])[ \t]+)\[([ xX])\]/;

/**
 * `body` with line `line`'s task ticked (`checked`) or unticked, or null when that line is not
 * a task item whose current state is the opposite. Line endings (`\n` or `\r\n`) are kept.
 */
export const toggleTaskLine = (body: string, line: number, checked: boolean): string | null => {
  const lines = body.split("\n");
  const text = lines[line];
  if (text === undefined) return null;
  const match = TASK_ITEM.exec(text);
  if (!match) return null;
  const ticked = match[2] !== " ";
  if (ticked === checked) return null;
  lines[line] = `${match[1]}[${checked ? "x" : " "}]${text.slice(match[0].length)}`;
  return lines.join("\n");
};

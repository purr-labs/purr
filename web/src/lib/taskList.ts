// GitHub task lists (`- [ ]` / `- [x]`): flipping one item in the source text. The renderer
// (`markdown.ts`) tags each checkbox with its item's source line; a click hands that line here.

/**
 * The `[ ]`/`[x]` that starts a line's text, after any blockquote and list markers (nested ones
 * included). The renderer names only a line whose task paragraph starts there, so the first box
 * after the markers is that task's: a paragraph can begin on a line after its marker's.
 */
const TASK_ITEM = /^((?:[ \t]*(?:>|(?:[-*+]|\d+[.)])[ \t]))*[ \t]*)\[([ xX])\]/;

/**
 * `body` with line `line`'s task ticked (`checked`) or unticked, or null when that line is not
 * a task item whose current state is the opposite. Lines are counted as the renderer counts
 * them (`\r\n`, a bare `\r` and `\n` each end one), and every line ending is kept.
 */
export const toggleTaskLine = (body: string, line: number, checked: boolean): string | null => {
  // Lines at even indices, the separators between them at odd ones.
  const parts = body.split(/(\r\n|\r|\n)/);
  const at = line * 2;
  const text = line < 0 ? undefined : parts[at];
  if (text === undefined) return null;
  const match = TASK_ITEM.exec(text);
  if (!match) return null;
  const ticked = match[2] !== " ";
  if (ticked === checked) return null;
  parts[at] = `${match[1]}[${checked ? "x" : " "}]${text.slice(match[0].length)}`;
  return parts.join("");
};

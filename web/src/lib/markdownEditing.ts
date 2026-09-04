/**
 * Pure text-transform helpers behind the markdown editor's toolbar (bold,
 * italic, code, link, quote, bullet list). Kept separate from
 * `MarkdownEditor.tsx` (which owns the DOM: reading the textarea's current
 * selection, applying the result, and restoring the selection afterwards) so
 * the actual string surgery is trivial to unit-test without mounting React
 * or touching a real `<textarea>`.
 *
 * Every helper takes the full value plus a `[start, end)` selection and
 * returns the new value plus the selection the caller should restore — GitHub's
 * own convention: an empty selection gets a placeholder inserted and
 * SELECTED (so typing over it replaces the placeholder, like a template
 * field), while a real selection keeps the wrapped text selected (bold/
 * italic/code) or gets its edited portion selected (link's `url`).
 */

export interface EditResult {
  value: string;
  selectionStart: number;
  selectionEnd: number;
}

/**
 * Wraps the selection in `before`/`after` (bold `**`/`**`, italic `_`/`_`,
 * code `` ` ``/`` ` ``). An empty selection inserts `before + placeholder +
 * after` with the placeholder selected; a real selection is wrapped in place
 * and stays selected (so a repeat press of the same shortcut toggles it back
 * off is intentionally NOT implemented — GitHub's own editor doesn't toggle
 * either, it just re-wraps).
 */
export const wrapSelection = (
  value: string,
  start: number,
  end: number,
  before: string,
  after: string,
  placeholder: string,
): EditResult => {
  const selected = value.slice(start, end);
  const text = selected || placeholder;
  const newValue = `${value.slice(0, start)}${before}${text}${after}${value.slice(end)}`;
  const selectionStart = start + before.length;
  const selectionEnd = selectionStart + text.length;
  return { value: newValue, selectionStart, selectionEnd };
};

/**
 * The link toolbar button / ⌘K: an empty selection inserts `[link
 * text](url)` with "link text" selected (so typing replaces it, same as any
 * other placeholder here); a real selection becomes `[selected](url)` with
 * "url" selected instead — the text is already right, so what needs typing
 * next is the destination, exactly like github.com's own editor.
 */
export const applyLink = (value: string, start: number, end: number): EditResult => {
  const selected = value.slice(start, end);
  if (!selected) {
    const placeholder = "link text";
    const newValue = `${value.slice(0, start)}[${placeholder}](url)${value.slice(end)}`;
    const selectionStart = start + 1;
    return { value: newValue, selectionStart, selectionEnd: selectionStart + placeholder.length };
  }
  const newValue = `${value.slice(0, start)}[${selected}](url)${value.slice(end)}`;
  const selectionStart = start + selected.length + 3; // "[" + selected + "]("
  return { value: newValue, selectionStart, selectionEnd: selectionStart + 3 };
};

/**
 * The Code toolbar button: a single-line (or empty) selection wraps in
 * inline backticks via `wrapSelection`, same as bold/italic. A MULTI-line
 * selection instead becomes a fenced block (```…```) — GitHub's own
 * behavior, and the only way this app's own `markdown()` pipeline (its
 * inline-code regex is `` `([^`\n]+)` `` — deliberately excludes newlines,
 * so a code SPAN can never accidentally swallow a whole fenced block)
 * would actually render the result as code at all. Wrapping multi-line text
 * in single backticks would silently fall through as plain text with two
 * literal backtick characters in it, breaking the toolbar's byte-for-byte
 * preview promise for exactly the selections most likely to use it (a
 * pasted snippet, a multi-line diff).
 *
 * Bold/italic get no equivalent multi-line special-case, and that's a
 * deliberate choice, not an oversight: `markdown()`'s `\*\*([^*\n]+)\*\*`
 * and `_([^_\n]+)_` exclude newlines the exact same way, so a multi-line
 * bold/italic selection already won't render as bold/italic in Preview
 * either way — but that limitation is the RENDERER's, identical for
 * hand-typed `**text**` spanning lines, not something this toolbar
 * introduces or could fix by picking a different wrapper (unlike code,
 * there's no single-line-independent "fenced bold" syntax to fall back to,
 * and GitHub's own toolbar doesn't reformat multi-line bold/italic
 * selections either — it just wraps the raw selection, same as here).
 */
export const wrapCode = (value: string, start: number, end: number): EditResult => {
  const selected = value.slice(start, end);
  if (!selected.includes("\n")) return wrapSelection(value, start, end, "`", "`", "code");
  const newValue = `${value.slice(0, start)}\`\`\`\n${selected}\n\`\`\`${value.slice(end)}`;
  const selectionStart = start + 4; // "```\n"
  return { value: newValue, selectionStart, selectionEnd: selectionStart + selected.length };
};

/**
 * Prefixes every line touched by the selection with `prefix` (quote's `"> "`,
 * bullet list's `"- "`) — GitHub's own line-wise behavior for these two,
 * unlike bold/italic/code/link which wrap just the selected characters. The
 * selection is expanded to the containing lines' full span first, so a
 * selection that starts or ends mid-line still prefixes the WHOLE line it's
 * on, not a fragment of it.
 */
export const prefixLines = (
  value: string,
  start: number,
  end: number,
  prefix: string,
): EditResult => {
  const lineStart = value.lastIndexOf("\n", start - 1) + 1;
  const nextBreak = value.indexOf("\n", end);
  const lineEnd = nextBreak === -1 ? value.length : nextBreak;
  const segment = value.slice(lineStart, lineEnd);
  const newSegment = segment
    .split("\n")
    .map((line) => `${prefix}${line}`)
    .join("\n");
  const newValue = `${value.slice(0, lineStart)}${newSegment}${value.slice(lineEnd)}`;
  return {
    value: newValue,
    selectionStart: lineStart,
    selectionEnd: lineStart + newSegment.length,
  };
};

/**
 * The parts of a key event's target the keyboard guards read. Any `HTMLElement`
 * fits, and tests can pass a plain object.
 */
export type KeyTarget = {
  tagName?: string;
  type?: string;
  role?: string | null;
  isContentEditable?: boolean;
  readOnly?: boolean;
  getAttribute?: (name: string) => string | null;
};

/**
 * Input types that take no typed text. A click on one (a file's or hunk's
 * reviewed checkbox, a search option's radio) leaves focus on it, and the
 * reader's next key is a shortcut, not text.
 */
const NON_TEXT_INPUT_TYPES: ReadonlySet<string> = new Set([
  "checkbox",
  "radio",
  "button",
  "submit",
  "reset",
  "image",
  "file",
  "range",
  "color",
]);

/**
 * Whether keys pressed in `target` are typed text, which single-key shortcuts
 * must leave alone: a text field, a textarea, a select, or editable content.
 * Every keyboard map in the app asks this one question here.
 */
export const isTypingTarget = (target: KeyTarget | null): boolean => {
  if (!target) return false;
  if (target.readOnly) return false;
  if (target.isContentEditable === true) return true;
  const tag = target.tagName ?? "";
  if (tag === "TEXTAREA" || tag === "SELECT") return true;
  return tag === "INPUT" && !NON_TEXT_INPUT_TYPES.has((target.type ?? "text").toLowerCase());
};

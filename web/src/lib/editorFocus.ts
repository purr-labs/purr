// Focusing an editor from outside it. On Preview a Markdown editor's textarea is hidden and can't
// take the focus, so it registers how to show it.
import { flushSync } from "react-dom";

const showWrite = new WeakMap<Element, () => void>();

/** Called by the editor that renders `textarea`: `show` selects its Write tab. */
export const registerWriteTab = (textarea: HTMLTextAreaElement, show: () => void): void => {
  showWrite.set(textarea, show);
};

/**
 * Shows an editor's text and focuses it, at its end; false if it didn't take the focus. Not from
 * an effect: the tab has to be on screen before its textarea can be focused.
 */
export const focusEditor = (field: HTMLTextAreaElement | HTMLInputElement): boolean => {
  const show = showWrite.get(field);
  if (show) flushSync(show);
  field.focus();
  if (document.activeElement !== field) return false;
  field.setSelectionRange(field.value.length, field.value.length);
  return true;
};

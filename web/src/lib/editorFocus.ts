// Focusing a Markdown editor from outside it. On Preview its textarea is hidden and can't take the
// focus, so the editor registers how to show it.
import { flushSync } from "react-dom";

const showWrite = new WeakMap<HTMLTextAreaElement, () => void>();

/** Called by the editor that renders `textarea`: `show` selects its Write tab. */
export const registerWriteTab = (textarea: HTMLTextAreaElement, show: () => void): void => {
  showWrite.set(textarea, show);
};

/**
 * Shows an editor's text and focuses it, at its end; false if it didn't take the focus. Not from
 * an effect: the tab has to be on screen before its textarea can be focused.
 */
export const focusEditor = (textarea: HTMLTextAreaElement): boolean => {
  const show = showWrite.get(textarea);
  if (show) flushSync(show);
  textarea.focus();
  if (document.activeElement !== textarea) return false;
  textarea.setSelectionRange(textarea.value.length, textarea.value.length);
  return true;
};

/**
 * Copies text to the clipboard via `navigator.clipboard.writeText`,
 * with fallback to `document.execCommand("copy")` for non-secure contexts
 * or when the Clipboard API is unavailable.
 */
export const copyToClipboard = async (text: string): Promise<boolean> => {
  let clipboard: Clipboard | undefined;
  try {
    clipboard = navigator.clipboard;
  } catch {
    clipboard = undefined;
  }
  if (clipboard && typeof clipboard.writeText === "function") {
    try {
      await clipboard.writeText(text);
      return true;
    } catch {
      // Fall through to fallback
    }
  }

  try {
    const textArea = document.createElement("textarea");
    textArea.value = text;
    textArea.style.position = "fixed";
    textArea.style.top = "0";
    textArea.style.left = "0";
    textArea.style.width = "1px";
    textArea.style.height = "1px";
    textArea.style.padding = "0";
    textArea.style.border = "none";
    textArea.style.outline = "none";
    textArea.style.boxShadow = "none";
    textArea.style.background = "transparent";
    textArea.style.opacity = "0";
    textArea.setAttribute("readonly", "");
    textArea.setAttribute("aria-hidden", "true");
    document.body.appendChild(textArea);
    textArea.select();
    textArea.setSelectionRange(0, text.length);
    let success = false;
    if (typeof document.execCommand === "function") {
      try {
        success = document.execCommand("copy");
      } catch {
        success = false;
      }
    }
    textArea.remove();
    return success;
  } catch {
    return false;
  }
};

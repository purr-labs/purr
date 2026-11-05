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

export class CopyError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "CopyError";
  }
}

/**
 * Copies text when `textPromise` settles, synchronously claiming a clipboard write
 * during the user gesture if `ClipboardItem` is available (WebKit / Safari / Tauri).
 *
 * If `textPromise` rejects, `copyTextWhenReady` rejects with that same error.
 * If the write fails for another reason, it falls back to `copyToClipboard`.
 */
export const copyTextWhenReady = async (textPromise: Promise<string>): Promise<boolean> => {
  let clipboard: Clipboard | undefined;
  try {
    clipboard = navigator.clipboard;
  } catch {
    clipboard = undefined;
  }

  if (typeof ClipboardItem !== "undefined" && clipboard && typeof clipboard.write === "function") {
    let textError: unknown = null;
    const itemPromise = textPromise
      .then((t) => new Blob([t], { type: "text/plain" }))
      .catch((err: unknown) => {
        textError = err;
        throw err;
      });

    try {
      const item = new ClipboardItem({
        "text/plain": itemPromise,
      });
      await clipboard.write([item]);
      return true;
    } catch {
      if (textError !== null) {
        throw textError;
      }
      // The write itself failed (no delayed-payload support, or refused): copy
      // the text once it is ready through the plain path instead.
      return copyToClipboard(await textPromise);
    }
  }

  const text = await textPromise;
  return await copyToClipboard(text);
};

import {
  useCallback,
  useRef,
  useState,
  type ClipboardEvent,
  type DragEvent,
  type RefObject,
} from "react";

import { failureToast, uploadAttachment } from "../actions.ts";
import { toast } from "../store.ts";
import {
  attachmentMarkdown,
  attachmentRejection,
  filesFromTransfer,
  insertAtCursor,
  replacePlaceholder,
  uploadingPlaceholder,
} from "./attachments.ts";

/**
 * Paste/drag-drop file attachments for a comment textarea.
 *
 * Returns handlers to spread onto the `<textarea>` rather than attaching
 * native listeners the way useMentionAutocomplete does: paste and drop aren't
 * contested by the mentions popup or the global keymap, so there's nothing to
 * pre-empt, and React's synthetic handlers sidestep the mount-timing trap that
 * forced the mentions hook to own its node (the ReviewBar textarea mounts
 * after its hook).
 *
 * The textareas are uncontrolled, so text edits mutate `node.value` and the
 * caret directly — same as the mentions `accept()` path.
 */
export interface UseAttachmentPasteResult {
  handlers: {
    onPaste: (event: ClipboardEvent<HTMLTextAreaElement>) => void;
    onDrop: (event: DragEvent<HTMLTextAreaElement>) => void;
    onDragOver: (event: DragEvent<HTMLTextAreaElement>) => void;
  };
  /** True while at least one upload is in flight, for a busy affordance. */
  uploading: boolean;
}

export interface UseAttachmentPasteOptions {
  /**
   * Called with the textarea's new value after an upload settles. For
   * composers that persist on blur (the ReviewBar body), this is how the
   * swapped-in markdown gets saved when the upload lands after the user has
   * already moved on — otherwise their comment would keep the placeholder.
   */
  onSettled?: (value: string) => void;
}

export const useAttachmentPaste = (
  textareaRef: RefObject<HTMLTextAreaElement | null>,
  { onSettled }: UseAttachmentPasteOptions = {},
): UseAttachmentPasteResult => {
  const [inFlight, setInFlight] = useState(0);
  // Ref-counted so concurrent uploads (a multi-file drop) settle to 0 exactly
  // once, without each completion racing a stale state value.
  const pending = useRef(0);

  const bump = useCallback((delta: number) => {
    pending.current += delta;
    setInFlight(pending.current);
  }, []);

  const handleFiles = useCallback(
    (files: File[]) => {
      const node = textareaRef.current;
      if (!node || files.length === 0) return;
      for (const file of files) {
        const rejection = attachmentRejection(file);
        if (rejection) {
          toast(rejection);
          continue;
        }
        const placeholder = uploadingPlaceholder(file.name);
        const inserted = insertAtCursor(
          node.value,
          node.selectionStart,
          node.selectionEnd,
          placeholder,
        );
        node.value = inserted.value;
        node.selectionStart = inserted.caret;
        node.selectionEnd = inserted.caret;
        node.focus();
        bump(1);
        void (async () => {
          try {
            const url = await uploadAttachment(file);
            if (swap(textareaRef.current, placeholder, attachmentMarkdown(file.name, url))) {
              onSettled?.(textareaRef.current?.value ?? "");
            }
          } catch (error) {
            // Failure removes the placeholder: leaving `![Uploading …]()` in
            // the body would post as a broken image.
            if (swap(textareaRef.current, placeholder, "")) {
              onSettled?.(textareaRef.current?.value ?? "");
            }
            failureToast(`Couldn't attach ${file.name}`, error);
          } finally {
            bump(-1);
          }
        })();
      }
    },
    [bump, onSettled, textareaRef],
  );

  const onPaste = useCallback(
    (event: ClipboardEvent<HTMLTextAreaElement>) => {
      const files = filesFromTransfer(event.clipboardData);
      if (files.length === 0) return;
      // Only claim the paste when it carries files — a normal text paste (or
      // an image copied as both a file and text/html) must still paste text.
      event.preventDefault();
      handleFiles(files);
    },
    [handleFiles],
  );

  const onDrop = useCallback(
    (event: DragEvent<HTMLTextAreaElement>) => {
      const files = filesFromTransfer(event.dataTransfer);
      if (files.length === 0) return;
      event.preventDefault();
      handleFiles(files);
    },
    [handleFiles],
  );

  // Without preventDefault on dragover the browser navigates to the dropped
  // file instead of firing our drop handler.
  const onDragOver = useCallback((event: DragEvent<HTMLTextAreaElement>) => {
    if (Array.from(event.dataTransfer?.types ?? []).includes("Files")) event.preventDefault();
  }, []);

  return { handlers: { onPaste, onDrop, onDragOver }, uploading: inFlight > 0 };
};

/**
 * Applies a completed (or failed) upload to whatever the textarea now holds.
 * The placeholder is located by SEARCH, not by remembered offset, because the
 * user keeps typing during the upload; if it's gone, their edit wins.
 */
const swap = (
  node: HTMLTextAreaElement | null,
  placeholder: string,
  replacement: string,
): boolean => {
  if (!node) return false;
  const next = replacePlaceholder(node.value, placeholder, replacement);
  if (!next) return false;
  const caretWasAtPlaceholder = node.selectionStart >= node.value.indexOf(placeholder);
  node.value = next.value;
  if (caretWasAtPlaceholder) {
    node.selectionStart = next.caret;
    node.selectionEnd = next.caret;
  }
  return true;
};

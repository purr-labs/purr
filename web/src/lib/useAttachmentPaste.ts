import {
  useCallback,
  useRef,
  useState,
  type ClipboardEvent,
  type DragEvent,
  type RefObject,
} from "react";

import { failureToast, uploadAttachment } from "../actions.ts";
import { beginWriteGesture } from "../queries/acting.ts";
import { useCapability } from "../queries/session.ts";
import { toast, useUi } from "../store.ts";
import {
  attachmentMarkdown,
  attachmentRejection,
  filesFromTransfer,
  insertAtCursor,
  newUploadId,
  replacePlaceholder,
  sanitizeAttachmentName,
  uploadingPlaceholder,
} from "./attachments.ts";

import type { PrRefPayload } from "@purr/api-types";
import type { WriteBinding } from "../api.ts";
import { runQueued } from "./inflight.ts";
import { hasDetails } from "./prRef.ts";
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
  /**
   * True while at least one upload is in flight. Every composer MUST disable
   * its submit on this: posting mid-upload sends the literal
   * `![Uploading …]()` placeholder to GitHub and then discards the real URL
   * into an unmounting textarea, leaving an asset that cannot be deleted.
   */
  uploading: boolean;
  /**
   * Records the textarea's current value for composers that persist on blur.
   * Called from their blur handler so that, if the textarea unmounts before an
   * upload settles, the settle still has the exact text the skipped blur would
   * have saved — rather than nothing at all.
   */
  noteValue: (value: string) => void;
  /**
   * Manually attach files (e.g. from an explicit file picker / file input). Absent where the
   * PR's provider takes no uploads, and the composer then offers no attach button.
   */
  attachFiles?: (files: File[] | FileList) => void;
}

/**
 * Where the PR's provider takes no uploads: a paste is the textarea's own, and a dropped file
 * is refused rather than left to the browser, which would navigate to it.
 */
const NO_ATTACHMENT_HANDLERS: UseAttachmentPasteResult["handlers"] = {
  onPaste: () => {},
  onDrop: (event) => {
    if (filesFromTransfer(event.dataTransfer).length > 0) event.preventDefault();
  },
  onDragOver: (event) => {
    if (Array.from(event.dataTransfer?.types ?? []).includes("Files")) event.preventDefault();
  },
};

export interface UseAttachmentPasteOptions {
  /**
   * Called after EVERY upload settles — success, failure, placeholder deleted,
   * or textarea already unmounted — with the best-known resulting text.
   *
   * "Every" is load-bearing. Composers that persist on blur (the ReviewBar
   * body) skip the blur save while an upload is in flight, because saving then
   * would persist a literal `![Uploading …]()`. That skipped save has to be
   * replayed on SOME path or the user's comment is silently destroyed — which
   * is exactly what happened when this only fired on a successful in-DOM swap:
   * closing the drawer mid-upload unmounted the textarea, the swap found no
   * node, and the body was never written at all.
   */
  onSettled?: (value: string, origin: AttachmentOrigin) => void;
  /** Under this key of the registry (inflight.ts), for its PR, an upload is out until it settles. */
  inflightKey?: (pr: PrRefPayload) => string;
}

/**
 * Where a settled upload was pasted or dropped: the tab's PR then and the binding its paste
 * began (`beginWriteGesture`; null when it could not begin), which the upload was sent under. A
 * composer that writes on settle sends its write under that same binding rather than whatever
 * the PR is bound to when the upload ends.
 */
export interface AttachmentOrigin {
  readonly pr: PrRefPayload | null;
  readonly binding: WriteBinding | null;
  /** Where the textarea it was pasted in has gone: that one's text before this settle. Else null. */
  readonly left: string | null;
  /** Whether others are still uploading, each to settle in its turn. */
  readonly more: boolean;
}

export const useAttachmentPaste = (
  textareaRef: RefObject<HTMLTextAreaElement | null>,
  { onSettled, inflightKey }: UseAttachmentPasteOptions = {},
): UseAttachmentPasteResult => {
  // Uploads go to the routed PR (`handleFiles`), so its provider decides whether there are any.
  const offered = useCapability("attachments");
  const [inFlight, setInFlight] = useState(0);
  // Ref-counted so concurrent uploads (a multi-file drop) settle to 0 exactly
  // once, without each completion racing a stale state value.
  const pending = useRef(0);
  /**
   * The last value we know of each textarea. Survives the textarea's unmount, which
   * is the whole point: see `onSettled`. By textarea, as one that closes and opens again is another.
   */
  const lastValues = useRef(new WeakMap<HTMLTextAreaElement, string>());

  const bump = useCallback((delta: number) => {
    pending.current += delta;
    setInFlight(pending.current);
  }, []);

  const noteValue = useCallback(
    (value: string) => {
      if (textareaRef.current) lastValues.current.set(textareaRef.current, value);
    },
    [textareaRef],
  );

  /**
   * Applies one settled upload and always reports the result.
   *
   * `base` prefers the textarea it was pasted in, but falls back to the last value we
   * observed (insertion, a previous settle, or a `noteValue` from the
   * composer's blur) so an upload landing after the textarea unmounted still
   * produces the text the composer needs to persist.
   */
  const settle = useCallback(
    (
      node: HTMLTextAreaElement,
      placeholder: string,
      replacement: string,
      origin: Pick<AttachmentOrigin, "pr" | "binding">,
    ) => {
      // A mention hook's ref still names the node after its component has unmounted.
      const live = textareaRef.current === node && node.isConnected;
      const base = live ? node.value : (lastValues.current.get(node) ?? "");
      const next = replacePlaceholder(base, placeholder, replacement);
      // No match: the user deleted the placeholder mid-upload. Their edit wins
      // — but the composer still needs the settle, because it may be sitting
      // on a blur save it skipped for this upload.
      const value = next?.value ?? base;
      lastValues.current.set(node, value);
      if (live && next) {
        // Capture the caret BEFORE writing `value` — assigning `.value` moves
        // the caret to the end of the text, so reading it afterwards only ever
        // reports that end position.
        const before = { start: node.selectionStart, end: node.selectionEnd };
        node.value = value;
        node.selectionStart = caretAfterReplacement(before.start, next);
        node.selectionEnd = caretAfterReplacement(before.end, next);
      }
      onSettled?.(value, { ...origin, left: live ? null : base, more: pending.current > 1 });
    },
    [onSettled, textareaRef],
  );

  const handleFiles = useCallback(
    (files: File[]) => {
      const node = textareaRef.current;
      if (!node || files.length === 0) return;
      // A tab still opening has no PR to attach to: its upload fails with that reason.
      const tab = useUi.getState().pr;
      const activePr = tab !== null && hasDetails(tab) ? tab : null;
      const gesture = activePr ? beginWriteGesture(activePr) : null;
      const origin = async (): Promise<Pick<AttachmentOrigin, "pr" | "binding">> => ({
        pr: activePr,
        binding: await Promise.resolve(gesture).catch(() => null),
      });
      for (const file of files) {
        const rejection = attachmentRejection(file);
        if (rejection) {
          toast(rejection);
          continue;
        }
        const name = sanitizeAttachmentName(file.name);
        const placeholder = uploadingPlaceholder(name, newUploadId());
        const inserted = insertAtCursor(
          node.value,
          node.selectionStart,
          node.selectionEnd,
          placeholder,
        );
        node.value = inserted.value;
        node.selectionStart = inserted.caret;
        node.selectionEnd = inserted.caret;
        lastValues.current.set(node, inserted.value);
        node.focus();
        bump(1);
        const upload = (async () => {
          try {
            // Serialized through a shared queue: a 20-file drop would
            // otherwise base64 20 files on the main thread at once and fire 20
            // concurrent POSTs (each spawning gh child processes).
            // Bound to the tab's identity now, at the paste or drop: the
            // queue waits inside the upload's PR write.
            const url = await uploadAttachment(file, activePr, enqueueUpload, gesture ?? undefined);
            settle(node, placeholder, attachmentMarkdown(name, url, file.type), await origin());
          } catch (error) {
            // Failure removes the placeholder: leaving `![Uploading …]()` in
            // the body would post as a broken image.
            settle(node, placeholder, "", await origin());
            failureToast(`Couldn't attach ${name}`, error);
          } finally {
            bump(-1);
          }
        })();
        // Started already, so that the queue only waits for it.
        if (inflightKey && activePr) void runQueued(inflightKey(activePr), () => upload);
      }
    },
    [bump, settle, textareaRef, inflightKey],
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

  const attachFiles = useCallback(
    (files: File[] | FileList) => {
      handleFiles(Array.from(files));
    },
    [handleFiles],
  );

  if (!offered) return { handlers: NO_ATTACHMENT_HANDLERS, uploading: inFlight > 0, noteValue };
  return {
    handlers: { onPaste, onDrop, onDragOver },
    uploading: inFlight > 0,
    noteValue,
    attachFiles,
  };
};

/**
 * Where the caret goes after a placeholder is swapped out, given where it was.
 *
 * Three cases, and only the first two were handled before — the old test
 * `caret >= indexOf(placeholder)` is true for a caret ANYWHERE at or after the
 * placeholder, i.e. almost always, so typing past a pending upload had the
 * caret yanked backwards the moment it settled.
 */
export const caretAfterReplacement = (
  caret: number,
  { at, end, caret: replacedTo }: { at: number; end: number; caret: number },
): number => {
  // Inside the placeholder's own span: follow the text that replaced it.
  if (caret >= at && caret <= end) return replacedTo;
  // Before it: untouched.
  if (caret < at) return caret;
  // After it: shift by the length delta, so the caret keeps its position
  // relative to the text the user was actually typing.
  return caret + (replacedTo - end);
};

/**
 * Uploads run one at a time, app-wide. `uploadAttachment` base64-encodes on the
 * main thread (a single 10MB file is already a visible hitch), and each upload
 * costs gh child processes server-side — so a 20-file drop must not become 20
 * simultaneous encodes and POSTs. Serializing keeps the placeholders' settle
 * order predictable too.
 */
let uploadChain: Promise<unknown> = Promise.resolve();

const enqueueUpload = <T>(task: () => Promise<T>): Promise<T> => {
  // Each link waits for the previous one to finish but never inherits its
  // rejection, so one failed upload doesn't poison the rest of the queue.
  const run = uploadChain.then(task, task);
  uploadChain = run.catch(() => undefined);
  return run;
};

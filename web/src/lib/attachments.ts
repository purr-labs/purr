/**
 * Pure helpers for comment attachments — the placeholder/markdown text
 * transforms and the clipboard/drop file extraction. DOM-free so they unit
 * test without jsdom, mirroring the lib/mentions.ts split.
 *
 * The text choreography copies GitHub's exactly: on paste/drop an
 * `![Uploading name…]()` placeholder lands at the caret immediately, and is
 * swapped for `![name](url)` when the upload resolves (or removed on failure).
 */

/** Mirrors the server's cap (src/attachments.ts) so we fail before uploading. */
export const MAX_ATTACHMENT_BYTES = 10 * 1024 * 1024;

/**
 * Mirrors the server's allowlist (src/attachments.ts), SVG deliberately
 * excluded — see the rationale in that file.
 */
export const ALLOWED_CONTENT_TYPES: readonly string[] = [
  "image/png",
  "image/jpeg",
  "image/gif",
  "image/webp",
  "image/bmp",
  "image/tiff",
  "application/pdf",
  "text/plain",
  "text/csv",
  "application/zip",
];

/**
 * The subset of the allowlist that renders inline as an image. Everything else
 * is a document: GitHub links those (`[name](url)`) rather than emitting image
 * markdown that can only ever render broken.
 */
const IMAGE_CONTENT_TYPES: readonly string[] = [
  "image/png",
  "image/jpeg",
  "image/gif",
  "image/webp",
  "image/bmp",
  "image/tiff",
];

export const isImageContentType = (contentType: string): boolean =>
  IMAGE_CONTENT_TYPES.includes(contentType.toLowerCase());

/**
 * Mirrors the server's `sanitizeAttachmentName` (src/attachments.ts) — the
 * two MUST agree, because the server uploads under the sanitized name while
 * the client writes the name into the markdown, and a disagreement means the
 * link text no longer describes the asset. Reducing to `[A-Za-z0-9._-]` also
 * defuses `[`, `]`, `(` and `)` in a filename, which would otherwise produce
 * markdown that never renders — `Screen [1] (final).png`, the default macOS
 * screenshot shape, is exactly that case. A cross-check test in
 * test/attachments.test.ts pins the two implementations together.
 */
export const sanitizeAttachmentName = (name: string): string => {
  const flattened = name.replace(/[^A-Za-z0-9._-]/g, "_").replace(/^[-._]+/, "");
  const trimmed = flattened.slice(0, 128);
  return trimmed.length > 0 ? trimmed : "attachment";
};

/**
 * A process-unique id for one upload, used to anchor its placeholder.
 *
 * The placeholder has to be findable in the textarea after the fact (the user
 * keeps typing during the upload, so a remembered offset goes stale), and
 * `indexOf` on a non-unique string is wrong twice over: two pasted screenshots
 * are both named `image.png`, so their identical placeholders let an
 * out-of-order settle transpose the URLs; and prose that merely LOOKS like a
 * placeholder — someone documenting this very feature — gets clobbered while
 * the real placeholder is orphaned and posts as broken markdown.
 *
 * Counted from the time the page loaded: a draft can hold a placeholder of the page before it.
 */
let uploadSequence = Date.now();
export const newUploadId = (): string => {
  uploadSequence += 1;
  return `purr-upload-${String(uploadSequence)}`;
};

/**
 * The in-flight placeholder. GitHub's is `![Uploading name…]()`; ours carries
 * the upload's unique id in the URL slot (which is empty and inert in GitHub's
 * too) so the swap can find exactly its own placeholder and nothing else. It
 * is never submitted — every composer disables submit while uploading — so the
 * id is transient, user-invisible in effect, and never reaches GitHub.
 */
export const uploadingPlaceholder = (name: string, id: string): string =>
  `![Uploading ${name}…](#${id})`;

/** As `newUploadId` numbers them, by the clock: prose about placeholders has no such number. */
const PLACEHOLDER = /!\[Uploading [^\]\n]*…\]\(#purr-upload-\d{13,}\)/g;

/** The placeholders of the uploads now in flight, whichever textarea or draft holds them. */
const inFlight = new Set<string>();
const listeners = new Set<() => void>();

/** For `useSyncExternalStore`: an upload began or ended, or a textarea took text that may hold one. */
export const subscribeUploads = (listener: () => void): (() => void) => {
  listeners.add(listener);
  return () => listeners.delete(listener);
};
export const uploadsMoved = (): void => {
  for (const listener of listeners) listener();
};
export const uploadStarted = (placeholder: string): void => {
  inFlight.add(placeholder);
  uploadsMoved();
};
export const uploadEnded = (placeholder: string): void => {
  inFlight.delete(placeholder);
  uploadsMoved();
};

/** Whether `text` waits for an upload, begun in this textarea or in one it took the place of. */
export const awaitsUpload = (text: string): boolean =>
  [...inFlight].some((placeholder) => text.includes(placeholder));

/** `text` without the placeholders nothing will replace any more: those of a page that is gone. */
export const withoutDeadUploads = (text: string): string =>
  text.includes("#purr-upload-")
    ? text.replace(PLACEHOLDER, (placeholder) => (inFlight.has(placeholder) ? placeholder : ""))
    : text;

/**
 * The final markdown: an image for image types, a plain link for documents
 * (a PDF or zip as `![…]()` renders broken both in purr and on GitHub).
 * `name` is expected to be already sanitized, so it needs no markdown escaping.
 */
export const attachmentMarkdown = (name: string, url: string, contentType: string): string =>
  isImageContentType(contentType) ? `![${name}](${url})` : `[${name}](${url})`;

/** What a settled upload replaces, and with what ("" when it failed). */
export interface UploadSwap {
  readonly placeholder: string;
  readonly replacement: string;
}

export interface Insertion {
  value: string;
  caret: number;
}

/**
 * Splices `text` over the selection `[start, end)`, returning the new value and
 * the caret position just past the inserted text — the same contract as
 * lib/mentions.ts `insertMention`, since both drive uncontrolled textareas.
 */
export const insertAtCursor = (
  value: string,
  start: number,
  end: number,
  text: string,
): Insertion => {
  const from = Math.max(0, Math.min(start, value.length));
  const to = Math.max(from, Math.min(end, value.length));
  return { value: `${value.slice(0, from)}${text}${value.slice(to)}`, caret: from + text.length };
};

export interface Replacement extends Insertion {
  /** Where the placeholder started in the ORIGINAL value. */
  at: number;
  /** Where the placeholder ended in the ORIGINAL value. */
  end: number;
}

/**
 * Swaps this upload's placeholder for `replacement`, or returns null when it is
 * gone — the user may have edited or cleared the textarea while the upload was
 * in flight, and we must not resurrect their deletion or splice at a stale
 * offset. The placeholder carries a unique id (`newUploadId`), so `indexOf`
 * can only ever find this upload's own marker: never a sibling upload's, and
 * never placeholder-shaped prose the user typed themselves.
 */
export const replacePlaceholder = (
  value: string,
  placeholder: string,
  replacement: string,
): Replacement | null => {
  const at = value.indexOf(placeholder);
  if (at < 0) return null;
  const end = at + placeholder.length;
  return {
    value: `${value.slice(0, at)}${replacement}${value.slice(end)}`,
    caret: at + replacement.length,
    at,
    end,
  };
};

/** Why a file can't be uploaded, or null when it's acceptable. */
export const attachmentRejection = (file: {
  name: string;
  type: string;
  size: number;
}): string | null => {
  if (!ALLOWED_CONTENT_TYPES.includes(file.type.toLowerCase())) {
    return `${file.name || "attachment"}: unsupported file type`;
  }
  if (file.size > MAX_ATTACHMENT_BYTES) return `${file.name || "attachment"}: larger than 10MB`;
  if (file.size === 0) return `${file.name || "attachment"}: file is empty`;
  return null;
};

/**
 * The files carried by a paste or drop. Pasted screenshots arrive as an
 * `image/*` item with an empty `name`, so those get a stable generated one —
 * it becomes the markdown alt text and the uploaded asset's filename.
 */
export const filesFromTransfer = (transfer: DataTransfer | null | undefined): File[] => {
  if (!transfer) return [];
  let files = Array.from(transfer.files ?? []);
  if (files.length === 0 && transfer.items) {
    const fromItems: File[] = [];
    for (const item of Array.from(transfer.items)) {
      if (item.kind === "file") {
        const file = item.getAsFile();
        if (file) fromItems.push(file);
      }
    }
    if (fromItems.length > 0) files = fromItems;
  }
  return files.map((file) => (file.name ? file : namedClipboardFile(file)));
};

const extensionFor = (type: string): string => {
  const subtype = type.split("/")[1] ?? "png";
  return subtype === "svg+xml" ? "svg" : subtype.replace(/[^a-z0-9]/gi, "");
};

const namedClipboardFile = (file: File): File =>
  new File([file], `image.${extensionFor(file.type)}`, { type: file.type });

/** Base64 for the JSON upload body — no `data:` prefix, matching the server. */
export const encodeBase64 = (bytes: ArrayBuffer): string => {
  const view = new Uint8Array(bytes);
  let binary = "";
  // Chunked: String.fromCharCode(...huge) blows the argument limit on big files.
  const CHUNK = 0x8000;
  for (let i = 0; i < view.length; i += CHUNK) {
    binary += String.fromCharCode(...view.subarray(i, i + CHUNK));
  }
  return btoa(binary);
};

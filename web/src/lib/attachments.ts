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

/** Mirrors the server's allowlist (src/attachments.ts). */
export const ALLOWED_CONTENT_TYPES: readonly string[] = [
  "image/png",
  "image/jpeg",
  "image/gif",
  "image/webp",
  "image/svg+xml",
  "image/bmp",
  "image/tiff",
  "application/pdf",
  "text/plain",
  "text/csv",
  "application/zip",
];

/** GitHub's own in-flight placeholder text, including the ellipsis character. */
export const uploadingPlaceholder = (name: string): string => `![Uploading ${name}…]()`;

/** The final markdown image/link reference GitHub inserts on completion. */
export const attachmentMarkdown = (name: string, url: string): string => `![${name}](${url})`;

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

/**
 * Swaps the FIRST occurrence of `placeholder` for `replacement`, or returns
 * null when it is gone — the user may have edited or cleared the textarea
 * while the upload was in flight, and we must not resurrect their deletion or
 * splice the markdown at a stale offset.
 */
export const replacePlaceholder = (
  value: string,
  placeholder: string,
  replacement: string,
): Insertion | null => {
  const at = value.indexOf(placeholder);
  if (at < 0) return null;
  return {
    value: `${value.slice(0, at)}${replacement}${value.slice(at + placeholder.length)}`,
    caret: at + replacement.length,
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
  const files = Array.from(transfer.files ?? []);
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

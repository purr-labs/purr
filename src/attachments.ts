/**
 * Comment attachments — validation for the paste/drag-drop upload path.
 *
 * ## Why this transport (research, 2026-09)
 *
 * GitHub has no *documented* REST/GraphQL API for comment attachments, and
 * for years the only answer was "use the browser". That changed: `gh` 2.99.0
 * ships GA `--attach` on `gh issue comment` / `gh pr comment` / `…create`,
 * and its implementation (cli/cli `internal/attachments/client.go`) uploads to
 *
 *     POST https://uploads.github.com/user-attachments/assets
 *          ?name=&content_type=&repository_id=
 *
 * authenticated with an ORDINARY OAuth token — no browser session cookies.
 * The response is `{"url": "https://github.com/user-attachments/assets/<uuid>"}`,
 * exactly the URL GitHub's own web composer inserts, and it renders in a
 * comment body/preview like any native attachment.
 *
 * So the endpoint is undocumented but no longer unsanctioned: it is the
 * transport behind a first-party GA CLI command reachable with the token purr
 * already has. We therefore drive it *through `gh api`* (see
 * `github.uploadUserAttachmentAsync`) rather than hand-rolling HTTP, so gh
 * owns auth, host resolution (GHES included) and token refresh — if GitHub
 * changes the endpoint, we inherit gh's fix instead of shipping our own.
 *
 * Alternatives evaluated and rejected:
 *  - gists (`gh gist create`): text-oriented; binary/image content is
 *    mangled or refused, and gist raw URLs don't render as attachments.
 *  - draft-release assets: downloads require auth, don't render inline, and
 *    leave a real release object behind in the repo.
 *  - an orphan `purr-attachments` git ref: works with plain git, but
 *    permanently grows the repo and private-repo raw URLs need a token.
 *  - markdown-only (tell the user to paste a URL): the honest fallback we no
 *    longer need, since the above works end-to-end.
 *
 * ## No delete path (on the record)
 *
 * GitHub exposes no endpoint to DELETE a user attachment. An asset that is
 * uploaded but never referenced by a posted comment is therefore orphaned
 * permanently — unlisted and unreachable without its UUID, and (for a private
 * repo) still access-controlled, but not removable. That applies to a failed
 * send after a successful upload, to a draft the user abandons, and to the two
 * assets this layer's live verification minted. We accept it: the alternative
 * is either no attachments at all or a transport that litters the repo itself
 * (a branch/ref or a release), which is strictly worse and also permanent.
 *
 * Offline: attachments are NOT outboxed. An upload is a blob transfer with no
 * meaningful local-replay story (the markdown must reference a URL that only
 * the server can mint), so the route fails fast with the standard offline
 * 503 and the client toasts it. Comment *text* remains outboxed as before.
 */

/** GitHub's own cap for images/GIFs in comments. */
export const MAX_ATTACHMENT_BYTES = 10 * 1024 * 1024;

/**
 * Accepted content types: the image formats GitHub renders inline, plus the
 * common documents it accepts as links. Deliberately an allowlist — the
 * bytes go to a GitHub-hosted URL under the user's account.
 *
 * ## Why no SVG (deliberate, and narrower than GitHub)
 *
 * GitHub itself accepts `image/svg+xml` in comments; we do not. SVG is the one
 * script-capable format on the list, and an upload here mints a PERMANENT,
 * publicly-addressable `github.com/user-attachments/assets/<uuid>` URL
 * attributed to the user's own account, with no delete endpoint to undo it (see
 * the note above). purr's own rendering is safe either way — attachments render
 * through `<img src>`, which never executes embedded script — so the risk isn't
 * to us; it's that a hostile file reaching a composer (a crafted clipboard, a
 * drag from a malicious page) would leave an undeletable script-carrying URL
 * signed by the user. Screenshots in code review are raster, so the cost of
 * dropping SVG is near zero and it removes the whole class.
 *
 * The declared content type is otherwise ADVISORY: we don't sniff magic bytes,
 * so a caller can label a zip `image/png`. That's deliberate — with SVG gone,
 * a mismatch just renders as a broken image, and the bytes are the user's own
 * file going to the user's own account. It is not a trust boundary we defend.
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

/** Thrown for a malformed or disallowed attachment; the route maps it to a 400. */
export class AttachmentError extends Error {}

/** Only base64 proper — reject data: URLs, whitespace-mangled, or url-safe input. */
const BASE64 = /^[A-Za-z0-9+/]*={0,2}$/;

/**
 * A filename safe to write into a temp dir and hand to gh as `--input`:
 * no directory separators, no leading dash or dot, no control characters.
 * GitHub renames odd names anyway; this is about our own filesystem call.
 */
export const sanitizeAttachmentName = (name: string): string => {
  const flattened = name.replace(/[^A-Za-z0-9._-]/g, "_").replace(/^[-._]+/, "");
  const trimmed = flattened.slice(0, 128);
  return trimmed.length > 0 ? trimmed : "attachment";
};

export interface ValidatedAttachment {
  name: string;
  contentType: string;
  bytes: Buffer;
}

/**
 * Decodes and vets one attachment: base64 well-formedness, the content-type
 * allowlist, and the 10MB cap measured on the DECODED bytes (a client could
 * otherwise smuggle 13MB of base64 past a payload-length check).
 */
export const validateAttachment = (input: {
  name: string;
  contentType: string;
  data: string;
}): ValidatedAttachment => {
  const contentType = input.contentType.trim().toLowerCase();
  if (!ALLOWED_CONTENT_TYPES.includes(contentType)) {
    throw new AttachmentError(`unsupported attachment type: ${input.contentType}`);
  }
  if (!BASE64.test(input.data)) throw new AttachmentError("data must be base64");
  const bytes = Buffer.from(input.data, "base64");
  if (bytes.byteLength === 0) throw new AttachmentError("attachment is empty");
  if (bytes.byteLength > MAX_ATTACHMENT_BYTES) {
    throw new AttachmentError(
      `attachment is too large: ${String(bytes.byteLength)} bytes exceeds the ${String(MAX_ATTACHMENT_BYTES)}-byte limit`,
    );
  }
  return { name: sanitizeAttachmentName(input.name), contentType, bytes };
};

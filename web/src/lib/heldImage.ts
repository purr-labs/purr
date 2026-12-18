/**
 * Images the server holds (`AssetUrlDisposition` `held`): on a third-party host, loaded only when
 * the reader asks, since loading one tells that host the reader's address.
 *
 * Every rendered image carries a key naming it by its URLs as written (`IMAGE_KEY_ATTR`), the
 * same before the server answers and after: a rendered diff pairs images by it. A held image is
 * left with no source; its mark then also names the candidate its Load offers, so the URL itself
 * never reaches an attribute.
 */

/**
 * A resolver's answer for an image the reader is offered: the URL as judged, its Load; or, when
 * the server's answer could not be read (`unavailable`), a Retry.
 */
export interface HeldImage {
  readonly held: { readonly url: string; readonly unavailable?: true };
}

/** A render pass's answer for one image: a source to load, one held for the reader, or none. */
export type ResolvedImage = string | HeldImage | null;

/** The attribute carrying an image's mark (`IMAGE_MARK`). */
export const IMAGE_KEY_ATTR = "data-purr-image-key";

/** A key's shape. */
export const IMAGE_KEY = /^[0-9a-f]{16}$/;

/**
 * A mark's shape: the image's key (a key of its candidates' keys), then, when it is held, the key
 * of the URL its Load offers. Only the second key is ever looked up as a URL's (`offeredKeyOf`).
 * Anything else in the attribute is dropped by every sanitize pass.
 */
export const IMAGE_MARK = /^[0-9a-f]{16}(?: [0-9a-f]{16})?$/;

/** The key of the URL a held image's Load offers (its mark's second), or null when it is not held. */
export const offeredKeyOf = (mark: string): string | null =>
  IMAGE_MARK.test(mark) ? (mark.split(" ")[1] ?? null) : null;

const hex8 = (n: number): string => (n >>> 0).toString(16).padStart(8, "0");

/**
 * A URL's key: a 64-bit hash (cyrb53's mixing, both 32-bit lanes kept) as 16 lowercase hex
 * digits. Not a secret and not a security boundary: it only finds the URL again within the block
 * that rendered it.
 */
export const imageKeyOf = (url: string): string => {
  let h1 = 0xdeadbeef;
  let h2 = 0x41c6ce57;
  for (let i = 0; i < url.length; i++) {
    const c = url.charCodeAt(i);
    h1 = Math.imul(h1 ^ c, 2654435761);
    h2 = Math.imul(h2 ^ c, 1597334677);
  }
  h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507) ^ Math.imul(h2 ^ (h2 >>> 13), 3266489909);
  h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507) ^ Math.imul(h1 ^ (h1 >>> 13), 3266489909);
  return hex8(h2) + hex8(h1);
};

/** An image's key, from its candidates' keys (the URLs as written), in order. */
export const imageKeyOfCandidates = (keys: readonly string[]): string => imageKeyOf(keys.join(" "));

export const isHeldImage = (r: ResolvedImage): r is HeldImage =>
  typeof r === "object" && r !== null && "held" in r;

/**
 * Images the server holds (`AssetUrlDisposition` `held`): on a third-party host, loaded only when
 * the reader asks, since loading one tells that host the reader's address. The rendered `<img>`
 * carries no source, only a key naming its URL, so the URL itself never reaches an attribute.
 */

/** A resolver's answer for a held image: its host, and the URL as judged. */
export interface HeldImage {
  readonly held: { readonly host: string; readonly url: string };
}

/** A render pass's answer for one image: a source to load, a held image, or none (no source). */
export type ResolvedImage = string | HeldImage | null;

/** The attribute naming a held image's key on its source-less `<img>`. */
export const HELD_ATTR = "data-purr-held";

/** A key's shape. */
export const HELD_KEY = /^[0-9a-f]{16}$/;

/**
 * A marker's shape: the image's key (from all its held candidates, so the same in every pass:
 * two images with one key have the same candidates, and so offer the same), then, when its Load
 * offers another candidate, that candidate's key. Anything else in the attribute is dropped by
 * every sanitize pass.
 */
export const HELD_MARK = /^[0-9a-f]{16}(?: [0-9a-f]{16})?$/;

/** The key a marker's Load offers: its second key, or its only one. */
export const offeredKeyOf = (mark: string): string => mark.split(" ").at(-1) ?? "";

const hex8 = (n: number): string => (n >>> 0).toString(16).padStart(8, "0");

/**
 * A held URL's key: a 64-bit hash (cyrb53's mixing, both 32-bit lanes kept) as 16 lowercase hex
 * digits. Not a secret and not a security boundary: it only finds the URL again within the block
 * that rendered it.
 */
export const heldKeyOf = (url: string): string => {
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

export const isHeldImage = (r: ResolvedImage): r is HeldImage =>
  typeof r === "object" && r !== null && "held" in r;

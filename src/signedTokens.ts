// Capability tokens signed with a key this process holds alone: a token is the base64url JSON of
// what it names, a `.`, and its HMAC-SHA256. Only the process that minted one redeems it, so a
// restart retires every one. They are purr's own tokens, never a GitHub credential.

import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";

export interface SignedTokens<T> {
  mint(payload: T): string;
  /** What `text` names, or null unless this process minted it, unaltered. */
  redeem(text: string): T | null;
}

/**
 * Tokens naming a `T`, signed with `key` (a fresh random key by default). `isT` admits what a
 * token redeems to; `mint` signs `payload` exactly as given, so a caller passes only its fields.
 */
export const createSignedTokens = <T>(
  isT: (value: unknown) => value is T,
  key: Buffer = randomBytes(32),
): SignedTokens<T> => {
  const sign = (payload: string): Buffer => createHmac("sha256", key).update(payload).digest();
  return {
    mint: (payload) => {
      const encoded = Buffer.from(JSON.stringify(payload)).toString("base64url");
      return `${encoded}.${sign(encoded).toString("base64url")}`;
    },
    redeem: (text) => {
      const [payload, mac, ...rest] = text.split(".");
      if (payload === undefined || mac === undefined || rest.length > 0) return null;
      const given = Buffer.from(mac, "base64url");
      const expected = sign(payload);
      if (given.length !== expected.length || !timingSafeEqual(given, expected)) return null;
      let parsed: unknown;
      try {
        parsed = JSON.parse(Buffer.from(payload, "base64url").toString("utf8"));
      } catch {
        return null;
      }
      return isT(parsed) ? parsed : null;
    },
  };
};

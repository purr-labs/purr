// The tokens a PR's minted asset URLs carry (`/api/pr/<change>/asset/<token>`): each names one
// asset URL, the PR it was minted for and the binding incarnation the content it came from was
// read under, signed with a key this process holds alone. A token is only ever redeemed by the
// process that minted it, so a restart retires every one.

import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";

/** What a minted asset URL names. */
export interface AssetToken {
  /** The asset's URL, admitted by the asset policy when minted. */
  readonly url: string;
  /** The PR's key (`refKey`). */
  readonly change: string;
  /** The PR's binding incarnation the content was read under. */
  readonly incarnation: number;
}

export interface AssetTokens {
  mint(token: AssetToken): string;
  /** What `text` names, or null unless this process minted it, unaltered. */
  redeem(text: string): AssetToken | null;
  /** A stable tag of `text` (its answer's ETag): it changes with the token, and only then. */
  tag(text: string): string;
}

const isToken = (value: unknown): value is AssetToken =>
  typeof value === "object" &&
  value !== null &&
  "url" in value &&
  typeof value.url === "string" &&
  "change" in value &&
  typeof value.change === "string" &&
  "incarnation" in value &&
  typeof value.incarnation === "number";

/** A process's asset tokens, signed with `key` (a fresh random key by default). */
export const createAssetTokens = (key: Buffer = randomBytes(32)): AssetTokens => {
  const sign = (payload: string): Buffer => createHmac("sha256", key).update(payload).digest();
  return {
    mint: ({ url, change, incarnation }) => {
      const payload = Buffer.from(JSON.stringify({ url, change, incarnation })).toString(
        "base64url",
      );
      return `${payload}.${sign(payload).toString("base64url")}`;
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
      return isToken(parsed)
        ? { url: parsed.url, change: parsed.change, incarnation: parsed.incarnation }
        : null;
    },
    tag: (text) => createHash("sha256").update(text).digest("base64url").slice(0, 32),
  };
};

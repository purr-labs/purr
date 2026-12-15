// The tokens a PR's minted asset URLs carry (`/api/pr/<change>/asset/<token>`): each names one
// asset URL, the PR it was minted for and the binding incarnation the content it came from was
// read under, signed with a key this process holds alone. A token is only ever redeemed by the
// process that minted it, so a restart retires every one.

import { createSignedTokens } from "./signedTokens.ts";

/** What a minted asset URL names. */
export interface AssetToken {
  /** The asset's URL, admitted by the asset policy when minted. */
  readonly url: string;
  /** The PR's key (`legacyKey`). */
  readonly change: string;
  /** The PR's binding incarnation the content was read under. */
  readonly incarnation: string;
}

export interface AssetTokens {
  mint(token: AssetToken): string;
  /** What `text` names, or null unless this process minted it, unaltered. */
  redeem(text: string): AssetToken | null;
}

const isToken = (value: unknown): value is AssetToken =>
  typeof value === "object" &&
  value !== null &&
  "url" in value &&
  typeof value.url === "string" &&
  "change" in value &&
  typeof value.change === "string" &&
  "incarnation" in value &&
  typeof value.incarnation === "string";

/** A process's asset tokens, signed with `key` (a fresh random key by default). */
export const createAssetTokens = (key?: Buffer): AssetTokens => {
  const tokens = createSignedTokens(isToken, key);
  return {
    mint: ({ url, change, incarnation }) => tokens.mint({ url, change, incarnation }),
    redeem: (text) => {
      const named = tokens.redeem(text);
      return named === null
        ? null
        : { url: named.url, change: named.change, incarnation: named.incarnation };
    },
  };
};

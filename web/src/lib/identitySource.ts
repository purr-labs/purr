import type { IdentityPayload } from "@purr/api-types";
import { toast } from "../store.ts";

export type IdentitySource = IdentityPayload["source"];

/** How a source reads in a sentence ("… purr now uses GitHub CLI."). */
export const SOURCE_NAME: Record<IdentitySource, string> = {
  gh: "GitHub CLI",
  app: "purr's sign-in",
  token: "personal access token",
};

/** A sign-in that took the place of the same user's identity from another source says so. */
export const toastIfReplaced = (result: {
  login: string | null;
  source: IdentitySource | null;
  replaced?: { source: IdentitySource } | null;
}): void => {
  if (!result.replaced || !result.login || !result.source) return;
  toast(
    `@${result.login} was signed in via ${SOURCE_NAME[result.replaced.source]}; purr now uses ${SOURCE_NAME[result.source]}.`,
  );
};

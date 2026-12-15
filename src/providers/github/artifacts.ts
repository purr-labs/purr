// GitHub's wire shapes for PR artifacts, validated and mapped to the provider's neutral ones.
// A malformed item fails closed: it is skipped (null) and the first one is logged.

import { z } from "zod";
import type { ArtifactActor, ArtifactFormat } from "@purr/api-types";
import type { ProviderArtifact, ProviderArtifactVersion } from "../operations.ts";

const actor = z.object({ login: z.string(), type: z.string().nullish() }).nullish();
const timestamp = z.string().nullish();

const wireArtifact = z.object({
  id: z.union([z.number(), z.string()]),
  number: z.number().int().nullish(),
  type: z.string().nullish(),
  name: z.string(),
  body: z.string(),
  commit_oid: z.string().nullish(),
  creator: actor,
  updated_by_actor: actor,
  created_at: timestamp,
  updated_at: timestamp,
});

const wireVersion = z.object({
  version: z.number().int(),
  name: z.string(),
  body: z.string(),
  commit_oid: z.string().nullish(),
  created_at: timestamp,
  actor,
});

const actorOf = (user: z.infer<typeof actor>): ArtifactActor | null =>
  user ? { login: user.login, isBot: user.type === "Bot" } : null;

const formatOf = (type: string | null | undefined): ArtifactFormat => {
  switch (type) {
    case undefined:
    case null:
    case "generic":
    // Undocumented; GitHub's frontend renders it exactly like `generic` (spec §2.1).
    case "plan":
      return "markdown";
    case "embedded_html":
      return "html";
    default:
      return "unsupported";
  }
};

let loggedArtifact = false;
let loggedVersion = false;

/** One list item, or null (logged once) when it is not the shape GitHub documents. */
export const mapArtifact = (
  raw: unknown,
  web: string,
  repo: string,
  prNumber: number,
): ProviderArtifact | null => {
  const parsed = wireArtifact.safeParse(raw);
  if (!parsed.success) {
    if (!loggedArtifact) {
      loggedArtifact = true;
      console.error("purr: skipping a malformed PR artifact from GitHub:", parsed.error.message);
    }
    return null;
  }
  const a = parsed.data;
  return {
    id: String(a.id),
    number: a.number ?? null,
    format: formatOf(a.type),
    name: a.name,
    body: a.body,
    commitOid: a.commit_oid ?? null,
    creator: actorOf(a.creator),
    updatedBy: actorOf(a.updated_by_actor),
    createdAt: a.created_at ?? null,
    updatedAt: a.updated_at ?? null,
    webUrl:
      a.number == null
        ? null
        : `${web.replace(/\/+$/, "")}/${repo}/pull/${prNumber}/artifacts/${a.number}`,
  };
};

/** One history version, or null (logged once) when it is not the documented shape. */
export const mapArtifactVersion = (raw: unknown): ProviderArtifactVersion | null => {
  const parsed = wireVersion.safeParse(raw);
  if (!parsed.success) {
    if (!loggedVersion) {
      loggedVersion = true;
      console.error(
        "purr: skipping a malformed artifact version from GitHub:",
        parsed.error.message,
      );
    }
    return null;
  }
  const v = parsed.data;
  return {
    version: v.version,
    name: v.name,
    body: v.body,
    commitOid: v.commit_oid ?? null,
    createdAt: v.created_at ?? null,
    author: actorOf(v.actor),
  };
};

import { createHash } from "node:crypto";
import type { ProviderArtifact } from "../providers/operations.ts";

/** SHA-256 hex of an artifact body. */
export const bodyHash = (body: string): string => createHash("sha256").update(body).digest("hex");

/**
 * Content identity of one published version. `updated_at` alone is not
 * enough: Review guide v2 and v3 share a timestamp with different bodies.
 * Two versions with the same fingerprint have the same content.
 */
export const artifactFingerprint = (a: ProviderArtifact): string =>
  createHash("sha256")
    .update(JSON.stringify([a.id, a.updatedAt, a.commitOid, a.format, a.name, bodyHash(a.body)]))
    .digest("base64url")
    .slice(0, 22);

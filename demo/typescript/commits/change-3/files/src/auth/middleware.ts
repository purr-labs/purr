import { parseTtlMs, readCached, writeCached } from "../cache/ttlStore.ts";
import type { SessionClaims, TtlStore } from "../cache/types.ts";
import { verifySessionClaims } from "./validator.ts";

export function extractBearerToken(headerValue: string | undefined): string | null {
  if (!headerValue) return null;
  const trimmed = headerValue.trim();
  if (!trimmed.toLowerCase().startsWith("bearer ")) return null;
  const raw = trimmed.slice(7).trim();
  return raw.length > 0 ? raw : null;
}

export function authenticateRequest(
  headerValue: string | undefined,
  cache: TtlStore<SessionClaims>,
  nowMs: number,
): SessionClaims | null {
  const rawToken = extractBearerToken(headerValue);
  if (!rawToken) return null;

  const cached = readCached(cache, rawToken, nowMs);
  if (cached) return cached;

  const verified = verifySessionClaims(rawToken, nowMs);
  if (!verified) return null;

  const ttlMs = parseTtlMs(verified.expiresAtMs - nowMs, cache.defaultTtlMs);
  writeCached(cache, rawToken, verified, ttlMs, nowMs);
  return verified;
}

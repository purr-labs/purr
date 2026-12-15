import type { SessionClaims } from "../cache/types.ts";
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
  nowMs: number,
): SessionClaims | null {
  const rawToken = extractBearerToken(headerValue);
  if (!rawToken) return null;
  return verifySessionClaims(rawToken, nowMs);
}

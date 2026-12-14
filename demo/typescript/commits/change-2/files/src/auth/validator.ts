import type { SessionClaims } from "../cache/types.ts";

const CLOCK_SKEW_BUDGET_MS = 15_000;

export function verifySessionClaims(rawToken: string, nowMs: number): SessionClaims | null {
  const segments = rawToken.split(".");
  if (segments.length !== 3) return null;
  let decoded: Record<string, unknown>;
  try {
    decoded = JSON.parse(Buffer.from(segments[1] ?? "", "base64url").toString("utf8"));
  } catch {
    return null;
  }
  const userId = typeof decoded.sub === "string" ? decoded.sub : "";
  const orgId = typeof decoded.org === "string" ? decoded.org : "";
  const issuedAtMs = typeof decoded.iat === "number" ? decoded.iat * 1000 : Number.NaN;
  const expiresAtMs = typeof decoded.exp === "number" ? decoded.exp * 1000 : Number.NaN;
  if (!userId || !orgId || !Number.isFinite(issuedAtMs) || !Number.isFinite(expiresAtMs)) {
    return null;
  }
  if (issuedAtMs > nowMs + CLOCK_SKEW_BUDGET_MS) return null;
  if (nowMs >= expiresAtMs) return null;
  const scopes = Array.isArray(decoded.scopes)
    ? decoded.scopes.filter((item): item is string => typeof item === "string")
    : [];
  return {
    userId,
    orgId,
    issuedAtMs,
    expiresAtMs,
    scopes,
    tokenFingerprint: rawToken.slice(0, 8),
  };
}

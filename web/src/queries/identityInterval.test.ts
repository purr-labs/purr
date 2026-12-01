import { describe, expect, it } from "vitest";
import type { PrIdentitiesPayload } from "@purr/api-types";
import { computeIdentityInterval, MAX_TIMER_DELAY_MS } from "./identity.ts";

const payload = (nextAttemptAt: string | null): PrIdentitiesPayload => ({
  identities: {},
  remote: { status: "offline" },
  nextAttemptAt,
});

const now = (): number => Date.parse("2026-01-01T00:00:00Z");

describe("computeIdentityInterval", () => {
  it("waits until the server's next attempt, at least a second", () => {
    expect(computeIdentityInterval(payload("2026-01-01T00:05:00Z"), undefined, now)).toBe(300_000);
    expect(computeIdentityInterval(payload("2025-12-31T00:00:00Z"), undefined, now)).toBe(1_000);
  });

  it("pauses without a next attempt", () => {
    expect(computeIdentityInterval(payload(null), undefined, now)).toBe(false);
    expect(computeIdentityInterval(undefined, undefined, now)).toBe(false);
  });

  // A timer delay above 2^31 - 1 ms fires at once, so a far next attempt (a server clock ahead
  // of the browser's) became a refetch storm.
  it("keeps a server deadline beyond the degraded cap", () => {
    expect(computeIdentityInterval(payload("2026-01-01T00:20:00Z"), undefined, now)).toBe(
      1_200_000,
    );
  });

  it("never returns a delay a timer would overflow", () => {
    const far = computeIdentityInterval(payload("2027-01-01T00:00:00Z"), undefined, now);
    expect(far).toBe(MAX_TIMER_DELAY_MS);
  });
});

import { describe, expect, it } from "vitest";
import type { ListHost } from "@purr/api-types";
import { computeIdentityInterval, MAX_TIMER_DELAY_MS } from "./identity.ts";

const answered = (host: string, nextAttemptAt?: string): ListHost => ({
  host,
  status: "ok",
  remote: { status: "offline", ...(nextAttemptAt === undefined ? {} : { nextAttemptAt }) },
});
const one = (nextAttemptAt?: string): ListHost[] => [answered("github.com", nextAttemptAt)];

const now = (): number => Date.parse("2026-01-01T00:00:00Z");

describe("computeIdentityInterval", () => {
  it("waits until the server's next attempt, at least a second", () => {
    expect(computeIdentityInterval(one("2026-01-01T00:05:00Z"), now)).toBe(300_000);
    expect(computeIdentityInterval(one("2025-12-31T00:00:00Z"), now)).toBe(1_000);
  });

  it("pauses without a next attempt", () => {
    expect(computeIdentityInterval(one(), now)).toBe(false);
    expect(computeIdentityInterval(undefined, now)).toBe(false);
  });

  // A timer delay above 2^31 - 1 ms fires at once, so a far next attempt (a server clock ahead
  // of the browser's) became a refetch storm.
  it("keeps a server deadline beyond the degraded cap", () => {
    expect(computeIdentityInterval(one("2026-01-01T00:20:00Z"), now)).toBe(1_200_000);
  });

  it("never returns a delay a timer would overflow", () => {
    expect(computeIdentityInterval(one("2027-01-01T00:00:00Z"), now)).toBe(MAX_TIMER_DELAY_MS);
  });

  it("goes by the first of several servers, also one that is late", () => {
    const later = answered("github.com", "2026-01-01T00:20:00Z");
    const sooner = answered("ghe.example.com", "2026-01-01T00:05:00Z");
    expect(computeIdentityInterval([later, sooner], now)).toBe(300_000);
    const late: ListHost = { host: "ghe.example.com", status: "loading", retryAfterMs: 2_000 };
    expect(computeIdentityInterval([later, late], now)).toBe(2_000);
  });
});

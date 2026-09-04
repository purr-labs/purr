import { describe, expect, it } from "vitest";

import { exactTime, relativeTime, relativeTimeLong } from "./time.ts";

describe("relativeTime", () => {
  const now = Date.parse("2026-08-31T12:00:00Z");
  const at = (iso: string): string => relativeTime(iso, now);

  it("covers the unit ladder", () => {
    expect(at("2026-08-31T11:59:50Z")).toBe("just now");
    expect(at("2026-08-31T11:55:00Z")).toBe("5m ago");
    expect(at("2026-08-31T09:00:00Z")).toBe("3h ago");
    expect(at("2026-08-29T12:00:00Z")).toBe("2d ago");
    expect(at("2026-06-30T12:00:00Z")).toBe("2mo ago");
    expect(at("2024-08-31T12:00:00Z")).toBe("2y ago");
  });

  it("treats future timestamps as just now and garbage as empty", () => {
    expect(at("2026-09-01T12:00:00Z")).toBe("just now");
    expect(at("not-a-date")).toBe("");
  });
});

/**
 * `relativeTime` used to FLOOR each unit independently off the raw second
 * count, while `relativeTimeLong` ROUNDS, cascading each unit off the
 * previous one already rounded — so the exact same review instant read
 * "1d ago" in the pill popover and "2 days ago" on the comment card
 * (confirmed live). Both are unified on rounding now; this table pins the
 * three boundaries where the two diverged: 23h (no day-rollover, both
 * agree on 23), 36h and 47h (both cross into "2 days" once rounded, where
 * the old flooring `relativeTime` stayed at "1d ago").
 */
describe("relativeTime and relativeTimeLong agree at the day boundaries (unified rounding)", () => {
  const now = Date.parse("2026-09-03T00:00:00Z");
  const hoursAgoIso = (hours: number): string =>
    new Date(now - hours * 60 * 60 * 1000).toISOString();

  it.each([
    [23, "23h ago", "23 hours ago"],
    [36, "2d ago", "2 days ago"],
    [47, "2d ago", "2 days ago"],
  ] as const)("%dh ago reads %j short and %j long", (hours, expectedShort, expectedLong) => {
    const iso = hoursAgoIso(hours);
    expect(relativeTime(iso, now)).toBe(expectedShort);
    expect(relativeTimeLong(iso, now)).toBe(expectedLong);
  });
});

describe("relativeTimeLong", () => {
  const now = Date.parse("2026-08-31T12:00:00Z");
  const at = (iso: string): string => relativeTimeLong(iso, now);

  it("spells out minutes and hours", () => {
    expect(at("2026-08-31T11:59:50Z")).toBe("just now");
    expect(at("2026-08-31T11:57:00Z")).toBe("3 minutes ago");
    expect(at("2026-08-31T11:59:00Z")).toBe("1 minute ago");
    expect(at("2026-08-31T09:00:00Z")).toBe("3 hours ago");
  });

  it("says yesterday for exactly one day", () => {
    expect(at("2026-08-30T12:00:00Z")).toBe("yesterday");
  });

  it("spells out days, months, and years", () => {
    expect(at("2026-08-29T12:00:00Z")).toBe("2 days ago");
    expect(at("2026-06-30T12:00:00Z")).toBe("2 months ago");
    expect(at("2024-08-31T12:00:00Z")).toBe("2 years ago");
  });

  it("treats future timestamps as just now and garbage as empty", () => {
    expect(at("2026-09-01T12:00:00Z")).toBe("just now");
    expect(at("not-a-date")).toBe("");
  });
});

describe("exactTime", () => {
  it("formats like GitHub's tooltip", () => {
    expect(exactTime("2026-09-01T10:23:00Z")).toBe("Sep 1, 2026, 10:23 AM GMT+0");
  });

  it("pads minutes and keeps AM/PM", () => {
    expect(exactTime("2026-01-05T00:05:00Z")).toBe("Jan 5, 2026, 12:05 AM GMT+0");
  });

  it("is empty for unparseable input", () => {
    expect(exactTime("not-a-date")).toBe("");
  });

  // The suite pins TZ=UTC (web/src/test/setup.ts) so the assertions above can
  // use a literal "GMT+0" — but that pin is an environmental assumption, not
  // something this test file controls. This assertion derives its expected
  // offset from `Date.getTimezoneOffset()` at run time instead of hardcoding
  // one, so `exactTime`'s offset math stays covered even under a different
  // (or lost) TZ pin.
  it("carries a GMT offset matching the runtime's actual timezone offset", () => {
    const date = new Date("2026-09-01T10:23:00Z");
    const offsetMinutes = -date.getTimezoneOffset();
    const sign = offsetMinutes >= 0 ? "+" : "-";
    const hours = Math.floor(Math.abs(offsetMinutes) / 60);
    const minutes = Math.abs(offsetMinutes) % 60;
    const expectedOffset =
      minutes === 0
        ? `GMT${sign}${hours}`
        : `GMT${sign}${hours}:${String(minutes).padStart(2, "0")}`;
    expect(exactTime("2026-09-01T10:23:00Z").endsWith(expectedOffset)).toBe(true);
  });
});

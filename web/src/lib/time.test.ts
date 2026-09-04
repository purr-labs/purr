import { describe, expect, it } from "vitest";

import { relativeTime } from "./time.ts";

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

import { describe, expect, it } from "vitest";

import { formatBytes } from "./storageFormat.ts";

describe("formatBytes", () => {
  it("renders human sizes, matching the CLI's own formatter", () => {
    expect(formatBytes(0)).toBe("0 B");
    expect(formatBytes(512)).toBe("512 B");
    expect(formatBytes(2048)).toBe("2.0 KB");
    expect(formatBytes(2.7 * 1024 * 1024)).toBe("2.7 MB");
    expect(formatBytes(2 * 1024 * 1024 * 1024)).toBe("2.0 GB");
  });

  it("never goes negative for a zero or negative byte count", () => {
    expect(formatBytes(-5)).toBe("0 B");
  });
});

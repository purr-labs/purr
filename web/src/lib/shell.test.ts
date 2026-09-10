import { afterEach, describe, expect, it } from "vitest";

import { isDesktopShell } from "./shell.ts";

describe("isDesktopShell", () => {
  afterEach(() => {
    delete document.documentElement.dataset.shell;
  });

  it("returns true when data-shell is 'desktop'", () => {
    document.documentElement.dataset.shell = "desktop";
    expect(isDesktopShell()).toBe(true);
  });

  it("returns false when data-shell is absent", () => {
    expect(isDesktopShell()).toBe(false);
  });

  it("returns false when data-shell is set to an unrecognized value", () => {
    document.documentElement.dataset.shell = "browser";
    expect(isDesktopShell()).toBe(false);
  });
});

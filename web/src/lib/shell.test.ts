import { afterEach, describe, expect, it } from "vitest";

import { isDesktopShell, isMacDesktopShell } from "./shell.ts";

describe("isDesktopShell / isMacDesktopShell", () => {
  afterEach(() => {
    delete document.documentElement.dataset.shell;
    delete document.documentElement.dataset.platform;
  });

  it("returns true when data-shell is 'desktop'", () => {
    document.documentElement.dataset.shell = "desktop";
    expect(isDesktopShell()).toBe(true);
    expect(isMacDesktopShell()).toBe(false);
  });

  it("isMacDesktopShell returns true only when data-shell='desktop' and data-platform='macos'", () => {
    document.documentElement.dataset.platform = "macos";
    expect(isMacDesktopShell()).toBe(false);
    document.documentElement.dataset.shell = "desktop";
    expect(isMacDesktopShell()).toBe(true);
  });

  it("returns false when data-shell is absent", () => {
    expect(isDesktopShell()).toBe(false);
  });

  it("returns false when data-shell is set to an unrecognized value", () => {
    document.documentElement.dataset.shell = "browser";
    expect(isDesktopShell()).toBe(false);
  });
});

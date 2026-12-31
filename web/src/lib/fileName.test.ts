import { describe, expect, it } from "vitest";

import { baseName, splitName } from "./fileName.ts";

describe("the name of a file", () => {
  it("is what comes after its folders", () => {
    expect(baseName("web/src/walk.ts")).toBe("walk.ts");
    expect(baseName("README")).toBe("README");
  });

  it.each([
    ["GuideBar.tsx", ["Guide", "Bar.tsx"]],
    ["GuideBar.test.tsx", ["Guide", "Bar.test.tsx"]],
    ["a.ts", ["", "a.ts"]],
    ["Dockerfile", ["Dockerfile", ""]],
    [".gitignore", ["", ".gitignore"]],
  ])("keeps the end of %s, that tells it from its test", (name, parts) => {
    expect(splitName(name)).toEqual(parts);
  });
});

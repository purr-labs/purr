import { describe, expect, it } from "vitest";

import { baseName, namesApart, splitName } from "./fileName.ts";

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

  it("takes as many of its folders as tell it from the others called the same", () => {
    const paths = [
      "versions.tf",
      "examples/karpenter/versions.tf",
      "examples/fargate/versions.tf",
      "tests/fargate/versions.tf",
      "fargate/versions.tf",
      "main.tf",
      "examples/karpenter/main.tf.json",
      "main.tf",
    ];
    expect([...namesApart(paths)]).toEqual([
      ["versions.tf", "versions.tf"],
      ["examples/karpenter/versions.tf", "karpenter/versions.tf"],
      ["examples/fargate/versions.tf", "examples/fargate/versions.tf"],
      ["tests/fargate/versions.tf", "tests/fargate/versions.tf"],
      ["fargate/versions.tf", "fargate/versions.tf"],
      ["main.tf", "main.tf"],
      ["examples/karpenter/main.tf.json", "main.tf.json"],
    ]);
  });
});

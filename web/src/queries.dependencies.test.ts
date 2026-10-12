import { describe, expect, it } from "vitest";
import { dependencyChangesKey, dependencyInsightKey } from "./queries.ts";
import { fixtureRef } from "./test/fixtures.tsx";

describe("dependency query keys", () => {
  it("changes are per PR and scope", () => {
    expect(dependencyChangesKey(fixtureRef, "head")).toEqual([
      "dependency-changes",
      expect.any(String),
      "head",
      "",
      "",
    ]);
    expect(dependencyChangesKey(fixtureRef, "")).toEqual(dependencyChangesKey(fixtureRef, "head"));
  });
  it("two keys for the same PR and scope but different heads differ", () => {
    const k1 = dependencyChangesKey(fixtureRef, "head", "base-sha", "head-1");
    const k2 = dependencyChangesKey(fixtureRef, "head", "base-sha", "head-2");
    expect(k1).not.toEqual(k2);
  });
  it("insight is per dependency lookup, independent of the PR", () => {
    expect(
      dependencyInsightKey({ ecosystem: "npm", name: "x", version: null, range: "^1" }),
    ).toEqual(["dependency-insight", "npm", "x", "", "^1", "", "", "", ""]);
  });
  it("dependencyInsightKey differs for the same lookup with two different previous lookups", () => {
    const lookup = { ecosystem: "npm", name: "x", version: "2.0.0", range: "^2.0.0" };
    const prev1 = { ecosystem: "npm", name: "x", version: "1.0.0", range: "^1.0.0" };
    const prev2 = { ecosystem: "npm", name: "x", version: "1.1.0", range: "^1.0.0" };
    expect(dependencyInsightKey(lookup, prev1)).not.toEqual(dependencyInsightKey(lookup, prev2));
  });
  it("two lookups differing only by pin give different keys", () => {
    const l1 = {
      ecosystem: "docker",
      name: "node",
      version: "20",
      range: "20",
      pin: "sha256:aaa",
    };
    const l2 = {
      ecosystem: "docker",
      name: "node",
      version: "20",
      range: "20",
      pin: "sha256:bbb",
    };
    expect(dependencyInsightKey(l1)).not.toEqual(dependencyInsightKey(l2));
  });
});

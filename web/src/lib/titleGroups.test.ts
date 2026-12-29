import { describe, expect, it } from "vitest";
import type { PrIdentity, PrRefPayload } from "@purr/api-types";
import { testRef } from "../test/fixtures.tsx";
import { applyTitleRules } from "./titleGroups.ts";

const prA: PrRefPayload = testRef(7);
const prB: PrRefPayload = testRef(3, { repoPath: "octo/widgets" });
const prC: PrRefPayload = testRef(9, { repoPath: "octo/gadgets" });

describe("applyTitleRules", () => {
  it("does nothing when autoGroupByTitle is false", () => {
    const tabs = [prA, prB];
    const identities: Record<string, PrIdentity> = {
      [prA.locator]: { title: "Fix login button bug", asOf: "2026-09-22T00:00:00Z" },
      [prB.locator]: { title: "Fix login button bug", asOf: "2026-09-22T00:00:00Z" },
    };
    const result = applyTitleRules({
      tabs,
      identities,
      tabGroups: [],
      dismissedTitles: [],
      autoGroupByTitle: false,
      serverOf: () => "",
    });
    expect(result.tabGroups).toEqual([]);
    expect(result.tabs).toEqual(tabs);
  });

  it("automatically groups tabs when >= 2 tabs have matching titles", () => {
    const tabs = [prA, prB, prC];
    const identities: Record<string, PrIdentity> = {
      [prA.locator]: { title: "Refactor auth middleware", asOf: "2026-09-22T00:00:00Z" },
      [prB.locator]: { title: "Other PR", asOf: "2026-09-22T00:00:00Z" },
      [prC.locator]: { title: "Refactor auth middleware", asOf: "2026-09-22T00:00:00Z" },
    };
    const result = applyTitleRules({
      tabs,
      identities,
      tabGroups: [],
      dismissedTitles: [],
      autoGroupByTitle: true,
      serverOf: () => "",
    });
    expect(result.tabGroups.length).toBe(1);
    expect(result.tabGroups[0]?.title).toBe("Refactor auth middleware");
    expect(result.tabGroups[0]?.keys).toEqual([prA.locator, prC.locator]);
    // Group members must be contiguous at prA's anchor index
    expect(result.tabs).toEqual([prA, prC, prB]);
  });

  it("does not group tabs with short or empty titles", () => {
    const tabs = [prA, prB];
    const identities: Record<string, PrIdentity> = {
      [prA.locator]: { title: "hi", asOf: "2026-09-22T00:00:00Z" },
      [prB.locator]: { title: "hi", asOf: "2026-09-22T00:00:00Z" },
    };
    const result = applyTitleRules({
      tabs,
      identities,
      tabGroups: [],
      dismissedTitles: [],
      autoGroupByTitle: true,
      serverOf: () => "",
    });
    expect(result.tabGroups).toEqual([]);
  });

  it("respects dismissedTitles", () => {
    const tabs = [prA, prB];
    const identities: Record<string, PrIdentity> = {
      [prA.locator]: { title: "Fix header crash", asOf: "2026-09-22T00:00:00Z" },
      [prB.locator]: { title: "Fix header crash", asOf: "2026-09-22T00:00:00Z" },
    };
    const result = applyTitleRules({
      tabs,
      identities,
      tabGroups: [],
      dismissedTitles: ["Fix header crash"],
      autoGroupByTitle: true,
      serverOf: () => "",
    });
    expect(result.tabGroups).toEqual([]);
  });
});

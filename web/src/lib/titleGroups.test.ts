import { describe, expect, it } from "vitest";
import type { PrIdentity, PrRefPayload } from "@purr/api-types";
import { applyTitleRules } from "./titleGroups.ts";
import { prRefKey } from "./prRef.ts";

const prA: PrRefPayload = { owner: "octo", repo: "purr", number: 7 };
const prB: PrRefPayload = { owner: "octo", repo: "widgets", number: 3 };
const prC: PrRefPayload = { owner: "octo", repo: "gadgets", number: 9 };

describe("applyTitleRules", () => {
  it("does nothing when autoGroupByTitle is false", () => {
    const tabs = [prA, prB];
    const identities: Record<string, PrIdentity> = {
      [prRefKey(prA)]: { title: "Fix login button bug", asOf: "2026-09-22T00:00:00Z" },
      [prRefKey(prB)]: { title: "Fix login button bug", asOf: "2026-09-22T00:00:00Z" },
    };
    const result = applyTitleRules({
      tabs,
      identities,
      tabGroups: [],
      dismissedTitles: [],
      autoGroupByTitle: false,
    });
    expect(result.tabGroups).toEqual([]);
    expect(result.tabs).toEqual(tabs);
  });

  it("automatically groups tabs when >= 2 tabs have matching titles", () => {
    const tabs = [prA, prB, prC];
    const identities: Record<string, PrIdentity> = {
      [prRefKey(prA)]: { title: "Refactor auth middleware", asOf: "2026-09-22T00:00:00Z" },
      [prRefKey(prB)]: { title: "Other PR", asOf: "2026-09-22T00:00:00Z" },
      [prRefKey(prC)]: { title: "Refactor auth middleware", asOf: "2026-09-22T00:00:00Z" },
    };
    const result = applyTitleRules({
      tabs,
      identities,
      tabGroups: [],
      dismissedTitles: [],
      autoGroupByTitle: true,
    });
    expect(result.tabGroups.length).toBe(1);
    expect(result.tabGroups[0]?.title).toBe("Refactor auth middleware");
    expect(result.tabGroups[0]?.keys).toEqual([prRefKey(prA), prRefKey(prC)]);
    // Group members must be contiguous at prA's anchor index
    expect(result.tabs).toEqual([prA, prC, prB]);
  });

  it("does not group tabs with short or empty titles", () => {
    const tabs = [prA, prB];
    const identities: Record<string, PrIdentity> = {
      [prRefKey(prA)]: { title: "hi", asOf: "2026-09-22T00:00:00Z" },
      [prRefKey(prB)]: { title: "hi", asOf: "2026-09-22T00:00:00Z" },
    };
    const result = applyTitleRules({
      tabs,
      identities,
      tabGroups: [],
      dismissedTitles: [],
      autoGroupByTitle: true,
    });
    expect(result.tabGroups).toEqual([]);
  });

  it("respects dismissedTitles", () => {
    const tabs = [prA, prB];
    const identities: Record<string, PrIdentity> = {
      [prRefKey(prA)]: { title: "Fix header crash", asOf: "2026-09-22T00:00:00Z" },
      [prRefKey(prB)]: { title: "Fix header crash", asOf: "2026-09-22T00:00:00Z" },
    };
    const result = applyTitleRules({
      tabs,
      identities,
      tabGroups: [],
      dismissedTitles: ["Fix header crash"],
      autoGroupByTitle: true,
    });
    expect(result.tabGroups).toEqual([]);
  });
});

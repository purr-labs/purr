import { describe, expect, it } from "vitest";
import type { MentionableUser } from "@purr/api-types";

import {
  dedupeMentionCandidates,
  filterMentionCandidates,
  findMentionTrigger,
  insertMention,
} from "./mentions.ts";

describe("findMentionTrigger", () => {
  it("finds an empty fragment right after a bare @", () => {
    expect(findMentionTrigger("hi @", 4)).toEqual({ start: 3, end: 4, query: "" });
  });

  it("finds a typed fragment", () => {
    expect(findMentionTrigger("hi @oc", 6)).toEqual({ start: 3, end: 6, query: "oc" });
  });

  it("finds the fragment under the caret, not at the end of the string", () => {
    // Caret sits right after "@oc", even though more text follows.
    expect(findMentionTrigger("hi @octo and more", 6)).toEqual({ start: 3, end: 6, query: "oc" });
  });

  it("stays open through an Enterprise Managed User's `_` and partial shortcode", () => {
    expect(findMentionTrigger("hi @mona-cat_oc", 15)).toEqual({
      start: 3,
      end: 15,
      query: "mona-cat_oc",
    });
  });

  it("is null for a `_` with no handle before it", () => {
    expect(findMentionTrigger("hi @_", 5)).toBeNull();
  });

  it("is null with no @ at all", () => {
    expect(findMentionTrigger("hello there", 5)).toBeNull();
  });

  it("is null once whitespace closes the mention out", () => {
    expect(findMentionTrigger("hi @oc ", 7)).toBeNull();
  });

  it("is null for an email-like mid-word @ (a word character precedes it)", () => {
    expect(findMentionTrigger("contact foo@bar", 12)).toBeNull();
    expect(findMentionTrigger("contact foo@bar.com", 16)).toBeNull();
  });

  it("is null for a fragment with non-username characters", () => {
    expect(findMentionTrigger("hi @oc.octocat", 14)).toBeNull();
    expect(findMentionTrigger("hi @oc octocat", 14)).toBeNull();
  });

  it("triggers right after punctuation or at the start of the text", () => {
    expect(findMentionTrigger("@oc", 3)).toEqual({ start: 0, end: 3, query: "oc" });
    expect(findMentionTrigger("(@oc", 4)).toEqual({ start: 1, end: 4, query: "oc" });
    expect(findMentionTrigger("\n@oc", 4)).toEqual({ start: 1, end: 4, query: "oc" });
  });

  it("is fine to trigger inside a code span — only rendering needs code-fence awareness", () => {
    expect(findMentionTrigger("see `@oc`", 8)).toEqual({ start: 5, end: 8, query: "oc" });
  });

  it("rejects an out-of-range caret", () => {
    expect(findMentionTrigger("hi @oc", -1)).toBeNull();
    expect(findMentionTrigger("hi @oc", 99)).toBeNull();
  });
});

describe("insertMention", () => {
  it("replaces the fragment with the login and a trailing space", () => {
    const trigger = findMentionTrigger("hi @oc", 6)!;
    expect(insertMention("hi @oc", trigger, "octocat")).toEqual({
      value: "hi @octocat ",
      caret: 12,
    });
  });

  it("preserves text after the fragment", () => {
    const trigger = findMentionTrigger("hi @oc there", 6)!;
    expect(insertMention("hi @oc there", trigger, "octocat")).toEqual({
      value: "hi @octocat  there",
      caret: 12,
    });
  });

  it("replaces a bare, empty fragment", () => {
    const trigger = findMentionTrigger("hi @", 4)!;
    expect(insertMention("hi @", trigger, "octocat")).toEqual({
      value: "hi @octocat ",
      caret: 12,
    });
  });
});

describe("filterMentionCandidates", () => {
  const users: MentionableUser[] = [
    { login: "octocat", name: "Mona Octocat" },
    { login: "someone", name: "Oc Torres" },
    { login: "other", name: "Doctor Who" },
    { login: "yetanother" },
  ];

  it("ranks login prefix above name prefix above substring matches", () => {
    expect(filterMentionCandidates(users, "oc").map((u) => u.login)).toEqual([
      "octocat", // login prefix
      "someone", // name prefix ("Oc Torres")
      "other", // name substring ("Doctor Who")
    ]);
  });

  it("matches case-insensitively", () => {
    expect(filterMentionCandidates(users, "OC").map((u) => u.login)).toContain("octocat");
  });

  it("excludes candidates that don't match at all", () => {
    expect(filterMentionCandidates(users, "zzz")).toEqual([]);
  });

  it("returns the input order, capped, for an empty query", () => {
    expect(filterMentionCandidates(users, "").map((u) => u.login)).toEqual([
      "octocat",
      "someone",
      "other",
      "yetanother",
    ]);
  });

  it("caps results even with many matches", () => {
    const many: MentionableUser[] = Array.from({ length: 20 }, (_, i) => ({ login: `oc${i}` }));
    expect(filterMentionCandidates(many, "oc").length).toBe(8);
  });

  it("matches a bot candidate case-insensitively, same as any other login", () => {
    const withBots: MentionableUser[] = [
      { login: "copilot", name: "Copilot", kind: "bot" },
      { login: "claude", name: "Claude", kind: "bot" },
      { login: "carol" },
    ];
    expect(filterMentionCandidates(withBots, "COP").map((u) => u.login)).toEqual(["copilot"]);
    expect(filterMentionCandidates(withBots, "Cla").map((u) => u.login)).toEqual(["claude"]);
    // `kind` rides along unchanged — filtering never strips or alters it.
    expect(filterMentionCandidates(withBots, "cop")).toEqual([
      { login: "copilot", name: "Copilot", kind: "bot" },
    ]);
  });
});

describe("dedupeMentionCandidates", () => {
  it("keeps one entry per login, case-insensitively, first occurrence wins", () => {
    const users: MentionableUser[] = [
      { login: "Octocat", name: "Mona" },
      { login: "octocat", name: "Duplicate" },
      { login: "other" },
    ];
    expect(dedupeMentionCandidates(users)).toEqual([
      { login: "Octocat", name: "Mona" },
      { login: "other" },
    ]);
  });
});

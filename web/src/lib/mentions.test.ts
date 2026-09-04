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
    expect(findMentionTrigger("hi @om", 6)).toEqual({ start: 3, end: 6, query: "om" });
  });

  it("finds the fragment under the caret, not at the end of the string", () => {
    // Caret sits right after "@om", even though more text follows.
    expect(findMentionTrigger("hi @octo and more", 6)).toEqual({ start: 3, end: 6, query: "om" });
  });

  it("is null with no @ at all", () => {
    expect(findMentionTrigger("hello there", 5)).toBeNull();
  });

  it("is null once whitespace closes the mention out", () => {
    expect(findMentionTrigger("hi @om ", 7)).toBeNull();
  });

  it("is null for an email-like mid-word @ (a word character precedes it)", () => {
    expect(findMentionTrigger("contact foo@bar", 12)).toBeNull();
    expect(findMentionTrigger("contact foo@bar.com", 16)).toBeNull();
  });

  it("is null for a fragment with non-username characters", () => {
    expect(findMentionTrigger("hi @om.octocat", 14)).toBeNull();
    expect(findMentionTrigger("hi @om octocat", 14)).toBeNull();
  });

  it("triggers right after punctuation or at the start of the text", () => {
    expect(findMentionTrigger("@om", 3)).toEqual({ start: 0, end: 3, query: "om" });
    expect(findMentionTrigger("(@om", 4)).toEqual({ start: 1, end: 4, query: "om" });
    expect(findMentionTrigger("\n@om", 4)).toEqual({ start: 1, end: 4, query: "om" });
  });

  it("is fine to trigger inside a code span — only rendering needs code-fence awareness", () => {
    expect(findMentionTrigger("see `@om`", 8)).toEqual({ start: 5, end: 8, query: "om" });
  });

  it("rejects an out-of-range caret", () => {
    expect(findMentionTrigger("hi @om", -1)).toBeNull();
    expect(findMentionTrigger("hi @om", 99)).toBeNull();
  });
});

describe("insertMention", () => {
  it("replaces the fragment with the login and a trailing space", () => {
    const trigger = findMentionTrigger("hi @om", 6)!;
    expect(insertMention("hi @om", trigger, "octocat")).toEqual({
      value: "hi @octocat ",
      caret: 13,
    });
  });

  it("preserves text after the fragment", () => {
    const trigger = findMentionTrigger("hi @om there", 6)!;
    expect(insertMention("hi @om there", trigger, "octocat")).toEqual({
      value: "hi @octocat  there",
      caret: 13,
    });
  });

  it("replaces a bare, empty fragment", () => {
    const trigger = findMentionTrigger("hi @", 4)!;
    expect(insertMention("hi @", trigger, "octocat")).toEqual({
      value: "hi @octocat ",
      caret: 13,
    });
  });
});

describe("filterMentionCandidates", () => {
  const users: MentionableUser[] = [
    { login: "octocat", name: "Mona Octocat" },
    { login: "someone", name: "Om Prakash" },
    { login: "other", name: "Someone Else" },
    { login: "yetanother" },
  ];

  it("ranks login prefix above name prefix above substring matches", () => {
    expect(filterMentionCandidates(users, "om").map((u) => u.login)).toEqual([
      "octocat", // login prefix
      "someone", // name prefix ("Om Prakash")
      "other", // name substring ("Someone Else")
    ]);
  });

  it("matches case-insensitively", () => {
    expect(filterMentionCandidates(users, "OM").map((u) => u.login)).toContain("octocat");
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
    const many: MentionableUser[] = Array.from({ length: 20 }, (_, i) => ({ login: `om${i}` }));
    expect(filterMentionCandidates(many, "om").length).toBe(8);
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

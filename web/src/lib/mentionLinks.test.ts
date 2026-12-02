import { describe, expect, it } from "vitest";
import type { ReviewPayload } from "@purr/api-types";

import { webUrl } from "@purr/github-refs";

import { buildParticipantKinds, NO_PARTICIPANT_KINDS, resolveMentionUrl } from "./mentionLinks.ts";

const GITHUB = (path: string): string => webUrl("https://github.com", path);
const ENTERPRISE = (path: string): string => webUrl("https://ghe.example:8443", path);

/** A minimal `ReviewPayload` double — only the fields `buildParticipantKinds` reads. */
const reviewWith = (parts: {
  threadAuthors?: { author: string; authorIsBot?: boolean; authorUrl?: string }[];
  conversationAuthors?: { author: string; authorIsBot?: boolean; authorUrl?: string }[];
  reviewActors?: { actor: string; actorIsBot?: boolean; actorUrl?: string }[];
}): ReviewPayload =>
  // oxlint-disable-next-line no-unsafe-type-assertion -- test double, only threads/conversation/timeline are read
  ({
    pending: null,
    threads: parts.threadAuthors
      ? [{ id: "T1", comments: parts.threadAuthors.map((c) => ({ id: "C1", ...c })) }]
      : [],
    conversation: parts.conversationAuthors ?? [],
    timeline: (parts.reviewActors ?? []).map((r) => ({
      type: "review" as const,
      id: "R1",
      at: "",
      ...r,
    })),
  }) as unknown as ReviewPayload;

describe("resolveMentionUrl", () => {
  it("falls back to github.com/<login> for an ordinary login with no participant record", () => {
    expect(resolveMentionUrl("octocat", NO_PARTICIPANT_KINDS, GITHUB)).toBe(
      "https://github.com/octocat",
    );
  });

  it("links a well-known bot login to apps/<slug> with no participant record, matched case-insensitively", () => {
    expect(resolveMentionUrl("copilot", NO_PARTICIPANT_KINDS, GITHUB)).toBe(
      "https://github.com/apps/copilot",
    );
    // The static list's own (lowercase, canonical) url comes back regardless
    // of how the mention itself was typed/cased.
    expect(resolveMentionUrl("Copilot", NO_PARTICIPANT_KINDS, GITHUB)).toBe(
      "https://github.com/apps/copilot",
    );
  });

  it("a confirmed Bot participant's own url wins over the well-known-list default", () => {
    const kinds = buildParticipantKinds(
      reviewWith({
        conversationAuthors: [
          {
            author: "some-custom-bot",
            authorIsBot: true,
            authorUrl: "https://github.com/apps/some-custom-bot",
          },
        ],
      }),
    );
    expect(resolveMentionUrl("some-custom-bot", kinds, GITHUB)).toBe(
      "https://github.com/apps/some-custom-bot",
    );
  });

  it("a confirmed Bot participant with NO url of its own falls back to the well-known list", () => {
    const kinds = buildParticipantKinds(
      reviewWith({ conversationAuthors: [{ author: "copilot", authorIsBot: true }] }),
    );
    expect(resolveMentionUrl("copilot", kinds, GITHUB)).toBe("https://github.com/apps/copilot");
  });

  it("THE COLLISION FIX: a confirmed User participant is never linked to the well-known bot's apps/<slug> page", () => {
    // `claude` is a real, distinct human account today, IN ADDITION to
    // being a well-known bot login (verified live) — this is the exact
    // confirmed defect: without participant data, `claude` always resolved
    // to the bot's page, even when THIS pr's own data says otherwise.
    const kinds = buildParticipantKinds(
      reviewWith({ conversationAuthors: [{ author: "claude", authorIsBot: false }] }),
    );
    expect(resolveMentionUrl("claude", kinds, GITHUB)).toBe("https://github.com/claude");
  });

  it("matches logins case-insensitively", () => {
    const kinds = buildParticipantKinds(
      reviewWith({ conversationAuthors: [{ author: "Claude", authorIsBot: false }] }),
    );
    expect(resolveMentionUrl("CLAUDE", kinds, GITHUB)).toBe("https://github.com/CLAUDE");
  });
});

describe("resolveMentionUrl on an Enterprise origin", () => {
  it("builds profiles on the origin", () => {
    expect(resolveMentionUrl("octocat", NO_PARTICIPANT_KINDS, ENTERPRISE)).toBe(
      "https://ghe.example:8443/octocat",
    );
  });

  it("links no built-in catalog app this PR has not confirmed: nothing says it exists there", () => {
    expect(resolveMentionUrl("Copilot", NO_PARTICIPANT_KINDS, ENTERPRISE)).toBeUndefined();
    // On github.com, where the catalog's apps live, an unconfirmed one still links.
    expect(resolveMentionUrl("copilot", NO_PARTICIPANT_KINDS, GITHUB)).toBe(
      "https://github.com/apps/copilot",
    );
  });

  it("a built-in app confirmed by the PR's own author links, with GitHub's URL or on the origin", () => {
    const withUrl = buildParticipantKinds(undefined, {
      login: "copilot",
      isBot: true,
      url: "https://ghe.example:8443/apps/copilot-swe",
    });
    expect(resolveMentionUrl("copilot", withUrl, ENTERPRISE)).toBe(
      "https://ghe.example:8443/apps/copilot-swe",
    );
    const withoutUrl = buildParticipantKinds(undefined, { login: "copilot", isBot: true });
    expect(resolveMentionUrl("copilot", withoutUrl, ENTERPRISE)).toBe(
      "https://ghe.example:8443/apps/copilot",
    );
    // A human author (no `isBot` sent) confirms nothing.
    expect(buildParticipantKinds(undefined, { login: "copilot" }).size).toBe(0);
  });

  it("a built-in app confirmed by typed timeline evidence (any event, not just a review) links", () => {
    // oxlint-disable-next-line no-unsafe-type-assertion -- test double, only timeline is read
    const review = {
      pending: null,
      threads: [],
      conversation: [],
      timeline: [
        {
          type: "labeled" as const,
          id: "E1",
          at: "",
          actor: "github-actions",
          actorIsBot: true,
          actorUrl: "https://ghe.example:8443/apps/github-actions",
        },
      ],
    } as unknown as ReviewPayload;
    expect(resolveMentionUrl("github-actions", buildParticipantKinds(review), ENTERPRISE)).toBe(
      "https://ghe.example:8443/apps/github-actions",
    );
  });

  it("keeps a confirmed bot's own URL, which GitHub supplied", () => {
    const kinds = buildParticipantKinds(
      reviewWith({
        conversationAuthors: [
          { author: "ci-bot", authorIsBot: true, authorUrl: "https://ghe.example:8443/apps/ci" },
        ],
      }),
    );
    expect(resolveMentionUrl("ci-bot", kinds, ENTERPRISE)).toBe("https://ghe.example:8443/apps/ci");
  });
});

describe("resolveMentionUrl with no web origin", () => {
  it("builds nothing, keeping only a URL GitHub supplied", () => {
    expect(resolveMentionUrl("octocat", NO_PARTICIPANT_KINDS, undefined)).toBeUndefined();
    expect(resolveMentionUrl("copilot", NO_PARTICIPANT_KINDS, undefined)).toBeUndefined();
    const kinds = buildParticipantKinds(
      reviewWith({
        conversationAuthors: [
          { author: "ci-bot", authorIsBot: true, authorUrl: "https://ghe.example:8443/apps/ci" },
        ],
      }),
    );
    expect(resolveMentionUrl("ci-bot", kinds, undefined)).toBe("https://ghe.example:8443/apps/ci");
  });
});

describe("buildParticipantKinds", () => {
  it("returns an empty map for an undefined review (no data fetched yet)", () => {
    expect(buildParticipantKinds(undefined).size).toBe(0);
  });

  it("collects authors from threads, conversation, AND timeline reviews", () => {
    const kinds = buildParticipantKinds(
      reviewWith({
        threadAuthors: [{ author: "alice", authorIsBot: false }],
        conversationAuthors: [{ author: "bob", authorIsBot: false }],
        reviewActors: [
          {
            actor: "copilot-pull-request-reviewer",
            actorIsBot: true,
            actorUrl: "https://github.com/apps/copilot-pull-request-reviewer",
          },
        ],
      }),
    );
    expect(kinds.get("alice")).toEqual({ isBot: false, url: undefined });
    expect(kinds.get("bob")).toEqual({ isBot: false, url: undefined });
    expect(kinds.get("copilot-pull-request-reviewer")).toEqual({
      isBot: true,
      url: "https://github.com/apps/copilot-pull-request-reviewer",
    });
  });

  it("ignores a non-review timeline event (no actorIsBot field to read)", () => {
    // oxlint-disable-next-line no-unsafe-type-assertion -- test double
    const review = {
      pending: null,
      threads: [],
      conversation: [],
      timeline: [{ type: "closed" as const, id: "E1", at: "", actor: "alice" }],
    } as unknown as ReviewPayload;
    expect(buildParticipantKinds(review).size).toBe(0);
  });

  it("skips a comment with no author at all", () => {
    const kinds = buildParticipantKinds(reviewWith({ conversationAuthors: [] }));
    expect(kinds.size).toBe(0);
  });
});

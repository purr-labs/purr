import { describe, expect, it } from "vitest";
import { makeConversationComment } from "../test/fixtures.tsx";
import { commentSource } from "./contentSource.ts";

describe("a comment's content source", () => {
  it("is published once GitHub has its body", () => {
    expect(commentSource(makeConversationComment({ id: "IC_1" }))).toBe("published");
  });

  it.each([
    ["an outbox comment", makeConversationComment({ id: "local:1", local: true })],
    ["a temporary comment", makeConversationComment({ id: "temporary-review:1" })],
    ["an optimistically edited comment", { ...makeConversationComment(), bodyUnconfirmed: true }],
  ] as const)("is unpublished for %s", (_what, comment) => {
    expect(commentSource(comment)).toBe("unpublished");
  });
});

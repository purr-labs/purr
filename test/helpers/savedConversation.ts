// Conversations as their files have them, for tests of what keeps and deletes those.
import type { SavedConversation, SavedTurn } from "../../src/ai/saved.ts";

/** A distinct id for each number. */
export const idOf = (index: number): string =>
  `00000000-0000-4000-8000-${String(index).padStart(12, "0")}`;

export const turnOf = (changes: Partial<SavedTurn> = {}): SavedTurn => ({
  id: "turn-1",
  starts: ["start-1"],
  asked: "digest",
  question: "Why?",
  subject: null,
  prompt: "The change is titled: SECRET-TITLE\n\nWhy?",
  answeredBy: {
    provider: "claude",
    name: "Claude Code",
    model: "opus",
    modelName: "Opus",
    effort: null,
    effortName: null,
  },
  outcome: "done",
  records: [
    { seq: 1, kind: "activity", id: "call-1", tool: "read_file", label: "a.ts", state: "done" },
    { seq: 2, kind: "text", text: "Because SECRET-ANSWER." },
    { seq: 3, kind: "result", id: "step-1", type: "step", version: 1, data: { at: [1, null] } },
    { seq: 4, kind: "usage", inputTokens: 1, cachedTokens: 0, outputTokens: 2 },
    { seq: 5, kind: "end", outcome: "done" },
  ],
  ...changes,
});

export const conversationOf = (
  index: number,
  changes: Partial<SavedConversation> = {},
): SavedConversation => ({
  version: 1,
  id: idOf(index),
  feature: "ask",
  subject: { places: [{ path: "a.ts", right: { from: 1, to: 2 } }] },
  view: { snapshotId: "snapshot", resolution: "resolution", scope: null },
  sides: { before: "a".repeat(40), after: "b".repeat(40) },
  instructions: "SECRET-INSTRUCTIONS",
  answerer: { provider: "claude", model: "opus", effort: null },
  over: null,
  seen: null,
  usedAt: index,
  turns: [turnOf()],
  ...changes,
});

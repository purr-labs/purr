import type { AiTurnRecord } from "@purr/api-types";
import { describe, expect, it } from "vitest";

import { EMPTY_TRANSCRIPT, transcriptOf, withRecord } from "./aiTranscript.ts";

const reading = (state: "running" | "done") =>
  ({ kind: "activity", id: "1", tool: "read_file", label: "src/a.ts", state }) as const;

const RECORDS: AiTurnRecord[] = [
  { seq: 1, kind: "text", text: "Let me " },
  { seq: 2, kind: "text", text: "look." },
  { seq: 3, ...reading("running") },
  { seq: 4, kind: "usage", inputTokens: 5, cachedTokens: 0, outputTokens: 1 },
  { seq: 5, kind: "text", text: "It adds." },
  { seq: 6, ...reading("done") },
  { seq: 7, kind: "usage", inputTokens: 9, cachedTokens: 2, outputTokens: 3 },
  {
    seq: 8,
    kind: "places",
    places: [{ text: "src/a.ts:1", path: "src/a.ts", line: 1, side: "RIGHT", rev: "r" }],
  },
  { seq: 9, kind: "end", outcome: "done" },
];

describe("a turn's transcript", () => {
  it("joins text, updates what is read in place, and keeps the last usage", () => {
    expect(transcriptOf(RECORDS)).toEqual({
      seq: 9,
      entries: [
        { kind: "text", text: "Let me look." },
        reading("done"),
        { kind: "text", text: "It adds." },
      ],
      usage: { kind: "usage", inputTokens: 9, cachedTokens: 2, outputTokens: 3 },
      places: [{ text: "src/a.ts:1", path: "src/a.ts", line: 1, side: "RIGHT", rev: "r" }],
      outcome: "done",
    });
  });

  it("is the same however its records are delivered: again, or after a part was read joined", () => {
    const whole = transcriptOf(RECORDS);
    expect(transcriptOf([...RECORDS.slice(0, 5), ...RECORDS])).toEqual(whole);
    const joined: AiTurnRecord = { seq: 2, kind: "text", text: "Let me look." };
    expect(transcriptOf([joined, ...RECORDS])).toEqual(whole);
  });

  it("a record it has leaves it as it is, the very same", () => {
    const read = transcriptOf(RECORDS.slice(0, 3));
    expect(withRecord(read, RECORDS[1]!)).toBe(read);
    expect(transcriptOf([])).toBe(EMPTY_TRANSCRIPT);
  });
});

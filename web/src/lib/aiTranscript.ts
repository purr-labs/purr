// What one turn of an AI conversation has produced, built from its records (`AiTurnRecord`): the
// ones a conversation is read with and those that stream in are the same, so a page that joins
// late, reloads or loses its connection ends up with what every other one has.
import type { AiOutcome, AiPart, AiPlace, AiTurnRecord } from "@purr/api-types";

export type AiUsage = Extract<AiPart, { kind: "usage" }>;
export type AiActivity = Extract<AiPart, { kind: "activity" }>;

/** What is shown in the order it came: `usage` and `places` are about the whole turn. */
export type AiEntry = Exclude<AiPart, { kind: "usage" } | { kind: "places" }>;

export interface AiTranscript {
  /** The last record it has: following goes on from here. */
  seq: number;
  entries: readonly AiEntry[];
  usage: AiUsage | null;
  places: readonly AiPlace[];
  /** How the turn ended; null while it has not. */
  outcome: AiOutcome | null;
}

export const EMPTY_TRANSCRIPT: AiTranscript = {
  seq: 0,
  entries: [],
  usage: null,
  places: [],
  outcome: null,
};

const withEntry = (entries: readonly AiEntry[], part: AiEntry): readonly AiEntry[] => {
  const last = entries.at(-1);
  if (part.kind === "text" && last?.kind === "text") {
    return [...entries.slice(0, -1), { kind: "text", text: last.text + part.text }];
  }
  if (part.kind === "activity") {
    const at = entries.findLastIndex((entry) => entry.kind === "activity" && entry.id === part.id);
    if (at !== -1) return entries.with(at, part);
  }
  return [...entries, part];
};

/** `transcript` with `record` applied; a record it already has changes nothing. */
export const withRecord = (transcript: AiTranscript, record: AiTurnRecord): AiTranscript => {
  if (record.seq <= transcript.seq) return transcript;
  const { seq, ...part } = record;
  if (part.kind === "end") return { ...transcript, seq, outcome: part.outcome };
  if (part.kind === "usage") return { ...transcript, seq, usage: part };
  if (part.kind === "places") return { ...transcript, seq, places: part.places };
  return { ...transcript, seq, entries: withEntry(transcript.entries, part) };
};

export const transcriptOf = (records: readonly AiTurnRecord[]): AiTranscript =>
  records.reduce(withRecord, EMPTY_TRANSCRIPT);

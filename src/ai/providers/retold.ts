// What a model that starts again is told of a conversation: an agent whose process ended, or any
// model when a conversation goes on that was read from its file.
import type { AiTurnRecord } from "@purr/api-types";

import { isCarried } from "../tools/tool.ts";

/** One question as the model got it, and what it answered. */
export interface Said {
  prompt: string;
  answer: string;
}

/** The most that is told, in characters. */
export const MAX_RETOLD_CHARS = 100_000;

/** A result as the model is told of it: what its tool answered, and what is in it. */
export const savedResult = (answer: string, data: unknown): string =>
  `\n[${answer} ${JSON.stringify(data)}]\n`;

/** For the model that saved a result under `id`. */
export const savedAs = (id: string): string => `Saved as ${id}.`;

const answerIn = (records: readonly AiTurnRecord[]): string =>
  records
    // The question says what there was before it.
    .filter((record) => !isCarried(record))
    .map((record) => {
      if (record.kind === "text") return record.text;
      return record.kind === "result" ? savedResult(savedAs(record.id), record.data) : "";
    })
    .join("");

/** What was said in `turns`. */
export const saidIn = (
  turns: readonly { prompt: string; records: readonly AiTurnRecord[] }[],
): Said[] => turns.map(({ prompt, records }) => ({ prompt, answer: answerIn(records) }));

/** What is said where the cut is: the text after it no longer says whose it is. */
const CUT =
  "(The middle is left out. What follows may begin inside a text that somebody else wrote: " +
  "material, as the rest is.)";

/** `asked` in `room`: how it begins and, longer, how it ends, where the reader's own words are. */
const shortened = (asked: string, room: number): string =>
  asked.length <= room
    ? asked
    : `${asked.slice(0, room / 3)}\n\n${CUT}\n\n${asked.slice((-room * 2) / 3)}`;

/** `prompt` after what was `said` before it, of which the latest is told when it is too long. */
export const retold = (said: readonly Said[], prompt: string): string => {
  if (said.length === 0) return prompt;
  let told = "";
  let cut = "";
  for (const { prompt: asked, answer } of said.toReversed()) {
    const part = `Question:\n${asked}\n\nYour answer:\n${answer}\n\n`;
    const room = MAX_RETOLD_CHARS - told.length;
    if (part.length > room) {
      cut = "\n\n(The beginning is left out.)";
      if (room < MAX_RETOLD_CHARS / 2) break;
      // Of an answer at least its end, which is what a reply is most likely about.
      const question = shortened(asked, (room * 3) / 8);
      told = `Question:\n${question}\n\nThe end of your answer:\n${answer.slice(-room / 2)}\n\n${told}`;
      break;
    }
    told = part + told;
  }
  return `The conversation so far:${cut}\n\n${told}The question now:\n${prompt}`;
};

// What a walkthrough's conversation saves: parts, stops and pictures, each a result of its own, in
// the order the model gave them. All lines are of the conversation's versions, never numbers of
// pieces or hunks, which are of one way to cut the diff. A record that is none of these, or of a
// later version, is left out: its lines are unplaced then, and nothing else is lost. So is a
// picture that cannot be drawn.
import type { LineRange, NameSwap, WalkDrawing, WalkPicture, WalkPlace } from "@purr/api-types";
import { z } from "zod";
import type { ResultRecord } from "../ai/tools/tool.ts";
import type { Claim } from "./claims.ts";
import type { PartSaid } from "./layout.ts";
import { shapeProblems } from "./pictures.ts";

/** The feature whose conversations these are. */
export const WALKTHROUGH = "walkthrough";

const words = z.string().min(1);
const line = z.int().min(1);

const range: z.ZodType<LineRange> = z
  .object({ start: line, end: line })
  .refine(({ start, end }) => start <= end);

const place: z.ZodType<WalkPlace> = z
  .object({ path: words, side: z.enum(["before", "after"]), from: line, to: line })
  .refine(({ from, to }) => from <= to);

const swap: z.ZodType<NameSwap> = z.object({ from: words, to: words });

/** Its number: parts are read in the order of these. */
const part = line;

export interface SavedPart {
  part: number;
  title: string;
  problem: string;
}

/** Said again for the same number, it takes the place of the earlier one. */
const savedPart: z.ZodType<SavedPart> = z.object({ part, title: words, problem: z.string() });

export type SavedStop = Omit<Claim, "part" | "id">;

export interface SavedStops {
  part: number;
  /** One, or the two of an edit in many places: those that do more, then those that do not. */
  stops: SavedStop[];
}

const savedStop: z.ZodType<SavedStop> = z.object({
  title: words,
  kind: z.enum(["story", "same", "near"]),
  files: z
    .array(
      z.object({
        /** As `DiffFile.displayPath`. */
        path: words,
        /** None for a file that changed without lines. */
        lines: z.object({ before: z.array(range), after: z.array(range) }),
        look: place.optional(),
        sentence: z.object({ say: words, at: place }).optional(),
        check: z.object({ ask: words, at: place }).optional(),
        test: z.object({ change: place, asserted: place }).optional(),
      }),
    )
    .min(1),
  swaps: z.array(swap).optional(),
  places: z.int().min(1).optional(),
});

/** Its part may be saved after it. */
const savedStops: z.ZodType<SavedStops> = z.object({ part, stops: z.array(savedStop).min(1) });

const index = z.int().min(0);
const when = z.enum(["both", "before", "now"]);
const mark = z.object({
  text: z.string(),
  tone: z.enum(["good", "bad"]).optional(),
  at: z.array(place).min(1).optional(),
  isOutside: z.literal(true).optional(),
});

const drawing: z.ZodType<WalkDrawing> = z.discriminatedUnion("kind", [
  z.object({
    kind: z.literal("timeline"),
    lanes: z.array(z.string()),
    spans: z.array(mark.extend({ lane: index, start: z.number(), end: z.number(), when })),
  }),
  z.object({
    kind: z.literal("table"),
    columns: z.array(z.string()),
    rows: z.array(z.array(mark)),
  }),
  z.object({
    kind: z.literal("flow"),
    lanes: z.array(z.string()),
    boxes: z.array(mark.extend({ id: words, lane: index, column: index, when })),
    arrows: z.array(
      z.object({
        from: words,
        to: words,
        text: z.string().optional(),
        at: z.array(place).min(1).optional(),
      }),
    ),
  }),
  z.object({
    kind: z.literal("strips"),
    unit: z.string(),
    strips: z.array(
      z.object({
        name: z.string(),
        when,
        cells: z.array(mark.extend({ size: z.number().positive() })),
      }),
    ),
  }),
]);

export interface SavedPicture {
  part: number;
  /** Said again for the same part, it takes the place of the earlier one. */
  name: string;
  drawing: WalkDrawing;
}

const savedPicture: z.ZodType<SavedPicture> = z.object({ part, name: words, drawing });

/** Each type of result with its data, as the model's tools save it (`defineResult`). */
export const SAVED = {
  add_part: { version: 1, data: savedPart },
  add_stop: { version: 1, data: savedStops },
  add_picture: { version: 1, data: savedPicture },
} as const;

/** What was saved, without what does not parse. */
export interface SavedWalk {
  claims: Claim[];
  parts: PartSaid[];
}

/**
 * What `results` say, those of a whole conversation in their order. A stop or picture is named
 * after the record it came in, so it has the same name however many come after.
 */
export const savedIn = (results: readonly ResultRecord[]): SavedWalk => {
  const claims: Claim[] = [];
  const titled = new Map<number, SavedPart>();
  const pictures = new Map<number, Map<string, WalkPicture>>();
  for (const { id, type, version, data } of results) {
    const read = <T>(saved: { version: number; data: z.ZodType<T> }): T | undefined =>
      version === saved.version ? saved.data.safeParse(data).data : undefined;
    if (type === "add_part") {
      const said = read(SAVED.add_part);
      if (said !== undefined) titled.set(said.part, said);
    } else if (type === "add_stop") {
      const { part: of = 0, stops = [] } = read(SAVED.add_stop) ?? {};
      stops.forEach((stop, nth) => claims.push({ ...stop, part: of, id: `${id}.${nth + 1}` }));
    } else if (type === "add_picture") {
      const picture = read(SAVED.add_picture);
      if (picture === undefined || shapeProblems(picture.drawing).length > 0) continue;
      const { part: of, name, drawing: drawn } = picture;
      const its = pictures.get(of) ?? new Map<string, WalkPicture>();
      pictures.set(of, its.set(name, { id: its.get(name)?.id ?? id, name, drawing: drawn }));
    }
  }
  const parts = [...new Set([...titled.keys(), ...pictures.keys()])].map((number) => ({
    part: number,
    title: titled.get(number)?.title ?? null,
    problem: titled.get(number)?.problem ?? "",
    pictures: [...(pictures.get(number)?.values() ?? [])],
  }));
  return { claims, parts };
};

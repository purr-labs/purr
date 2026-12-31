// What a walkthrough's conversation saves: parts, stops and pictures, each a result of its own, in
// the order the model gave them. All lines are of the conversation's versions, never numbers of
// pieces or hunks, which are of one way to cut the diff. A record that is none of these, or of a
// later version, is left out: its lines are unplaced then, and nothing else is lost. So is a
// picture that cannot be drawn.
import type {
  AiOutcome,
  LineRange,
  NameSwap,
  WalkDrawing,
  WalkPicture,
  WalkPlace,
} from "@purr/api-types";
import { z } from "zod";
import { CARRIED, isCarried, type ResultRecord } from "../ai/tools/tool.ts";
import type { Claim } from "./claims.ts";
import type { PartSaid } from "./layout.ts";
import { MOST, shapeProblems } from "./pictures.ts";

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

export type SavedStop = Omit<Claim, "part" | "id" | "isNew">;

export interface SavedStops {
  part: number;
  /** One, or the two of an edit in many places: those that do more, then those that do not. */
  stops: SavedStop[];
}

/** Only of what was carried over a push. */
const isOld = z.literal(true).optional();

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
        sentence: z.object({ say: words, at: place, isOld }).optional(),
        check: z.object({ ask: words, at: place, isOld }).optional(),
        test: z.object({ change: place, asserted: place }).optional(),
        hasOnlyLines: z.literal(true).optional(),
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
const text = (most: number) => z.string().max(most);
const lane = text(MOST.text.lane);
const at = z.array(place).min(1).max(MOST.places).optional();
const mark = z.object({
  text: text(MOST.text.mark),
  tone: z.enum(["good", "bad"]).optional(),
  at,
  isOutside: z.literal(true).optional(),
  isOld,
});
const time = z.number().min(0).max(MOST.time);
const boxId = words.max(MOST.text.id);

/** With the limits the tool has, so that nothing here is asked to compare more than these. */
const drawing: z.ZodType<WalkDrawing> = z.discriminatedUnion("kind", [
  z.object({
    kind: z.literal("timeline"),
    lanes: z.array(lane).max(MOST.lanes),
    spans: z.array(mark.extend({ lane: index, start: time, end: time, when })).max(MOST.spans),
  }),
  z.object({
    kind: z.literal("table"),
    columns: z.array(text(MOST.text.column)).max(MOST.columns),
    rows: z
      .array(z.array(mark.extend({ text: text(MOST.text.cell) })).max(MOST.columns))
      .max(MOST.rows),
  }),
  z.object({
    kind: z.literal("flow"),
    lanes: z.array(lane).max(MOST.lanes),
    boxes: z
      .array(mark.extend({ id: boxId, lane: index, column: index.max(MOST.column), when }))
      .max(MOST.boxes),
    arrows: z
      .array(z.object({ from: boxId, to: boxId, text: text(MOST.text.arrow).optional(), at }))
      .max(MOST.arrows),
  }),
  z.object({
    kind: z.literal("strips"),
    unit: text(MOST.text.unit),
    strips: z
      .array(
        z.object({
          name: lane,
          when,
          cells: z
            .array(mark.extend({ size: z.number().positive().max(MOST.size) }))
            .max(MOST.cells),
        }),
      )
      .max(MOST.strips),
  }),
]);

export interface SavedPicture {
  part: number;
  /** Said again for the same part, it takes the place of the earlier one. */
  name: string;
  drawing: WalkDrawing;
}

/** Of one that is all there: the parts of a drawing can still not fit each other. */
const canBeDrawn = (drawn: WalkDrawing): boolean => shapeProblems(drawn).length === 0;

/**
 * A walkthrough as it stood after a push, which another one begins with: `SavedWalk`, with the
 * ids that its stops and pictures had.
 */
const carried: z.ZodType<SavedWalk> = z.object({
  claims: z.array(savedStop.and(z.object({ id: words, part }))),
  parts: z.array(
    z.object({
      part,
      title: words.nullable(),
      problem: z.string(),
      pictures: z
        .array(z.object({ id: words, name: words, drawing }))
        .transform((pictures) => pictures.filter((picture) => canBeDrawn(picture.drawing))),
    }),
  ),
});

const savedPicture: z.ZodType<SavedPicture> = z.object({ part, name: words, drawing });

/** Each type of result with its data, as the model's tools save it (`defineResult`), or purr. */
export const SAVED = {
  add_part: { version: 1, data: savedPart },
  add_stop: { version: 1, data: savedStops },
  add_picture: { version: 1, data: savedPicture },
  [CARRIED]: { version: 1, data: carried },
} as const;

/** Of a walkthrough whose `Before` is unreadable. */
export const MADE_BY_ANOTHER =
  "Another version of purr went on with this walkthrough, and this one cannot read it";

/** What was saved, without what does not parse. */
export interface SavedWalk {
  claims: Claim[];
  parts: PartSaid[];
}

/** The versions of all it reads: with others, the same records can say something else. */
export const READS = Object.entries(SAVED)
  .map(([type, { version }]) => `${type}.${String(version)}`)
  .join(" ");

/** What of an earlier walkthrough a conversation with these `results` begins with, or nothing. */
export type Before = { kind: "none" } | { kind: "read"; walk: SavedWalk } | { kind: "unreadable" };

/**
 * What stands for all the stops there were before `results`. When another purr wrote it in a way
 * this one does not read, nothing can be said of who has which line, so `savedIn` is of no use.
 */
export const beforeIn = (results: readonly ResultRecord[]): Before => {
  const record = results.find(isCarried);
  if (record === undefined) return { kind: "none" };
  const { data: walk } = carried.safeParse(record.data);
  return walk === undefined || record.version !== SAVED[CARRIED].version
    ? { kind: "unreadable" }
    : { kind: "read", walk };
};

/**
 * What `results` say, those of a whole conversation in their order. A stop or picture is named
 * after the record it came in, so it has the same name however many come after.
 */
export const savedIn = (results: readonly ResultRecord[]): SavedWalk => {
  const claims: Claim[] = [];
  let news: Pick<Claim, "isNew"> = {};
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
      stops.forEach((stop, nth) =>
        claims.push({ ...stop, ...news, part: of, id: `${id}.${nth + 1}` }),
      );
    } else if (type === "add_picture") {
      const picture = read(SAVED.add_picture);
      if (picture === undefined || !canBeDrawn(picture.drawing)) continue;
      const { part: of, name, drawing: drawn } = picture;
      const its = pictures.get(of) ?? new Map<string, WalkPicture>();
      pictures.set(of, its.set(name, { id: its.get(name)?.id ?? id, name, drawing: drawn }));
    } else if (type === CARRIED) {
      const walk = read(SAVED[CARRIED]);
      if (walk === undefined) continue;
      news = { isNew: true };
      claims.push(...walk.claims);
      for (const { part: of, title, problem, pictures: its } of walk.parts) {
        if (title !== null) titled.set(of, { part: of, title, problem });
        pictures.set(of, new Map(its.map((picture) => [picture.name, picture])));
      }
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

/**
 * Whether a conversation with these `results`, whose last turn ended as `last` says, has something
 * to walk through, or stands for one that had: a stop, purr's own stops once the model is done and
 * found none to make, or what was there before a push.
 */
export const hasSomethingToShow = (
  results: readonly ResultRecord[],
  last: AiOutcome | null,
): boolean => {
  const { kind } = beforeIn(results);
  if (kind === "unreadable") return false;
  return last === "done" || kind === "read" || savedIn(results).claims.length > 0;
};

// The picture of a part, as the model gives it: rows, spans, boxes and cells with short words and
// the lines behind them. Purr draws it. What is checked here is that it can be drawn, that what
// opens code opens lines of its own, and that the reader finds their place in it.
import type { WalkDrawing, WalkPlace, WalkSpan } from "@purr/api-types";
import { z } from "zod";
import { mergeIntervals } from "../marks.ts";

/** Lines of a file on one side, as the model names them. */
export const placeIn: z.ZodType<WalkPlace> = z
  .strictObject({
    path: z.string().max(4096),
    side: z.enum(["before", "after"]),
    from: z.int().min(1),
    to: z.int().min(1),
  })
  .refine(({ from, to }) => to >= from, "The last line is before the first.");

const label = (most: number) => z.string().trim().min(1).max(most);
const lane = label(18);
const when = z.enum(["both", "before", "now"]);

/** An arrow has two ends to open, and so may anything else. */
const at = z.array(placeIn).min(1).max(2).optional();

const mark = {
  tone: z.enum(["good", "bad"]).optional(),
  at,
  isOutside: z
    .literal(true)
    .optional()
    .describe("It is outside the repository, and `at` is the line here that uses it."),
};

const timeline = z.strictObject({
  kind: z.literal("timeline"),
  lanes: z.array(lane).min(2).max(5),
  spans: z
    .array(
      z.strictObject({
        ...mark,
        text: label(34),
        lane: z.int().min(0).describe("The index of its lane, from 0."),
        start: z.number().min(0).max(8),
        end: z.number().min(0).max(8),
        when,
      }),
    )
    .min(3)
    .max(18),
});

const table = z.strictObject({
  kind: z.literal("table"),
  of: z.enum(["cases", "places"]),
  columns: z.array(label(40)).min(2).max(4),
  rows: z
    .array(z.array(z.strictObject({ ...mark, text: z.string().trim().max(60) })).max(4))
    .min(2)
    .max(10),
});

const flow = z.strictObject({
  kind: z.literal("flow"),
  of: z.enum(["path", "decision", "contents"]),
  lanes: z.array(lane).min(1).max(5),
  boxes: z
    .array(
      z.strictObject({
        ...mark,
        id: label(40),
        text: label(34),
        lane: z.int().min(0).describe("The index of its lane, from 0."),
        column: z.int().min(0).max(6),
        when: when.default("both"),
      }),
    )
    .min(3)
    .max(14),
  arrows: z
    .array(z.strictObject({ from: label(40), to: label(40), text: label(22).optional(), at }))
    .min(1)
    .max(18),
});

const strips = z.strictObject({
  kind: z.literal("strips"),
  unit: label(18).describe("What sizes are counted in, such as bytes."),
  strips: z
    .array(
      z.strictObject({
        name: lane,
        when,
        cells: z
          .array(
            z.strictObject({ ...mark, text: label(34), size: z.number().positive().max(1e12) }),
          )
          .min(1)
          .max(12),
      }),
    )
    .min(1)
    .max(6),
});

/** What the model gives for a picture. */
export const pictureIn = z.discriminatedUnion("kind", [timeline, table, flow, strips]);

export type PictureIn = z.infer<typeof pictureIn>;

/** What kind of picture it is, to a reader. */
export const nameOf = (picture: PictureIn): string => {
  switch (picture.kind) {
    case "timeline":
      return "What happens when";
    case "table":
      return picture.of === "cases" ? "Case by case" : "Who has it";
    case "flow":
      return { path: "Where it goes", decision: "What decides", contents: "What is in what" }[
        picture.of
      ];
    default:
      return "How it is laid out";
  }
};

/** `picture` as it is saved. */
export const drawingOf = (picture: PictureIn): WalkDrawing => {
  if (picture.kind === "timeline" || picture.kind === "strips") return picture;
  const { of: _, ...drawing } = picture;
  return drawing;
};

/** What can open code in a picture, by its words. */
interface Opener {
  text: string;
  at?: WalkPlace[] | undefined;
  isOutside?: true | undefined;
}

export const openersIn = (picture: PictureIn): Opener[] => {
  switch (picture.kind) {
    case "timeline":
      return picture.spans;
    case "table":
      return picture.rows.flat();
    case "flow":
      return [
        ...picture.boxes,
        ...picture.arrows.map((arrow) => ({ text: `${arrow.from} to ${arrow.to}`, at: arrow.at })),
      ];
    default:
      return picture.strips.flatMap(({ cells }) => cells);
  }
};

const isLane = (lanes: readonly string[], index: number): string[] =>
  index < lanes.length ? [] : [`There is no lane ${String(index)}: the first is 0.`];

/** Whether two spans are drawn in one row of a lane at the same time. */
const doOverlap = (one: WalkSpan, other: WalkSpan): boolean =>
  one.lane === other.lane &&
  (one.when === other.when || one.when === "both" || other.when === "both") &&
  one.start < other.end - 0.01 &&
  other.start < one.end - 0.01;

/** Why `picture` cannot be drawn. */
export const shapeProblems = (picture: WalkDrawing): string[] => {
  switch (picture.kind) {
    case "timeline": {
      const { lanes, spans } = picture;
      return spans.flatMap((span, index) => [
        ...isLane(lanes, span.lane),
        ...(span.end <= span.start
          ? [`"${span.text}" ends before it starts.`]
          : span.end - span.start < 0.9
            ? [`"${span.text}" is too short to read: make it at least 1 wide.`]
            : []),
        ...spans
          .slice(index + 1)
          .filter((other) => doOverlap(span, other))
          .map((other) => `"${span.text}" and "${other.text}" overlap in one lane.`),
      ]);
    }
    case "table":
      return picture.rows.some(({ length }) => length !== picture.columns.length)
        ? ["A row has another number of cells than there are columns."]
        : [];
    case "flow": {
      const { lanes, boxes, arrows } = picture;
      const ids = new Set(boxes.map(({ id }) => id));
      const spots = new Set(boxes.map((box) => `${String(box.lane)} ${String(box.column)}`));
      return [
        ...(ids.size < boxes.length ? ["Two boxes have the same id."] : []),
        ...(spots.size < boxes.length ? ["Two boxes are in the same lane and column."] : []),
        ...boxes.flatMap((box) => isLane(lanes, box.lane)),
        ...arrows
          .filter(({ from, to }) => !ids.has(from) || !ids.has(to))
          .map(({ from, to }) => `An arrow is between boxes that are not there: ${from} to ${to}.`),
      ];
    }
    default:
      return [];
  }
};

/** Whether `one` and `other` have a line in common. */
export const meet = (one: WalkPlace, other: WalkPlace): boolean =>
  one.path === other.path &&
  one.side === other.side &&
  one.from <= other.to &&
  other.from <= one.to;

/** The lines of `places`, the same text for the same lines however they are cut. */
export const keyOf = (places: readonly WalkPlace[]): string =>
  JSON.stringify(
    [...Map.groupBy(places, ({ path, side }) => JSON.stringify([path, side]))]
      .map(([file, its]) => [file, mergeIntervals(its.map(({ from, to }) => [from, to]))] as const)
      .toSorted(([one], [other]) => (one < other ? -1 : 1)),
  );

/** What is wrong with `picture` by itself, in words for the model. */
export const pictureProblems = (picture: PictureIn): string[] => {
  const problems = shapeProblems(picture);
  const seen = new Map<string, string>();
  for (const { text, at: places, isOutside } of openersIn(picture)) {
    if (places === undefined) {
      if (isOutside)
        problems.push(`"${text}" is outside the repository: give the line that uses it.`);
      continue;
    }
    if (text === "")
      problems.push(
        `Something in it opens ${places[0]?.path ?? "code"} but has no words: say in a few what is there.`,
      );
    const key = keyOf(places);
    const other = seen.get(key);
    if (other !== undefined) {
      problems.push(
        `"${text}" and "${other}" open the same lines. Give one of them its own, or none.`,
      );
    }
    seen.set(key, text);
  }
  if (seen.size < 2) {
    problems.push("Fewer than two things in it open code. Leave the picture out.");
  }
  return problems;
};

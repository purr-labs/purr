// @vitest-environment node
// The picture over the code of a stop, in a real browser: each click shows its lines.
import { describe, expect, it } from "vitest";

import { marksOf } from "../../lib/walkPicture.ts";
import { walkPictures } from "../../test/walkPictures.ts";

import { world, call, open, withPicturePage } from "../../test/picturePage.ts";

withPicturePage();

describe("a click on a mark", () => {
  it.each(walkPictures.map((picture) => [picture.id, picture] as const))(
    "shows its lines, for every mark of %s",
    async (_, picture) => {
      await open(world([picture]));
      const marks = marksOf(picture).filter(({ mark }) => mark.at !== undefined);
      const wanted = marks.map(({ mark }) =>
        mark.at!.map(({ path, from }) => `${path}:${String(from)}`),
      );
      const seen = await call<
        { words: string; lit: string[]; isOver: boolean; scrolled: number }[]
      >("clickMarks", picture.id, "one", wanted);
      expect(seen).toHaveLength(marks.length);
      const missed = seen.flatMap(({ words, lit }, index) =>
        wanted[index]!.every((line) => lit.includes(line))
          ? []
          : [{ words, lit, of: wanted[index] }],
      );
      expect(missed).toEqual([]);
      expect(seen.every(({ scrolled }) => scrolled === 0)).toBe(true);
    },
    120_000,
  );
});

import { describe, expect, it } from "vitest";
import type { DiffHunk, DiffLine } from "@purr/api-types";

import { rowModelSignature } from "./rowModel.ts";

const line = (type: DiffLine["type"], number: number, text: string): DiffLine => ({
  type,
  oldNumber: type === "add" ? null : number,
  newNumber: type === "del" ? null : number,
  text,
});

const model = (): DiffHunk[] => [
  {
    header: "a()",
    oldStart: 1,
    newStart: 1,
    lines: [line("context", 1, "one"), line("del", 2, "two"), line("add", 2, "zwei")],
  },
  { header: "b()", oldStart: 30, newStart: 31, lines: [line("context", 31, "thirty-one")] },
];

describe("rowModelSignature", () => {
  it("is equal for equal models, whatever their identity", () => {
    expect(rowModelSignature(model())).toBe(rowModelSignature(model()));
  });

  it("differs when one row's kind, number or text length differs, or a hunk starts elsewhere", () => {
    const base = rowModelSignature(model());
    const variants: ((hunks: DiffHunk[]) => void)[] = [
      (hunks) => {
        hunks[0]!.lines[0] = line("add", 1, "one");
      },
      (hunks) => {
        hunks[0]!.lines[0] = line("context", 7, "one");
      },
      (hunks) => {
        hunks[0]!.lines[0] = line("context", 1, "one!");
      },
      (hunks) => {
        hunks[1]!.oldStart = 29;
      },
      (hunks) => {
        hunks[1]!.newStart = 32;
      },
      (hunks) => {
        hunks[1]!.lines.push(line("context", 32, ""));
      },
      (hunks) => {
        // The same rows, cut into hunks differently.
        hunks[0]!.lines.push(...hunks[1]!.lines);
        hunks.pop();
      },
    ];
    for (const change of variants) {
      const hunks = model();
      change(hunks);
      expect(rowModelSignature(hunks)).not.toBe(base);
    }
  });

  it("does not depend on the rows' text itself, only its length", () => {
    const hunks = model();
    hunks[0]!.lines[0] = line("context", 1, "ONE");
    expect(rowModelSignature(hunks)).toBe(rowModelSignature(model()));
  });
});

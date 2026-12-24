// The hide-whitespace derivation's oracle (design 2026-12-09 §11), over
// seeded random old/new pairs: re-indents, moved and re-indented runs,
// duplicate lines and brackets, trailing whitespace and CR, NBSP, form feed,
// U+FFFD, blank runs, a missing final newline on either side or both; both
// policies; contexts 1, 3 and full. Every pair is one file of one real
// repository, diffed once per context.

import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { writeFileSync } from "node:fs";
import { join } from "node:path";

import type { DiffFile, DiffHunk, DiffLine } from "@purr/api-types";
import * as git from "../src/git.ts";
import { comparisonKey, type WhitespacePolicy } from "../src/blockPairs.ts";
import { hideWhitespace } from "../src/hideWhitespace.ts";
import { shownDiffFiles } from "../src/shownDiff.ts";
import { tmpDir } from "./helpers/tmp.ts";

const CASES = 300;
const FULL = 100_000;
const CONTEXTS = [1, 3, FULL];
const POLICIES: WhitespacePolicy[] = ["all", "eol"];

/** mulberry32: a small seeded PRNG, so a failure reproduces. */
const prng = (seed: number) => {
  let a = seed >>> 0;
  return (): number => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
};

const BODIES = ["a", "b", "x()", "{", "}", "}", "", "", "return y;", "a", "n b", "f\fx", "u�"];
const INDENTS = ["", "", "  ", "    ", "\t"];
const TRAILS = ["", "", "", " ", "\r", "\t"];

interface Case {
  old: string[];
  next: string[];
  oldNewline: boolean;
  newNewline: boolean;
}

const generate = (random: () => number): Case => {
  const pick = <T>(items: readonly T[]): T => items[Math.floor(random() * items.length)]!;
  const line = () => pick(INDENTS) + pick(BODIES) + pick(TRAILS);
  const reindent = (l: string) => pick(INDENTS) + l.replace(/^[ \t]*/, "");
  const old = Array.from({ length: Math.floor(random() * 20) }, line);
  let next = [...old];
  const ops = 1 + Math.floor(random() * 4);
  for (let op = 0; op < ops; op += 1) {
    const at = Math.floor(random() * (next.length + 1));
    const len = 1 + Math.floor(random() * 5);
    switch (Math.floor(random() * 6)) {
      case 0: // re-indent a run
        next = next.map((l, i) => (i >= at && i < at + len ? reindent(l) : l));
        break;
      case 1: {
        // move a run elsewhere, re-indented
        const run = next.splice(at, len).map(reindent);
        const to = Math.floor(random() * (next.length + 1));
        next.splice(to, 0, ...run);
        break;
      }
      case 2: // delete a run
        next.splice(at, len);
        break;
      case 3: // insert new lines
        next.splice(at, 0, ...Array.from({ length: len }, line));
        break;
      case 4: // change trailing whitespace
        next = next.map((l, i) =>
          i >= at && i < at + len ? l.replace(/[ \t\r]*$/, "") + pick(TRAILS) : l,
        );
        break;
      default: // duplicate a line
        if (next.length > 0) next.splice(at, 0, next[Math.min(at, next.length - 1)]!);
    }
  }
  return {
    old,
    next,
    oldNewline: old.length === 0 || random() < 0.8,
    newNewline: next.length === 0 || random() < 0.8,
  };
};

const text = (lines: string[], newline: boolean) =>
  lines.length === 0 ? "" : lines.join("\n") + (newline ? "\n" : "");

/** A unit: a row, with the "No newline" marker that follows it, if any. */
interface Unit {
  row: DiffLine;
  marker: boolean;
}

const unitsOf = (hunk: DiffHunk): Unit[] => {
  const units: Unit[] = [];
  for (const row of hunk.lines) {
    if (row.type === "meta") units.at(-1)!.marker = true;
    else units.push({ row, marker: false });
  }
  return units;
};

const isChange = (row: DiffLine) => row.type === "add" || row.type === "del";

/** The oracle's own re-cut of one hunk's units to context `c`. */
const recut = (units: Unit[], c: number): Unit[][] => {
  const changes = units.flatMap((u, i) => (isChange(u.row) ? [i] : []));
  const groups: Unit[][] = [];
  let first = 0;
  for (let k = 1; k <= changes.length; k += 1) {
    if (k === changes.length || changes[k]! - changes[k - 1]! - 1 > 2 * c) {
      const from = Math.max(0, changes[first]! - c);
      const to = Math.min(units.length - 1, changes[k - 1]! + c);
      groups.push(units.slice(from, to + 1));
      first = k;
    }
  }
  return groups;
};

const unitKey = (u: Unit) =>
  `${u.row.type}:${u.row.oldNumber}:${u.row.newNumber}:${JSON.stringify(u.row.text)}:${u.marker}`;

const checkFile = (
  label: string,
  shownAt: Map<number, DiffFile>,
  c: number,
  policy: WhitespacePolicy,
  oldLines: string[],
  newLines: string[],
  caseOf: Case,
) => {
  const shown = shownAt.get(c)!;
  const { file: hidden, outcome } = hideWhitespace(shown, policy, c);
  const key = (s: string) => comparisonKey(s, policy);

  // The shown diff's rows, by side and line: their type, pairing and change block.
  const shownOld = new Map<number, { type: string; pair: number | null; block: string }>();
  const shownNew = new Map<number, { type: string; pair: number | null; block: string }>();
  shown.hunks.forEach((hunk, h) => {
    let block = 0;
    let inBlock = false;
    for (const row of hunk.lines) {
      if (row.type === "meta") continue;
      if (row.type === "context") {
        if (inBlock) block += 1;
        inBlock = false;
      } else inBlock = true;
      const id = `${h}:${block}`;
      if (row.oldNumber !== null)
        shownOld.set(row.oldNumber, { type: row.type, pair: row.newNumber, block: id });
      if (row.newNumber !== null)
        shownNew.set(row.newNumber, { type: row.type, pair: row.oldNumber, block: id });
    }
  });

  if (hidden === null) {
    assert.equal(outcome, "emptied", label);
    assert.ok(shown.status === "modified" && shown.oldPath === shown.path, label);
    return;
  }
  let additions = 0;
  let deletions = 0;
  for (const hunk of hidden.hunks) {
    const units = unitsOf(hunk);
    assert.ok(
      units.some((u) => isChange(u.row)),
      `${label}: every hunk has a change`,
    );
    // A side with no lines in the hunk starts on the line before; it numbers nothing.
    let o = hunk.oldStart;
    let n = hunk.newStart;
    for (const { row, marker } of units) {
      if (row.type === "del") {
        deletions += 1;
        assert.equal(row.oldNumber, o++, `${label}: old lines in order`);
        assert.equal(
          shownOld.get(row.oldNumber)?.type,
          "del",
          `${label}: a removal the shown diff has`,
        );
        assert.equal(
          row.text,
          oldLines[row.oldNumber - 1],
          `${label}: removed text is the old blob's`,
        );
        assert.equal(
          marker,
          row.oldNumber === oldLines.length && !caseOf.oldNewline,
          `${label}: del marker`,
        );
      } else if (row.type === "add") {
        additions += 1;
        assert.equal(row.newNumber, n++, `${label}: new lines in order`);
        assert.equal(
          shownNew.get(row.newNumber)?.type,
          "add",
          `${label}: an addition the shown diff has`,
        );
        assert.equal(
          row.text,
          newLines[row.newNumber - 1],
          `${label}: added text is the new blob's`,
        );
        assert.equal(
          marker,
          row.newNumber === newLines.length && !caseOf.newNewline,
          `${label}: add marker`,
        );
      } else {
        assert.equal(row.oldNumber, o++, `${label}: old lines in order`);
        assert.equal(row.newNumber, n++, `${label}: new lines in order`);
        assert.equal(
          row.text,
          newLines[row.newNumber - 1],
          `${label}: context carries the new text`,
        );
        const before = shownOld.get(row.oldNumber)!;
        if (before.type === "context") {
          assert.equal(
            before.pair,
            row.newNumber,
            `${label}: a kept pair stays paired the same way`,
          );
          assert.equal(oldLines[row.oldNumber - 1], row.text, `${label}: a kept pair is exact`);
        } else {
          const after = shownNew.get(row.newNumber)!;
          assert.equal(before.type, "del", label);
          assert.equal(after.type, "add", label);
          assert.equal(before.block, after.block, `${label}: a new pair stays inside one block`);
          const k = key(row.text);
          assert.ok(
            k !== null && key(oldLines[row.oldNumber - 1]!) === k,
            `${label}: equal under ${policy}`,
          );
        }
        assert.equal(
          marker,
          row.newNumber === newLines.length && !caseOf.newNewline,
          `${label}: context marker`,
        );
      }
    }
    // Context: `c` rows around the changes (fewer only at a file boundary), runs of at most 2c inside.
    const changes = units.flatMap((u, i) => (isChange(u.row) ? [i] : []));
    const lead = changes[0]!;
    const trail = units.length - 1 - changes.at(-1)!;
    assert.ok(
      lead === c || (lead < c && (hunk.oldStart <= 1 || hunk.newStart <= 1)),
      `${label}: leading context`,
    );
    const lastOld = units.findLast((u) => u.row.oldNumber !== null)?.row.oldNumber ?? 0;
    const lastNew = units.findLast((u) => u.row.newNumber !== null)?.row.newNumber ?? 0;
    assert.ok(
      trail === c || (trail < c && (lastOld === oldLines.length || lastNew === newLines.length)),
      `${label}: trailing context`,
    );
    for (let k = 1; k < changes.length; k += 1) {
      assert.ok(changes[k]! - changes[k - 1]! - 1 <= 2 * c, `${label}: no long context run inside`);
    }
    // Labels: kept where the hunk starts where a shown hunk starts, else none.
    const same = shown.hunks.find(
      (s) => s.oldStart === hunk.oldStart && s.newStart === hunk.newStart,
    );
    assert.equal(hunk.header, same?.header ?? "", `${label}: section label`);
  }
  assert.equal(hidden.additions, additions, `${label}: additions`);
  assert.equal(hidden.deletions, deletions, `${label}: deletions`);

  // The view at `c` is the full-context view cut to `c` (labels aside).
  if (c !== FULL) {
    const full = hideWhitespace(shownAt.get(FULL)!, policy, FULL).file;
    const expected = (full?.hunks ?? [])
      .flatMap((h) => recut(unitsOf(h), c))
      .map((g) => g.map(unitKey));
    const actual = hidden.hunks.map((h) => unitsOf(h).map(unitKey));
    assert.deepEqual(actual, expected, `${label}: same as full context cut to ${c}`);
  }
};

void test("the derived hidden view satisfies the oracle on random pairs", async (t) => {
  const random = prng(20261209);
  const cases = Array.from({ length: CASES }, () => generate(random));
  const root = tmpDir(t, "purr-hide-ws-prop-");
  const sh = (...args: string[]) =>
    execFileSync("git", args, { cwd: root, encoding: "utf8" }).trim();
  sh("init", "-q", "-b", "main");
  sh("config", "user.email", "t@t");
  sh("config", "user.name", "t");
  const name = (i: number) => `case${String(i).padStart(3, "0")}.txt`;
  cases.forEach((c, i) => writeFileSync(join(root, name(i)), text(c.old, c.oldNewline)));
  sh("add", "-A");
  sh("commit", "-qm", "old");
  const base = sh("rev-parse", "HEAD");
  cases.forEach((c, i) => writeFileSync(join(root, name(i)), text(c.next, c.newNewline)));
  sh("add", "-A");
  sh("commit", "-qm", "new");
  const head = sh("rev-parse", "HEAD");

  const shownByContext = new Map<number, Map<string, DiffFile>>();
  for (const context of CONTEXTS) {
    const raw = await git.rawDiffOrNull({ base, head, context, dir: root });
    shownByContext.set(
      context,
      new Map(
        (await shownDiffFiles(raw ?? "", { context, dir: root })).map((f) => [
          f.path ?? f.oldPath ?? "",
          f,
        ]),
      ),
    );
  }
  let checked = 0;
  cases.forEach((caseOf, i) => {
    const path = name(i);
    const shownAt = new Map(CONTEXTS.map((c) => [c, shownByContext.get(c)!.get(path)]));
    if (shownAt.get(FULL) === undefined) return; // unchanged pair
    const shownFiles = new Map([...shownAt].map(([c, f]) => [c, f!]));
    for (const policy of POLICIES) {
      for (const c of CONTEXTS) {
        checkFile(
          `${path} ${policy} -U${c}`,
          shownFiles,
          c,
          policy,
          caseOf.old,
          caseOf.next,
          caseOf,
        );
        checked += 1;
      }
    }
  });
  assert.ok(checked > CASES * 4, `most pairs differ (${checked} checks)`);
});

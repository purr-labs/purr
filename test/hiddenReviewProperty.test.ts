import { test } from "node:test";
import assert from "node:assert/strict";
import type { DiffFile } from "@purr/api-types";
import { scenario } from "./helpers/reviewScenario.ts";

export interface PropertyCase {
  path: string;
  before: string;
  after: string;
}

export function mulberry32(seed: number): () => number {
  let s = seed >>> 0;
  return function (): number {
    let t = (s += 0x6d2b79f5);
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export function generateCases(seed = 42): PropertyCase[] {
  const rng = mulberry32(seed);
  const cases: PropertyCase[] = [];

  // 1. Indent changes (10 cases)
  for (let i = 0; i < 10; i++) {
    const p = `indent_${i}.ts`;
    const ind1 = " ".repeat(2);
    const ind2 = " ".repeat(4 + Math.floor(rng() * 2) * 2);
    const v = Math.floor(rng() * 100);
    const b = `function f${i}() {\n${ind1}const a = ${v};\n${ind1}const b = 2;\n${ind1}return a + b;\n}\n`;
    const a =
      i % 2 === 0
        ? `function f${i}() {\n${ind2}const a = ${v};\n${ind2}const b = 2;\n${ind2}return a + b;\n}\n`
        : `function f${i}() {\n${ind2}const a = ${v + 100};\n${ind2}const b = 2;\n${ind2}return a + b;\n}\n`;
    cases.push({ path: p, before: b, after: a });
  }

  // 2. Trailing spaces (10 cases)
  for (let i = 0; i < 10; i++) {
    const p = `trailing_${i}.ts`;
    const sp = " ".repeat(1 + Math.floor(rng() * 4));
    const v = Math.floor(rng() * 100);
    const b = `const x${i} = ${v};\nconst y${i} = 2;\nconst z${i} = 3;\n`;
    const a =
      i % 2 === 0
        ? `const x${i} = ${v};${sp}\nconst y${i} = 2;\nconst z${i} = 3;\n`
        : `const x${i} = ${v};${sp}\nconst y${i} = ${v + 50};\nconst z${i} = 3;\n`;
    cases.push({ path: p, before: b, after: a });
  }

  // 3. A block moved past a line and re-indented (10 cases)
  for (let i = 0; i < 10; i++) {
    const p = `moved_${i}.ts`;
    const v = Math.floor(rng() * 100);
    const b = `function m${i}() {\n  const x = ${v};\n  if (true) {\n    const b1 = 2;\n    const b2 = 3;\n  }\n  const y = 4;\n}\n`;
    const a = `function m${i}() {\n  const b1 = 2;\n  const b2 = 3;\n  const x = ${v};\n  const y = 4;\n}\n`;
    cases.push({ path: p, before: b, after: a });
  }

  // 4. Blank-line runs (10 cases)
  for (let i = 0; i < 10; i++) {
    const p = `blank_${i}.ts`;
    const v = Math.floor(rng() * 100);
    const b = `const a${i} = ${v};\n\n\nconst b${i} = 2;\n`;
    const a =
      i % 2 === 0
        ? `const a${i} = ${v};\n\nconst b${i} = 2;\n`
        : `const a${i} = ${v + 10};\n\nconst b${i} = 2;\n`;
    cases.push({ path: p, before: b, after: a });
  }

  // 5. Missing EOF newline (10 cases)
  for (let i = 0; i < 10; i++) {
    const p = `eof_${i}.ts`;
    const v = Math.floor(rng() * 100);
    const b = `const e1_${i} = ${v};\nconst e2_${i} = 2;\n`;
    const a =
      i % 2 === 0
        ? `const e1_${i} = ${v};\nconst e2_${i} = 2;`
        : `const e1_${i} = ${v + 10};\nconst e2_${i} = 2;`;
    cases.push({ path: p, before: b, after: a });
  }

  // 6. Python (.py) files (10 cases)
  for (let i = 0; i < 10; i++) {
    const p = `py_${i}.py`;
    const v = Math.floor(rng() * 100);
    const b = `def f${i}(x):\n    if x:\n        y = ${v}\n        z = 2\n    return y + z\n`;
    const a =
      i % 2 === 0
        ? `def f${i}(x):\n    if x:\n        y = ${v}\n    z = 2\n    return y + z\n`
        : `def f${i}(x):\n    if x:\n        y = ${v + 20}\n    z = 2\n    return y + z\n`;
    cases.push({ path: p, before: b, after: a });
  }

  return cases;
}

export function generateMixedCases(seed = 1337, count = 20): PropertyCase[] {
  const rng = mulberry32(seed);
  const cases: PropertyCase[] = [];

  for (let i = 0; i < count; i++) {
    const isPy = i % 4 === 0;
    const ext = isPy ? "py" : "ts";
    const path = `mixed_${i}.${ext}`;

    const v1 = Math.floor(rng() * 100);
    const v2 = Math.floor(rng() * 100);
    const v3 = Math.floor(rng() * 100);
    const sp = " ".repeat(1 + Math.floor(rng() * 3));
    const ind = " ".repeat(4 + Math.floor(rng() * 2) * 2);
    const blockSize = 2 + Math.floor(rng() * 3);

    let before = "";
    let after = "";

    if (isPy) {
      const blockBeforeLines: string[] = [];
      const blockAfterLines: string[] = [];
      for (let b = 0; b < blockSize; b++) {
        blockBeforeLines.push(`        b${b} = ${v1 + b}`);
        blockAfterLines.push(`    b${b} = ${v1 + b}`);
      }
      before = `def f${i}():\n    x = ${v1}\n    if x > 10:\n${blockBeforeLines.join("\n")}\n    return x\n\n\ndef g${i}():\n    y = ${v2}\n    return y\n`;
      after = `def f${i}():\n${blockAfterLines.join("\n")}\n    x = ${v1 + 5}${sp}\n    return x\n\ndef g${i}():\n        y = ${v2}\n        return y\n`;
    } else {
      const blockBeforeLines: string[] = [];
      const blockAfterLines: string[] = [];
      for (let b = 0; b < blockSize; b++) {
        blockBeforeLines.push(`    const b${b} = ${v1 + b};`);
        blockAfterLines.push(`  const b${b} = ${v1 + b};`);
      }
      before = `function f${i}() {\n  const x = ${v1};\n  if (true) {\n${blockBeforeLines.join("\n")}\n  }\n  const y = ${v2};\n  return x + y;\n}\n\n\nfunction g${i}() {\n  const a = ${v3};\n  return a;\n}\n`;
      after = `function f${i}() {\n${blockAfterLines.join("\n")}\n  const x = ${v1};${sp}\n  const y = ${v2};\n  return x + y;\n}\n\nfunction g${i}() {\n${ind}const a = ${v3 + 10};\n${ind}return a;\n}`;
    }

    cases.push({ path, before, after });
  }

  return cases;
}

interface DiffRow {
  side: "LEFT" | "RIGHT";
  line: number;
}

async function runCases(
  t: import("node:test").TestContext,
  cases: PropertyCase[],
  mode: "shown" | "hidden",
) {
  const baseTree: Record<string, string> = {};
  const headTree: Record<string, string> = {};
  for (const c of cases) {
    baseTree[c.path] = c.before;
    headTree[c.path] = c.after;
  }

  const s = await scenario(t, [baseTree, headTree]);
  if (mode === "hidden") {
    await s.setMode("hidden");
  }

  let reviewedCount = 0;
  for (const c of cases) {
    const url =
      mode === "hidden" ? `${s.pr}/diff?path=${c.path}&ws=hide` : `${s.pr}/diff?path=${c.path}`;
    const res = await fetch(url);
    assert.equal(res.status, 200);
    // oxlint-disable-next-line no-unsafe-type-assertion -- test response
    const data = (await res.json()) as { files: DiffFile[] };
    const rows: DiffRow[] = [];
    for (const file of data.files) {
      for (const hunk of file.hunks) {
        for (const line of hunk.lines) {
          if (line.type === "del" && typeof line.oldNumber === "number") {
            rows.push({ side: "LEFT", line: line.oldNumber });
          } else if (line.type === "add" && typeof line.newNumber === "number") {
            rows.push({ side: "RIGHT", line: line.newNumber });
          }
        }
      }
    }

    for (const r of rows) {
      const writeRes = await s.lines("head", c.path, r.side, r.line, r.line, true, mode);
      assert.equal(writeRes.status, 200);
      const cov = await s.coverage("head", c.path, mode);
      if (r.side === "RIGHT") {
        assert.ok(cov.newLines.includes(r.line), `RIGHT line ${r.line} of ${c.path} covered`);
      } else {
        assert.ok(cov.oldLines.includes(r.line), `LEFT line ${r.line} of ${c.path} covered`);
      }
    }

    const session = await s.session();
    const f = session.headFiles.find((file) => file.path === c.path);
    assert.ok(f, `file ${c.path} present in headFiles`);

    if (f.nothingToReview) {
      assert.equal(rows.length, 0);
      assert.equal(f.coverage?.total, 0);
      assert.equal(f.reviewed, false);
    } else {
      assert.equal(f.reviewed, true, `file ${c.path} should be reviewed`);
      assert.equal(f.coverage?.covered, f.coverage?.total);
      assert.equal(f.coverage?.total, rows.length);
      reviewedCount++;
      assert.equal(session.summary.reviewed, reviewedCount);
    }
  }

  const finalSession = await s.session();
  assert.equal(finalSession.summary.reviewed, finalSession.summary.total);
  assert.equal(finalSession.summary.reviewed, reviewedCount);
}

void test("property: every shown change is reviewable in shown mode", async (t) => {
  const cases = generateCases(42);
  await runCases(t, cases, "shown");
});

void test("property: every shown change is reviewable in hidden mode", async (t) => {
  const cases = generateCases(42);
  await runCases(t, cases, "hidden");
});

void test("property: mixed-category files with multiple hunks are reviewable in shown mode", async (t) => {
  const cases = generateMixedCases(1337, 20);
  await runCases(t, cases, "shown");
});

void test("property: mixed-category files with multiple hunks are reviewable in hidden mode", async (t) => {
  const cases = generateMixedCases(1337, 20);
  await runCases(t, cases, "hidden");
});

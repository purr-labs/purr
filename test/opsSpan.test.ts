import { test } from "node:test";
import assert from "node:assert/strict";

import {
  ABSENT_BLOB,
  MAX_BUNDLE_BYTES,
  applyMoveSpan,
  applyDeleteSpan,
  canonicalizeBundleJson,
  parseOpBundle,
  repoPathSchema,
  type OpBundleV1,
} from "@purr/ops";

const enc = new TextEncoder();
const dec = new TextDecoder();

const textMap = (entries: Record<string, string | null>): Map<string, Uint8Array | null> => {
  const map = new Map<string, Uint8Array | null>();
  for (const [k, v] of Object.entries(entries)) {
    map.set(k, v === null ? null : enc.encode(v));
  }
  return map;
};

void test("move_span: extracts a function block into a brand-new file and preserves byte-exact line endings", () => {
  const src = "const a = 1;\r\nfunction helper() {\r\n  return 42;\r\n}\r\nconst b = 2;\r\n";
  const inputs = textMap({ "src/a.ts": src });
  const res = applyMoveSpan(inputs, {
    kind: "move_span",
    srcPath: "src/a.ts",
    srcRange: [2, 4],
    dstPath: "src/helper.ts",
    dstInsertLine: 1,
  });
  assert.equal(res.ok, true);
  if (!res.ok) return;

  assert.equal(dec.decode(res.outputs.get("src/a.ts")!), "const a = 1;\r\nconst b = 2;\r\n");
  assert.equal(
    dec.decode(res.outputs.get("src/helper.ts")!),
    "function helper() {\r\n  return 42;\r\n}\r\n",
  );
  assert.equal(res.summary.linesMoved, 3);
  assert.equal(res.summary.filesTouched, 2);

  const movedMap = res.lineMaps.find(
    (m) => m.srcPath === "src/a.ts" && m.dstPath === "src/helper.ts",
  );
  assert.ok(movedMap);
  assert.deepEqual(movedMap.pairs, [
    { srcLine: 2, dstLine: 1, kind: "moved" },
    { srcLine: 3, dstLine: 2, kind: "moved" },
    { srcLine: 4, dstLine: 3, kind: "moved" },
  ]);

  const srcSurviving = res.lineMaps.find(
    (m) => m.srcPath === "src/a.ts" && m.dstPath === "src/a.ts",
  );
  assert.ok(srcSurviving);
  assert.deepEqual(srcSurviving.pairs, [
    { srcLine: 1, dstLine: 1, kind: "preserved" },
    { srcLine: 5, dstLine: 2, kind: "preserved" },
  ]);
});

void test("move_span: intra-file move upward and downward computes exact 1-based LineCorrespondence", () => {
  const lines = ["L1", "L2", "L3", "L4", "L5"].join("\n") + "\n";

  // Move [4, 5] upward before line 2 -> [L1, L4, L5, L2, L3]
  const up = applyMoveSpan(textMap({ "f.ts": lines }), {
    kind: "move_span",
    srcPath: "f.ts",
    srcRange: [4, 5],
    dstPath: "f.ts",
    dstInsertLine: 2,
  });
  assert.equal(up.ok, true);
  if (!up.ok) return;
  assert.equal(
    dec.decode(up.outputs.get("f.ts")!),
    ["L1", "L4", "L5", "L2", "L3"].join("\n") + "\n",
  );
  assert.equal(up.lineMaps.length, 1);
  assert.deepEqual(up.lineMaps[0]!.pairs, [
    { srcLine: 1, dstLine: 1, kind: "preserved" },
    { srcLine: 4, dstLine: 2, kind: "moved" },
    { srcLine: 5, dstLine: 3, kind: "moved" },
    { srcLine: 2, dstLine: 4, kind: "preserved" },
    { srcLine: 3, dstLine: 5, kind: "preserved" },
  ]);

  // Move [2, 3] downward before line 5 -> [L1, L4, L2, L3, L5]
  const down = applyMoveSpan(textMap({ "f.ts": lines }), {
    kind: "move_span",
    srcPath: "f.ts",
    srcRange: [2, 3],
    dstPath: "f.ts",
    dstInsertLine: 5,
  });
  assert.equal(down.ok, true);
  if (!down.ok) return;
  assert.equal(
    dec.decode(down.outputs.get("f.ts")!),
    ["L1", "L4", "L2", "L3", "L5"].join("\n") + "\n",
  );
  assert.deepEqual(down.lineMaps[0]!.pairs, [
    { srcLine: 1, dstLine: 1, kind: "preserved" },
    { srcLine: 4, dstLine: 2, kind: "preserved" },
    { srcLine: 2, dstLine: 3, kind: "moved" },
    { srcLine: 3, dstLine: 4, kind: "moved" },
    { srcLine: 5, dstLine: 5, kind: "preserved" },
  ]);
});

void test("move_span: rejects overlapping intra-file dstInsertLine inside srcRange", () => {
  const lines = ["L1", "L2", "L3", "L4", "L5"].join("\n") + "\n";
  for (const badInsert of [2, 3, 4]) {
    const res = applyMoveSpan(textMap({ "f.ts": lines }), {
      kind: "move_span",
      srcPath: "f.ts",
      srcRange: [2, 3],
      dstPath: "f.ts",
      dstInsertLine: badInsert,
    });
    assert.equal(res.ok, false, `expected dstInsertLine=${badInsert} to fail`);
  }
});

void test("move_span: reindent strips and adds uniform ASCII indent and rejects lines missing stripPrefix", () => {
  const src = "function outer() {\n  const x = 1;\n\n  return x;\n}\n";
  const okRes = applyMoveSpan(textMap({ "a.ts": src, "b.ts": "" }), {
    kind: "move_span",
    srcPath: "a.ts",
    srcRange: [2, 4],
    dstPath: "b.ts",
    dstInsertLine: 1,
    reindent: { stripPrefix: "  ", addPrefix: "    " },
  });
  assert.equal(okRes.ok, true);
  if (okRes.ok) {
    assert.equal(dec.decode(okRes.outputs.get("b.ts")!), "    const x = 1;\n\n    return x;\n");
  }

  const badSrc = "  const x = 1;\nconst y = 2;\n";
  const badRes = applyMoveSpan(textMap({ "a.ts": badSrc, "b.ts": "" }), {
    kind: "move_span",
    srcPath: "a.ts",
    srcRange: [1, 2],
    dstPath: "b.ts",
    dstInsertLine: 1,
    reindent: { stripPrefix: "  ", addPrefix: "" },
  });
  assert.equal(badRes.ok, false);
});

void test("move_span: reindent fails closed on indentation-significant extensions (.py, .yaml, Makefile)", () => {
  for (const path of ["src/app.py", "config/deploy.yaml", "Makefile", "sub/file.yml"]) {
    const res = applyMoveSpan(textMap({ [path]: "  x = 1\n", "out.ts": "" }), {
      kind: "move_span",
      srcPath: path,
      srcRange: [1, 1],
      dstPath: "out.ts",
      dstInsertLine: 1,
      reindent: { stripPrefix: "  ", addPrefix: "" },
    });
    assert.equal(res.ok, false, `expected reindent on ${path} to fail closed`);
  }
});

void test("move_span: deleteEmptySrc removes source file when moving all lines out", () => {
  const res = applyMoveSpan(textMap({ "only.ts": "export const x = 1;\n" }), {
    kind: "move_span",
    srcPath: "only.ts",
    srcRange: [1, 1],
    dstPath: "new.ts",
    dstInsertLine: 1,
    deleteEmptySrc: true,
  });
  assert.equal(res.ok, true);
  if (!res.ok) return;
  assert.equal(res.outputs.get("only.ts"), ABSENT_BLOB);
  assert.equal(dec.decode(res.outputs.get("new.ts")!), "export const x = 1;\n");
});

void test("delete_span: removes contiguous range and emits bijective line correspondence for surviving lines", () => {
  const src = ["L1", "L2", "L3", "L4", "L5"].join("\n") + "\n";
  const res = applyDeleteSpan(textMap({ "a.ts": src }), {
    kind: "delete_span",
    path: "a.ts",
    range: [2, 4],
  });
  assert.equal(res.ok, true);
  if (!res.ok) return;
  assert.equal(dec.decode(res.outputs.get("a.ts")!), "L1\nL5\n");
  assert.equal(res.summary.linesDeleted, 3);
  assert.deepEqual(res.lineMaps[0]!.pairs, [
    { srcLine: 1, dstLine: 1, kind: "preserved" },
    { srcLine: 5, dstLine: 2, kind: "preserved" },
  ]);

  const delFile = applyDeleteSpan(textMap({ "a.ts": src }), {
    kind: "delete_span",
    path: "a.ts",
    range: [1, 5],
    deleteFile: true,
  });
  assert.equal(delFile.ok, true);
  if (delFile.ok) {
    assert.equal(delFile.outputs.get("a.ts"), ABSENT_BLOB);
  }
});

void test("schema: rejects path traversal ('../a.ts', '/etc/passwd', '.git/config', NUL bytes) and oversized bundles", () => {
  for (const bad of [
    "../a.ts",
    "foo/../bar.ts",
    "/etc/passwd",
    ".git/config",
    "a/.git/HEAD",
    "a\0b.ts",
    "",
  ]) {
    assert.equal(
      repoPathSchema.safeParse(bad).success,
      false,
      `expected path ${JSON.stringify(bad)} to be rejected`,
    );
  }
  assert.equal(repoPathSchema.safeParse("src/valid-file_1.ts").success, true);

  const zero = "0".repeat(40);
  const validBundle: OpBundleV1 = {
    v: 1,
    steps: [
      {
        op: { kind: "delete_span", path: "a.ts", range: [1, 1], deleteFile: true },
        inputs: { "a.ts": "a".repeat(40) },
        outputs: { "a.ts": zero },
      },
    ],
    boundary: {
      baseBlobs: { "a.ts": "a".repeat(40) },
      headBlobs: { "a.ts": zero },
    },
  };
  const canonical = canonicalizeBundleJson(validBundle);
  assert.deepEqual(parseOpBundle(canonical), validBundle);

  const huge = "x".repeat(MAX_BUNDLE_BYTES + 1);
  assert.throws(() => parseOpBundle(huge), /exceeds/i);
});

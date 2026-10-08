import { test } from "node:test";
import assert from "node:assert/strict";
import { terminalSafe, terminalSafeLines } from "../src/terminalText.ts";

void test("terminalSafe replaces C0 controls (except tab -> space), DEL, and C1 controls with U+FFFD", () => {
  // C0 controls: NUL, BEL, LF, CR, ESC
  assert.strictEqual(terminalSafe("hello\x00world"), "hello\uFFFDworld");
  assert.strictEqual(terminalSafe("bell\x07sound"), "bell\uFFFDsound");
  assert.strictEqual(terminalSafe("line\nbreak"), "line\uFFFDbreak");
  assert.strictEqual(terminalSafe("cr\rreturn"), "cr\uFFFDreturn");
  assert.strictEqual(terminalSafe("escape\x1bcode"), "escape\uFFFDcode");

  // Tabs become spaces
  assert.strictEqual(terminalSafe("col1\tcol2"), "col1 col2");
  assert.strictEqual(terminalSafe("\t\t"), "  ");

  // DEL (U+007F)
  assert.strictEqual(terminalSafe("del\x7fchar"), "del\uFFFDchar");

  // C1 controls (U+0080 to U+009F)
  assert.strictEqual(terminalSafe("c1_start\x80test"), "c1_start\uFFFDtest");
  assert.strictEqual(terminalSafe("c1_end\x9ftest"), "c1_end\uFFFDtest");

  // Non-controls (U+00A0 and above) are preserved
  assert.strictEqual(terminalSafe("nbsp\u00A0space"), "nbsp\u00A0space");
  assert.strictEqual(terminalSafe("emoji 🐱 and text"), "emoji 🐱 and text");
  assert.strictEqual(terminalSafe(""), "");
});

void test("terminalSafe strips bidirectional embedding, override, and isolate controls", () => {
  // Test required: terminalSafe("src/‮evil.ts") contains no U+202E
  const evil = "src/‮evil.ts";
  const sanitized = terminalSafe(evil);
  assert.strictEqual(sanitized.includes("\u202E"), false, "must contain no U+202E");
  assert.strictEqual(sanitized, "src/\uFFFDevil.ts");

  // Embedding and override controls: U+202A to U+202E
  assert.strictEqual(terminalSafe("a\u202Ab"), "a\uFFFDb"); // LRE
  assert.strictEqual(terminalSafe("a\u202Bb"), "a\uFFFDb"); // RLE
  assert.strictEqual(terminalSafe("a\u202Cb"), "a\uFFFDb"); // PDF
  assert.strictEqual(terminalSafe("a\u202Db"), "a\uFFFDb"); // LRO
  assert.strictEqual(terminalSafe("a\u202Eb"), "a\uFFFDb"); // RLO

  // Directional isolate controls: U+2066 to U+2069
  assert.strictEqual(terminalSafe("a\u2066b"), "a\uFFFDb"); // LRI
  assert.strictEqual(terminalSafe("a\u2067b"), "a\uFFFDb"); // RLI
  assert.strictEqual(terminalSafe("a\u2068b"), "a\uFFFDb"); // FSI
  assert.strictEqual(terminalSafe("a\u2069b"), "a\uFFFDb"); // PDI
});

void test("terminalSafeLines keeps line breaks and sanitizes each line", () => {
  const input = "first line\x1b[31m colored\nsecond line\x1b[0m normal";
  const output = terminalSafeLines(input);
  assert.strictEqual(output.includes("\x1b"), false, "must contain no ESC");
  assert.strictEqual((output.match(/\n/g) ?? []).length, 1, "must keep exactly one newline");
  assert.strictEqual(output, "first line\uFFFD[31m colored\nsecond line\uFFFD[0m normal");
});

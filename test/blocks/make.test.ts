import { test } from "node:test";
import assert from "node:assert/strict";

import {
  cut,
  keywords,
  parsesAsOther,
  PUNCTUATION,
  testDamagedCode,
} from "../helpers/blockDamage.ts";
import { blocksOf, detailsOf, outline } from "../helpers/blocks.ts";

const details = async (code: string[]): Promise<string[]> =>
  detailsOf(await blocksOf("make", code), code);

void test("rules end with the last line of their recipe", async () => {
  const code = `all: a b
	go
	stop

# why
b:: c \\
  d | e
	go

%.o: %.c ; go
c: d
e f &: g
	if a; then \\
	  go; \\
	fi
ifdef A
	go
endif

ifdef B
C = 1
endif
d: ; go
.PHONY: d`.split("\n");
  assert.deepEqual(await details(code), [
    'entry 1-3 "all: a b"',
    'entry 6-8 "b:: c \\ / d | e"',
    'entry 12-18 "e f &: g"',
    '  if 16-18 "ifdef A" endif',
    'if 20-22 "ifdef B" endif',
  ]);
});

void test("a rule goes on to the end of the condition its last lines are in, up to three deep", async () => {
  const condition = (inside: string, isInElse: boolean): string =>
    isInElse ? `ifdef A\nB = 1\nelse\n${inside}endif\n` : `ifdef A\n${inside}endif\n`;
  const branches = [false, true];
  for (const a of branches) {
    for (const b of branches) {
      for (const c of branches) {
        const shape = `${a} ${b} ${c}`;
        const two = condition(condition("\tgo\n", b), a);
        const three = condition(condition(condition("\tgo\n", c), b), a);
        const four = condition(three, a);
        for (const code of [two, three]) {
          const text = `d: e\n\tgo\n${code}F = 1\n`;
          const first = (await outline("make", text))!.split("\n")[0];
          assert.equal(first, `entry 1-${text.split("\n").length - 2}`, shape);
        }
        // Deeper than that is no block, as a part of the rule would be wrong.
        assert.doesNotMatch((await outline("make", `d: e\n\tgo\n${four}`))!, /entry/, shape);
      }
    }
  }
  const elsif =
    "d: e\n\tgo\nifdef A\nelse ifdef B\nifdef C\nD = 1\nelse ifdef E\n\tgo\nendif\nendif\n";
  assert.match((await outline("make", elsif))!, /^entry 1-10\n/);
  // A rule of its own in a condition is no part of the one before it.
  const own = "d: e\n\tgo\nifdef A\nifdef B\nf: g\n\tgo\nendif\nendif\n";
  assert.match((await outline("make", own))!, /^entry 1-2\n/);
});

void test("an unpaired bracket in an error costs only the blocks around it", async () => {
  const code = "a: b\n\tgo\n\nc: d(:\n\nf: g\n\tgo\n\tstop\n";
  assert.equal(await outline("make", code), "entry 1-2\nentry 6-8");
});

void test("conditions and their branches", async () => {
  const code = `ifeq ($(A),b)
C = 1
else ifneq "$(A)" "c"
C = 2
else ifdef D
C = 3
else
C = 4
endif # A
ifndef E
  ifeq 'a' 'b'
  C = 5
  endif
else
C = 6
endif
ifdef F
endif`.split("\n");
  assert.deepEqual(await details(code), [
    'if 1-3 "ifeq ($(A),b)" else',
    'else 3-5 "else ifneq "$(A)" "c"" else after 1',
    'else 5-7 "else ifdef D" else after 3',
    'else 7-9 "else" endif after 5',
    'if 10-14 "ifndef E" else',
    "  if 11-13 \"ifeq 'a' 'b'\" endif",
    'else 14-16 "else" endif after 10',
  ]);
});

void test("definitions, and variables over several lines", async () => {
  const code = `define A
  go
endef
override define B =
ifdef C
endef
define D
endef
E := a \\
  b \\
  c
F = a`.split("\n");
  assert.deepEqual(await details(code), [
    'entry 1-3 "define A" endef',
    'entry 4-6 "define B" endef',
    'entry 7-8 "define D" endef',
    'entry 9-11 "E :="',
  ]);
});

void test("a definition in a definition leaves the file without blocks", async () => {
  // The grammar ends both at the first `endef`.
  const code = "define A\ndefine B\n  go\nendef\nendef\n";
  assert.equal(await outline("make", code), null);
  // Without the last one, the first could have lost its own.
  assert.equal(await outline("make", code.slice(0, -"endef\n".length)), "");
});

void test("the lines of a rule that lost its colon are not the names of one", async () => {
  const code = "a: b\n\tgo\n\nc\n\techo d: e\n\tstop\n";
  assert.equal(await outline("make", code), "entry 1-2");
  assert.equal(await outline("make", code.replace("c\n", "c:\n")), "entry 1-2\nentry 4-6");
  assert.equal(await outline("make", "a \\\n  b: c\n\tgo\n"), "entry 1-3");
});

void test("words of a condition that were read as something else", async () => {
  const around = (lines: string): string => `a: b\n\tgo\n${lines}\n\tstop\n`;
  // After a tab, in a recipe, they are lines for the shell.
  assert.equal(await outline("make", around("\tifdef A\n\tgo\n\tendif")), "entry 1-6");
  assert.equal(await outline("make", around("\tgo\n\tendif")), null);
  assert.equal(await outline("make", around("\tifeq (a,b)\n\tgo")), null);
  assert.equal(await outline("make", around("\techo endif ifdef")), "entry 1-4");
  const nested = "ifdef A\n  ifdef B\n  C = 1\n  endif\nendif\n";
  assert.equal(await outline("make", nested), "if 1-5\n  if 2-4");
  assert.equal(await outline("make", nested.replace("ifdef B", "ifde B")), null);
});

testDamagedCode([
  {
    file: "Harbour.mk",
    language: "make",
    damages: [
      ...PUNCTUATION,
      ["tab", /^\t/gm, cut],
      ["equals sign", /=/g, cut],
      ...keywords("ifdef|ifndef|ifeq|ifneq|endif|define|endef"),
      // What is before goes on, or ends there.
      ...parsesAsOther([...keywords("else"), ["backslash", /\\$/gm, cut]]),
      ["doubled word", /\b(?:ifn?def|ifn?eq|else|endif|define|endef)\b/g, (w) => `${w} ${w}`],
    ],
  },
]);

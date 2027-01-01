import { test } from "node:test";
import assert from "node:assert/strict";

import {
  CONTINUATION,
  cut,
  missing,
  misspelt,
  parsesAsOther,
  PUNCTUATION,
  testDamagedCode,
} from "../helpers/blockDamage.ts";
import { blocksOf, detailsOf, outline } from "../helpers/blocks.ts";

const details = async (code: string[]): Promise<string[]> =>
  detailsOf(await blocksOf("dockerfile", code), code);

void test("instructions that go on after a backslash", async () => {
  const code = `FROM a AS b
RUN c \\
  # why
  && d \\

  && e

RUN --mount=type=cache \\
  f
run g
ENV A=b \\
  C=d
ENV E=f
LABEL a=b \\
  c="d"
HEALTHCHECK --interval=5m \\
  CMD a \\
    || b
ONBUILD RUN a \\
  b
CMD ["a", \\
  "b"]`.split("\n");
  assert.deepEqual(await details(code), [
    'entry 2-6 "RUN c "',
    'entry 8-9 "RUN --mount=type=cache \\ / f"',
    'entry 11-12 "ENV"',
    'entry 14-15 "LABEL"',
    'entry 17-18 "CMD a "',
    'entry 19-20 "RUN a "',
    'array 21-22 "[" ]',
  ]);
});

void test("heredocs end with their word", async () => {
  const code = `RUN <<EOT
RUN a \\
EOT
RUN <<-"EOT" bash
	a
	EOT
RUN a && \\
  b <<X
X
COPY <<A <<B /c/
a
A
b
B
ADD --chown=d <<A /c
a
A`.split("\n");
  assert.deepEqual(await details(code), [
    'entry 1-3 "RUN <<EOT" EOT',
    'entry 4-6 "RUN <<-"EOT" bash" EOT',
    'entry 7-9 "RUN a && \\ / b <<X" X',
    'entry 10-14 "COPY <<A <<B /c/" B',
    'entry 15-17 "ADD --chown=d <<A /c" A',
  ]);
});

void test("an instruction the grammar ended too early leaves the file without blocks", async () => {
  // It takes no more than one line between two comments.
  const code = "FROM a\nRUN b \\\n  # c\n  && d \\\n  && e\n";
  assert.equal(await outline("dockerfile", code), "entry 2-5");
  assert.equal(await outline("dockerfile", code.replace("d \\", "d \\ \n  # e")), null);
});

testDamagedCode([
  {
    file: "Harbour.Dockerfile",
    language: "dockerfile",
    depth: 1,
    damages: [
      // Any text is a command, so without one of these an instruction can end elsewhere.
      ...parsesAsOther(PUNCTUATION),
      [CONTINUATION, /\\$|<<-?/gm, cut],
      ["quote", /"/g, cut],
      ...misspelt("FROM|RUN|ENV|COPY|LABEL|CMD|ENTRYPOINT|EOT|SCRIPT|ONE|TWO"),
      ...missing("FROM|RUN|ENV|COPY|LABEL|CMD|ENTRYPOINT|EOT|SCRIPT|ONE|TWO"),
      ["doubled word", /\b(?:RUN|EOT|SCRIPT|ONE|TWO)\b/g, (word) => `${word} ${word}`],
    ],
  },
]);

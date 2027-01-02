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
    'entry 1-22 "FROM a AS b"',
    '  entry 2-6 "RUN c "',
    '  entry 8-9 "RUN --mount=type=cache \\ / f"',
    '  entry 11-12 "ENV"',
    '  entry 14-15 "LABEL"',
    '  entry 17-18 "CMD a "',
    '  entry 19-20 "RUN a "',
    '  array 21-22 "[" ]',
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
  assert.equal(await outline("dockerfile", code), "entry 1-5\n  entry 2-5");
  assert.equal(await outline("dockerfile", code.replace("d \\", "d \\ \n  # e")), null);
});

void test("stages, named or not, up to the next one", async () => {
  const code = `# syntax
ARG A=1
FROM a AS b
RUN c

# about d
# and more
FROM --platform=x d
COPY --from=b e f
RUN <<EOT
FROM g
EOT
RUN h \\
  FROM i
FROM j
FROM k

WORKDIR /l
# the end`.split("\n");
  assert.deepEqual(await details(code), [
    'entry 3-4 "FROM a AS b"',
    'entry 8-14 "FROM --platform=x d"',
    '  entry 10-12 "RUN <<EOT" EOT',
    '  entry 13-14 "RUN h "',
    'entry 16-18 "FROM k"',
  ]);
});

void test("an instruction that took in the next one leaves the file without blocks", async () => {
  const around = (lines: string): string => `FROM a\nRUN b \\\n  c\n${lines}\nRUN d\n`;
  for (const lost of [
    "RUN --mount=type=cache,target=/x\nCOPY a b \\\n  c",
    "RUN --mount=type=cache \\\n  --mount=type=bind\nCOPY a b \\\n  c",
    "RUN --mount=type=cache \\\n  # why\n\n  --mount=type=bind\nCOPY a b",
    "RUN\nCOPY a b",
    "ENTRYPOINT\nCOPY a b",
    "ENV\nENV a=b",
    "ENV a\n/b",
    "COPY --from=a\nFROM b",
    "HEALTHCHECK --interval=5m CMD\nCOPY a b",
  ])
    assert.equal(await outline("dockerfile", around(lost)), null, lost);
  for (const whole of [
    "RUN --mount=type=cache \\\n  # why \\\n\n  --mount=type=bind \\  \n  a",
    "RUN --mount=type=cache \\\n  --mount=type=bind <<EOT\na\nEOT",
    "RUN \\\n  a < b",
    "COPY <<A <<B /c/\na\nA\nb\nB",
    'CMD [ \\\n  "a", \\\n  "b" ]',
  ])
    assert.notEqual(await outline("dockerfile", around(whole)), null, whole);
});

void test("a space after the last path takes the next lines in, which is no fault of the code", async () => {
  const code = (next: string): string =>
    `FROM a\nRUN b \\\n  c\nCOPY . /d \n${next}\nRUN e \\\n  f\n`;
  assert.equal(await outline("dockerfile", code("CMD g")), "entry 1-7\n  entry 2-3\n  entry 6-7");
  assert.equal(await outline("dockerfile", code("FROM g")), null);
});

void test("errors that are no fault of the code, and can't move the end of anything", async () => {
  const stage = (line: string): string => `FROM a\nRUN b \\\n  c\n${line}\nRUN d\n`;
  const end = (line: string): number => stage(line).split("\n").length - 1;
  for (const line of [
    'LABEL maintainer "A B <a@b.c>"',
    "COPY --link a b",
    "COPY --link --from=a b c",
    "RUN --mount=type=bind,rw --mount=type=cache e",
  ])
    assert.equal(
      await outline("dockerfile", stage(line)),
      `entry 1-${end(line)}\n  entry 2-3`,
      line,
    );
  // These could be what is left of something longer.
  for (const line of [
    "  && e",
    "ROM f",
    "EOT",
    "LABEL a b \\\n  ! c",
    "LABEL e COPY f g",
    "COPY e -- f",
    "COPY --link\n  e f",
    "RUN --mount=type=bind,rw\n  --mount=type=cache e",
    "<<<<<<< HEAD",
  ])
    assert.doesNotMatch((await outline("dockerfile", stage(line))) ?? "", /entry 1-/, line);
  // So could the line after an instruction, which then goes on past where it seems to end.
  assert.equal(await outline("dockerfile", 'FROM a\nRUN b \\\n  c\n["e", "f"]\n'), "");
  assert.equal(
    await outline("dockerfile", 'FROM a\nRUN b \\\n  c\nRUN d\n["e", "f"]\n'),
    "entry 2-3",
  );
});

void test("an instruction doesn't end with the line between two sides of a conflict", async () => {
  const code = `FROM a
ENV b=1 \\
<<<<<<< ours
  c=2

RUN d \\
||||||| base
=======

RUN e \\
>>>>>>> theirs
  f

RUN g \\
  h
`;
  assert.doesNotMatch((await outline("dockerfile", code)) ?? "", /entry 6-/);
});

void test("a stage doesn't go on over a FROM the grammar can't read", async () => {
  for (const broken of ["FROM", "FROM --platform=x", "FROM d AS", "FROM d e", "FROM d AS e f"])
    for (const rest of ["", "\n", "\nRUN g\n"]) {
      const found = (await outline("dockerfile", `FROM a\nCOPY b c\n\n${broken}${rest}`)) ?? "";
      assert.match(found, /^(entry 1-2)?$/, `${broken}${rest}`);
    }
  // These are right, whatever the grammar makes of them.
  for (const unusual of [
    "FROM --platform=$BUILDPLATFORM d AS e",
    "FROM ${IMG:-d}",
    "FROM ${IMG:-d}:${TAG:-1} AS e",
    "FROM d@sha256:0f1e",
    "FROM d:1@sha256:0f1e AS e",
    "from d as e",
    "FROM d AS e-1.2",
  ]) {
    const found = (await outline("dockerfile", `FROM a\nCOPY b c\n\n${unusual}\nRUN g\n`)) ?? "";
    assert.match(found, /^(entry 1-2(\nentry 4-5)?)?$/, unusual);
  }
});

void test("an unpaired bracket in an error costs only the blocks around it", async () => {
  const code = 'FROM a\nRUN b \\\n  c\n\nCMD ["d", "e"\n\nFROM f\nRUN g \\\n  h\n';
  assert.match((await outline("dockerfile", code)) ?? "null", /entry 2-3/);
});

testDamagedCode([
  {
    file: "Harbour.Dockerfile",
    language: "dockerfile",
    depth: 2,
    damages: [
      // Any text is a command, so without one of these an instruction can end elsewhere.
      ...parsesAsOther(PUNCTUATION),
      [CONTINUATION, /\\$|<<-?/gm, cut],
      ["what an instruction is for", /(?<=^(?:RUN --mount=\S+|RUN|CMD|ENTRYPOINT)) .*$/gm, cut],
      ["quote", /"/g, cut],
      ...misspelt("FROM|RUN|ENV|COPY|LABEL|CMD|ENTRYPOINT|EOT|SCRIPT|ONE|TWO"),
      ...missing("FROM|RUN|ENV|COPY|LABEL|CMD|ENTRYPOINT|EOT|SCRIPT|ONE|TWO"),
      ["doubled word", /\b(?:FROM|RUN|EOT|SCRIPT|ONE|TWO)\b/g, (word) => `${word} ${word}`],
    ],
  },
]);

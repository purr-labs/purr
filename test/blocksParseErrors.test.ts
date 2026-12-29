import { test } from "node:test";
import assert from "node:assert/strict";

import type { CodeBlock } from "@purr/api-types";

import { isDamaged } from "../src/blocks/parseErrors.ts";
import { createEngine } from "../src/highlight/engine.ts";
import { testGrammarsDir } from "./helpers/grammarsDir.ts";

const engine = createEngine({ grammarsDir: testGrammarsDir() });

/** `kind start-close` per block, indented by depth; null when the file has no blocks to give. */
const outline = async (language: string, code: string): Promise<string | null> => {
  const blocks = await engine.extractBlocks(code, language);
  return blocks && outlineOf(blocks);
};

const outlineOf = (blocks: CodeBlock[]): string => {
  const depths: number[] = [];
  return blocks
    .map(({ kind, start, close, parent }) => {
      const depth = parent === null ? 0 : depths[parent]! + 1;
      depths.push(depth);
      return `${"  ".repeat(depth)}${kind} ${start.line}-${close}`;
    })
    .join("\n");
};

/** A `switch` with `line` between two of its cases. */
const inSwitch = (line: string): string => `function f(x) {
  switch (x) {
    case 1:
      allow();
    ${line}
      deny();
    case 3:
      other();
  }
}
function ok() {
  go();
}
`;

// The case after the error is a block of its own, clear of it.
const SWITCH_LOST = "case 7-8\nfunction 11-13";

void test("a misspelt case drops the switch and everything around it", async () => {
  assert.equal(await outline("typescript", inSwitch("cas 2:")), SWITCH_LOST);
});

void test("go: a misspelt case drops the switch and everything around it", async () => {
  const code = `package p
func f(x int) {
	switch x {
	case 1:
		allow()
	cas 2:
		deny()
	case 3:
		other()
	}
}
func ok() {
	run()
}
`;
  assert.equal(await outline("go", code), "case 8-9\nfunction 12-14");
});

void test("python: a misspelt else drops the if and everything around it", async () => {
  const code = (branch: string): string => `def f():
    if ok:
        allow()
        ${branch}
        deny()
        audit()
    done()
def g():
    go()
`;
  assert.equal(await outline("python", code("again()")), "function 1-7\n  if 2-6\nfunction 8-9");
  assert.equal(await outline("python", code("else")), "function 8-9");
  assert.equal(await outline("python", code("els x:")), "function 8-9");
});

void test("a missing bracket leaves the file without blocks", async () => {
  const code = "function ok() {\n  go();\n}\nfunction f() {\n  if (a) {\n    go();\n}\n";
  assert.equal(await outline("typescript", code), null);
  assert.equal(await outline("go", `package p\nfunc f() {\n\tif a {\n\t\trun()\n}\n`), null);
});

void test("an unbalanced bracket in an error leaves the file without blocks", async () => {
  const around = (line: string): string => `function ok() {\n  go();\n}\n${line}\n`;
  assert.equal(await outline("typescript", around("x = a ( ;")), null);
  assert.equal(await outline("typescript", around("x = a ) ;")), null);
});

void test("an error whose brackets balance costs only what it touches", async () => {
  const code = "function ok() {\n  go();\n}\nfunction f() {\n  let as = [1];\n  go();\n}\n";
  assert.equal(await outline("typescript", code), "function 1-3");
});

void test("an unbalanced bracket of two characters counts as one", async () => {
  const around = (line: string): string => `function ok() {\n  go();\n}\n${line}\n`;
  assert.equal(await outline("typescript", around("`${x}` y z # w")), "function 1-3");
  assert.equal(await outline("typescript", around("`${x}` y z # {|")), null);
});

void test("punctuation missing inside an error leaves the file without blocks", async () => {
  assert.equal(await outline("typescript", "function ok() {\n  go();\n}\n<a b/>\n"), null);
});

void test("python: a missing line break drops the blocks around it", async () => {
  const code = `def f():
    if a:
        raise A(b) c = 1
    if b:
        go()
def g():
    go()
`;
  assert.equal(await outline("python", code), "if 4-5\nfunction 6-7");
});

void test("python: a missing condition drops its branch", async () => {
  const code = "if a:\n    b()\nelif:\n    c()\nelse:\n    d()\n";
  assert.equal(await outline("python", code), "else 5-6");
});

void test("a file that is one error has no blocks", async () => {
  assert.equal(await outline("python", "def g():\n    go()\nelse:\na b\nelse:\n"), "");
  const unclosed = "?\n  # + 1\nswitch (x) {\n  case 2:\n  # + 1\n  x + 1\n  x + 1\n";
  assert.equal(await outline("typescript", unclosed), null);
});

void test("a block that only an error ends is dropped", async () => {
  const conflict = `def f():
    if a:
        one()
<<<<<<< HEAD
        two()
=======
        three()
>>>>>>> x
        five()
    done()
def g():
    go()
`;
  assert.equal(await outline("python", conflict), "function 11-12");
  // Comments between the two change nothing.
  const commented = conflict.replace("<<<<<<<", "        # why\n# not\n<<<<<<<");
  assert.equal(await outline("python", commented), "function 13-14");
  const inClass = `class A:
    def f(self):
        go()
<<<<<<< HEAD
    x = 1
=======
    x = 2
>>>>>>> x
    y = 3
class B:
    z = 1
`;
  assert.equal(await outline("python", inClass), "class 10-11");

  const goCase = (keyword: string, first: string, half: string): string =>
    `package p\nfunc f() {\n\t${keyword} {\n\tcase ${first}:\n\t\ta()\n\t\t${half}\n\tcase <-d:\n\t\te()\n\t}\n}\n`;
  assert.equal(await outline("go", goCase("switch x", "1", "if")), "case 7-8");
  assert.equal(await outline("go", goCase("select", "<-c", "var")), "case 7-8");

  const scriptCase = (body: string): string =>
    `switch (x) {\n  case 1:${body}\n    if\n  case 2:\n    b();\n}\n`;
  assert.equal(await outline("typescript", scriptCase("\n    a();")), "case 5-6");
  // The braces of a case can have more after them.
  assert.equal(await outline("typescript", scriptCase(" {\n    a();\n  }")), "case 6-7");
});

void test("a block with a closing token is kept when an error comes next", async () => {
  const code = "if (a) {\n  go();\n}\n@@\nif (b) {\n  go();\n}\n";
  assert.equal((await outline("typescript", code))?.split("\n")[0], "if 1-3");
});

void test("an if inside a function that lost its arrow is not a method", async () => {
  const code = `items.push((x) {
  if (x) {
    go();
  }
});
class A {
  while() {
    go();
  }
  then() {
    go();
  }
}
`;
  assert.equal(await outline("typescript", code), "class 6-13\n  method 7-9\n  method 10-12");
});

void test("an error in a decorator drops the class", async () => {
  const code = "@dec(a b)\nclass A {\n  m() {\n    go();\n  }\n}\n";
  assert.equal(await outline("typescript", code), "method 3-5");
});

void test("a tag without its pair leaves the file without blocks", async () => {
  const code = (inner: string): string =>
    `function ok() {\n  go();\n}\nconst v = (\n  <div>\n    ${inner}\n  </div>\n);\n`;
  assert.equal(await outline("tsx", code("<p>a</p>")), "function 1-3\nelement 5-7");
  assert.equal(await outline("tsx", code("<p>a")), null);
  assert.equal(await outline("jsx", code("<p>a")), null);
  for (const tag of ["= <p>", "= </p>", "<br/> #"]) {
    assert.equal(await outline("tsx", `function ok() {\n  go();\n}\n${tag}\n`), null, tag);
  }
});

void test("a block opening after an error on its line is dropped", async () => {
  const code = `if (a) {
  go();
} els if (b) {
  stop();
}
if (c) {
  go();
}
`;
  assert.equal(await outline("typescript", code), "if 1-3\nif 6-8");
});

void test("what is left keeps the nearest block that is left around it", async () => {
  const code = `function f() {
  g(() => {
    if (a) {
      let as = 1;
      items.forEach((x) => {
        while (x) {
          go();
        }
      });
    }
  });
}
class A {
  m() {
    go();
  }
}
`;
  assert.equal(
    await outline("typescript", code),
    "callback 5-9\n  loop 6-8\nclass 13-17\n  method 14-16",
  );
});

void test("an else does not name a branch that was dropped", async () => {
  const code = `if (a) {
  let as = 1;
} else if (b) {
  go();
} else {
  stop();
}
`;
  const blocks = await engine.extractBlocks(code, "typescript");
  assert.ok(blocks);
  assert.equal(outlineOf(blocks), "else 3-5\nelse 5-7");
  assert.deepEqual(
    blocks.map((block) => block.elseOf),
    [undefined, 0],
  );
});

void test("the conditions an else keeps stop at a branch that was dropped", async () => {
  const code = (one: string, two: string): string => `if a: go()
elif b: ${one}
elif c: go()
elif d:
    ${two}
elif e: go()
else:
    stop()
`;
  const followed = async (text: string): Promise<unknown> =>
    (await engine.extractBlocks(text, "python"))
      ?.filter((block) => block.kind === "else")
      .map((block) => [
        block.start.line,
        block.elseOf,
        block.elsePast?.map((past) => past.start.line),
      ]);
  assert.deepEqual(await followed(code("go()", "go()")), [
    [4, undefined, [1, 2, 3]],
    [7, 0, [6]],
  ]);
  // One line, then several.
  assert.deepEqual(await followed(code("go(x y)", "go()")), [
    [4, undefined, [3]],
    [7, 0, [6]],
  ]);
  assert.deepEqual(await followed(code("go()", "go(x y)")), [[7, undefined, [6]]]);

  // An error between two branches, clear of both.
  const between = `package p
func f() {
	if a { run() } else if b { stop() } # /*
	*/ else {
		wait()
	}
}
`;
  const [block] = (await engine.extractBlocks(between, "go"))!;
  assert.deepEqual(
    [block!.kind, block!.elseOf, block!.elsePast, block!.elseCut],
    ["else", undefined, undefined, true],
  );
});

void test("only the branch right after a doubtful one says that its conditions are cut", async () => {
  const followed = async (language: string, code: string): Promise<unknown> =>
    (await engine.extractBlocks(code, language))
      ?.filter((block) => block.kind === "else")
      .map((block) => [block.start.line, block.elseOf, block.elsePast?.length, block.elseCut]);
  const long = (body: string): string =>
    `if a:\n    go()\nelif b:\n    ${body}\nelif c:\n    go()\nelse:\n    stop()\n`;
  assert.deepEqual(await followed("python", long("go(x y)")), [
    [5, undefined, undefined, true],
    [7, 0, undefined, undefined],
  ]);
  assert.deepEqual(await followed("python", long("go()")), [
    [3, 0, undefined, undefined],
    [5, 1, undefined, undefined],
    [7, 2, undefined, undefined],
  ]);
  // The branches in between are listed, and the list is still cut.
  const short = (body: string): string =>
    `if a: go()\nelif b: ${body}\nelif c: go()\nelse:\n    stop()\n`;
  assert.deepEqual(await followed("python", short("go(x y)")), [[4, undefined, 1, true]]);
  assert.deepEqual(await followed("python", short("go()")), [[4, undefined, 3, undefined]]);

  const script = (body: string): string =>
    `if (a) {\n  go();\n} else if (b) {\n  ${body}\n} else if (c) {\n  go();\n} else {\n  stop();\n}\n`;
  assert.deepEqual(await followed("typescript", script("let as = 1;")), [
    [5, undefined, undefined, true],
    [7, 0, undefined, undefined],
  ]);
});

void test("an else does not follow a declaration without a body", async () => {
  const [block] = (await engine.extractBlocks("if (\n    ok\n):\nelse:\n    work()\n", "python"))!;
  assert.deepEqual(
    [block!.kind, block!.elseOf, block!.elsePast, block!.elseCut],
    ["else", undefined, undefined, true],
  );
});

void test("an else does not name the branch before an error", async () => {
  // A comment over two lines leaves both branches clear of the error between them.
  const code = `package p
func f() {
	if a {
		run()
	} else if b {
		stop()
	} # /*
	*/ else {
		wait()
	}
}
`;
  const elseOf = async (text: string): Promise<unknown> =>
    (await engine.extractBlocks(text, "go"))?.map((block) => [block.kind, block.elseOf]);
  assert.deepEqual(await elseOf(code), [
    ["else", undefined],
    ["else", undefined],
  ]);
  assert.deepEqual(await elseOf(code.replace("#", "")), [
    ["function", undefined],
    ["if", undefined],
    ["else", 1],
    ["else", 2],
  ]);
});

void test("exempt: the type import(…).Name before a bracket", async () => {
  const code = (body: string): string => `const count = (files: import("./files").File[]) => {
  ${body}
};
const pick = (file: import("./files").File["name"]) => {
  go();
};
`;
  for (const language of ["typescript", "tsx"]) {
    assert.equal(await outline(language, code("go();")), "function 1-3\nfunction 4-6");
    assert.equal(await outline(language, code("let as = 1;")), "function 4-6");
    for (const wrong of ['import("./files").File many[]', "import(files).File[]"]) {
      const beside = code("go();").replace('import("./files").File[]', wrong);
      assert.equal(await outline(language, beside), "function 4-6", wrong);
    }
  }
});

void test("exempt: typeof import(…) as a type argument", async () => {
  const code = (load: string): string => `mock("./a", async (original) => {
  const actual = await ${load};
  return {
    ...actual,
  };
});
mock("./b", async (original) => {
  return {
    ...(await original<typeof import("./b")>()),
  };
});
mock("./c", async (original) => {
  const actual = await original<typeof import("./c")>();
  change(() => {
    go();
  });
});
`;
  const rest = "callback 7-11\n  object 8-10\ncallback 12-17\n  callback 14-16";
  for (const language of ["typescript", "tsx"]) {
    assert.equal(
      await outline(language, code('original<typeof import("./a")>()')),
      `callback 1-6\n  object 3-5\n${rest}`,
    );
    for (const wrong of [
      'original<typeof import("./a")>() x',
      'original<typeof import("./a", x)>()',
      "original<typeof import(a)>()",
      'original<import("./a")>()',
      'original<typeof import("./a")>(,)',
    ]) {
      assert.equal(await outline(language, code(wrong)), `object 3-5\n${rest}`, wrong);
    }
  }
});

void test("exempt: a bare & in the text of an element", async () => {
  const code = (text: string): string => `function f() {
  return (
    <p>
      ${text}
    </p>
  );
}
function ok() {
  go();
}
`;
  const whole = "function 1-7\n  element 3-5\nfunction 8-10";
  for (const language of ["tsx", "jsx"]) {
    for (const text of ["Salt & pepper", "Salt & black pepper", "Salt & {pepper}"]) {
      assert.equal(await outline(language, code(text)), whole, text);
    }
    assert.equal(await outline(language, code("Salt & pepper {a b}")), "function 8-10");
    assert.equal(await outline(language, code("Salt & if")), "function 8-10");
    const operator = "function f() {\n  let x = a & & b;\n}\nfunction ok() {\n  go();\n}\n";
    assert.equal(await outline(language, operator), "function 4-6");
  }
});

void test("a real error beside an exempt shape is not exempt", async () => {
  for (const line of [
    'cas 2: load(); // import("x")',
    'cas 2: load(<typeof import("x")>y);',
    "cas 2: load(\"<typeof import('x')>()\");",
    'cas 2: load(await f<typeof import("x")>());',
  ]) {
    const expected = line.includes(">y") ? [SWITCH_LOST, null] : [SWITCH_LOST, SWITCH_LOST];
    assert.equal(await outline("typescript", inSwitch(line)), expected[0], line);
    assert.equal(await outline("tsx", inSwitch(line)), expected[1], line);
  }
});

void test("thousands of errors among thousands of blocks", async () => {
  const count = 5000;
  const cases: [language: string, code: string, kept: number][] = [
    ["typescript", "if (a) {\n  let as = 1;\n}\nif (a) {\n  go();\n}\n".repeat(count), count],
    ["tsx", `const v = (\n  <p>\n${"Salt & {pepper}\n".repeat(count)}  </p>\n);\n`, 1],
  ];
  for (const [language, code, kept] of cases) {
    assert.equal((await engine.extractBlocks(code, language))?.length, kept);
  }
});

void test("a block is compared with the errors near it, not with each one", () => {
  const count = 200_000;
  // Comparing every pair would take minutes.
  const ranges = Array.from({ length: count }, (_, i) => ({
    after: i * 10,
    start: i * 10,
    end: i * 10 + 2,
  }));
  let touched = 0;
  for (let i = 0; i < count; i++) {
    if (isDamaged({ rejected: false, ranges }, i * 10 + 3, i * 10 + 9, false)) touched++;
    if (isDamaged({ rejected: false, ranges }, i * 10 + 2, i * 10 + 9, false)) touched++;
  }
  assert.equal(touched, count);
});

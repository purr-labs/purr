import { test } from "node:test";
import assert from "node:assert/strict";

import { parsesAsOther, cut, testDamagedCode } from "../helpers/blockDamage.ts";
import { blocksOf, detailsOf, outline } from "../helpers/blocks.ts";

const details = async (code: string[]): Promise<string[]> =>
  detailsOf(await blocksOf("markdown", code), code);

void test("sections nest by their level", async () => {
  const code = `Before.

# One

Text.

### Three

Text.

## Two
text
#### Four ####
text
###### Six
text
##### Five
text

# Empty

#hash

# Last
text

`.split("\n");
  assert.deepEqual(await details(code), [
    'entry 3-18 "# One"',
    '  entry 7-9 "### Three"',
    '  entry 11-18 "## Two"',
    '    entry 13-18 "#### Four ####"',
    '      entry 15-16 "###### Six"',
    '      entry 17-18 "##### Five"',
    'entry 20-22 "# Empty"',
    'entry 24-25 "# Last"',
  ]);
});

void test("underlined headings", async () => {
  const code = `One
===
text

Two *and*
more
---
text

### Three
text

Two again
---------
text

# One again
text`.split("\n");
  assert.deepEqual(await details(code), [
    'entry 1-15 "One"',
    '  entry 5-11 "Two *and* / more"',
    '    entry 10-11 "### Three"',
    '  entry 13-15 "Two again"',
    'entry 17-18 "# One again"',
  ]);
});

void test("headings in fences and comments are none", async () => {
  const code = `# One

\`\`\`md
# not one
\`\`\`

~~~
open
~~~

    # code

<!--
# neither
-->
end

\`\`\`
~~~
# to the end`.split("\n");
  assert.deepEqual(await details(code), [
    'entry 1-20 "# One"',
    '  scope 3-5 "```" ```',
    '  scope 7-9 "~~~" ~~~',
  ]);
});

void test("headings in lists and quotes end none outside", async () => {
  const code = `## Two

- # In a list

  text

  ## Under it
  text
- next

> # In a quote
> text

after

# One
text`.split("\n");
  assert.deepEqual(await details(code), [
    'entry 1-14 "## Two"',
    '  entry 3-8 "# In a list"',
    '    entry 7-8 "## Under it"',
    '  entry 11-12 "# In a quote"',
    'entry 16-17 "# One"',
  ]);
});

void test("front matter", async () => {
  const code = `---
title: a
# not one
---

# One
text`.split("\n");
  assert.deepEqual(await details(code), ['entry 6-7 "# One"']);
});

void test("the sides of a conflict", async () => {
  // Its middle line would make a heading of the line above.
  const code = "# One\n\n<<<<<<< ours\ntext\n=======\nmore\n>>>>>>> theirs\n\n## Two\ntext\n";
  assert.equal(await outline("markdown", code), null);
  assert.equal(await outline("markdown", "Harbour\n=======\ntext\n"), "entry 1-3");
});

testDamagedCode([
  {
    file: "harbour.md",
    language: "markdown",
    damages: [
      ["word", /\b[a-z]{3,}\b/g, cut],
      ["list mark", /^ *- /gm, cut],
      ...parsesAsOther([
        ["heading mark", /^#+/gm, cut],
        ["one mark", /^#/gm, cut],
        ["fence", /^(```|~~~)/gm, cut],
        ["underline", /^[=-]+$/gm, cut],
      ]),
    ],
  },
]);

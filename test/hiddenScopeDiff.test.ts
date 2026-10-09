import { test } from "node:test";
import assert from "node:assert/strict";
import { scenario } from "./helpers/reviewScenario.ts";
import { sessionFor } from "./helpers/prServer.ts";
import { changedLinesOf, overlayHidden, scopeDiffLoad, scopeRevs } from "../src/marks.ts";
import { flakyGit } from "./helpers/flakyGit.ts";
import { diffFor } from "../src/review.ts";
import { resolvedScope } from "../src/scopeResolver.ts";

const empty = () => ({ collapsed: [], notes: [], marks: [], acks: [] });

const key = (f: { oldPath: string | null; path: string | null }) => `${f.oldPath}\0${f.path}`;

void test("the hidden scope diff keeps every real file, with hidden hunks", async (t) => {
  const s = await scenario(t, [
    {
      "ind.ts": "a\n  b\n",
      "eof.ts": "x",
      "real.ts": "one\n",
      "r.ts": "k1\nk2\nk3\nk4\nk5\nk6\nk7\nk8\n",
      "a.py": "if x:\n    y\n",
    },
    {
      "ind.ts": "a\n    b\n",
      "eof.ts": "x\n",
      "real.ts": "two\n",
      "r.ts": null,
      "s.ts": "k1\nk2  \nk3\nk4\nk5\nk6\nk7\nk8\n", // verified: R080, no -w hunks
      "a.py": "if x:\ny\n",
    },
  ]);
  const session = sessionFor(s.root, s.oids, empty());
  const revs = await scopeRevs(session, "head");
  const real = await scopeDiffLoad(session, revs, "shown");
  const hidden = await scopeDiffLoad(session, revs, "hidden");
  assert.equal(hidden.cached, true);
  const hidden2 = await scopeDiffLoad(session, revs, "hidden");
  assert.equal(hidden2.files, hidden.files);
  assert.deepEqual(hidden.files.map(key).toSorted(), real.files.map(key).toSorted());
  const by = (path: string) => hidden.files.find((f) => (f.path ?? f.oldPath) === path)!;
  assert.equal(by("ind.ts").hunks.length, 0); // indentation only
  assert.equal(by("eof.ts").hunks.length, 0); // EOF newline only
  assert.equal(by("s.ts").oldPath, "r.ts"); // the rename stays paired
  assert.equal(by("s.ts").hunks.length, 0);
  assert.deepEqual([...changedLinesOf(by("real.ts")).add], [1]);
  // indentation is syntax in .py: the dedent stays a change
  assert.deepEqual([...changedLinesOf(by("a.py")).add], [2]);
});

void test("a rename crossing whitespace-significance sides pairs without error", async (t) => {
  const baseLines = Array.from({ length: 8 }, (_, i) => `line${i + 1}\n`).join("");
  const headLines = Array.from({ length: 8 }, (_, i) =>
    i === 1 ? "line2  \n" : `line${i + 1}\n`,
  ).join("");
  const s = await scenario(t, [
    {
      "old.py": baseLines,
    },
    {
      "old.py": null,
      "new.ts": headLines,
    },
  ]);
  const session = sessionFor(s.root, s.oids, empty());
  const revs = await scopeRevs(session, "head");
  const real = await scopeDiffLoad(session, revs, "shown");
  const hidden = await scopeDiffLoad(session, revs, "hidden");
  const realRenamed = real.files.find((f) => f.path === "new.ts");
  const hiddenRenamed = hidden.files.find((f) => f.path === "new.ts");
  assert.equal(realRenamed?.oldPath, "old.py");
  assert.equal(hiddenRenamed?.oldPath, "old.py");
  assert.equal(hiddenRenamed?.hunks.length, 0); // trailing space only
});

void test("overlayHidden throws when a hidden file has no real counterpart", () => {
  assert.throws(
    () =>
      overlayHidden(
        [],
        [
          {
            path: "missing.ts",
            oldPath: null,
            displayPath: "missing.ts",
            status: "added",
            binary: false,
            oldBlob: null,
            newBlob: "1234567890123456789012345678901234567890",
            oldMode: null,
            newMode: "100644",
            hunks: [],
            additions: 0,
            deletions: 0,
          },
        ],
      ),
    /no whitespace-sensitive diff for missing\.ts/,
  );
});

void test("a failed hidden diff falls back to real files but does not cache, without breaking shown diffs", async (t) => {
  const s = await scenario(t, [{ "a.ts": "a\n" }, { "a.ts": "a \n" }]);
  const gits = flakyGit(t, "diff", undefined, { glob: `*"diff"*"-w"*` });
  gits.fail();

  const session = sessionFor(s.root, s.oids, empty());
  const revs = await scopeRevs(session, "head");
  const scope = await resolvedScope(session, "head");

  // Display diff with whitespace shown is unaffected.
  const display = await diffFor(session, { scope, ignoreWhitespace: false });
  assert.equal(display.files.length, 1);
  assert.equal(display.files[0]!.hunks.length, 1);

  // Hidden scope diff fails, falls back to real files, and does not cache.
  const real = await scopeDiffLoad(session, revs, "shown");
  const hidden = await scopeDiffLoad(session, revs, "hidden");
  assert.equal(hidden.cached, false);
  assert.deepEqual(hidden.files, real.files);
});

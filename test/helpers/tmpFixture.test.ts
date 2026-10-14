// Fixture for `../tmpCleanup.test.ts`, run as a CHILD `bun test` process.
// Lives under `test/helpers/`, not `test/`, so the top-level `test/*.test.ts`
// glob in `bun run test` never picks it up as a suite of its own — it only runs
// when the parent test spawns it explicitly.
//
// Creates exactly one `tmpDir(t, ...)` scratch directory and records its path
// to the file named by `PURR_TMP_FIXTURE_OUT`, so the parent test can check —
// from OUTSIDE this process, after it has exited and every `t.after` hook has
// therefore already run — whether the directory is still there.
import { test } from "node:test";
import { writeFileSync } from "node:fs";
import { tmpDir } from "./tmp.ts";

void test("creates a scratch dir via tmpDir", (t) => {
  const dir = tmpDir(t, "purr-tmp-fixture-");
  const outFile = process.env.PURR_TMP_FIXTURE_OUT;
  if (!outFile) throw new Error("PURR_TMP_FIXTURE_OUT not set");
  writeFileSync(outFile, dir);
});

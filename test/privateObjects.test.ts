// The store of the objects purr adds to a clone that is not its own.

import { readdirSync } from "node:fs";
import { test } from "node:test";
import type { TestContext } from "node:test";
import assert from "node:assert/strict";

import { createDisposerScope } from "../src/cache.ts";
import { blobContentOrNull, givePrivateObjects, writeBlob } from "../src/git.ts";
import { initRepo } from "./helpers/prServer.ts";
import { tmpDir } from "./helpers/tmp.ts";

/** A clone, the number of files among its own objects, and the private stores there are. */
const setup = (t: TestContext): { dir: string; own: () => number; stores: () => string[] } => {
  const dir = initRepo(t, "purr-private-");
  const tmp = process.env.TMPDIR;
  const temporary = (process.env.TMPDIR = tmpDir(t, "purr-private-tmp-"));
  t.after(() => {
    if (tmp === undefined) delete process.env.TMPDIR;
    else process.env.TMPDIR = tmp;
  });
  return {
    dir,
    own: () => readdirSync(`${dir}/.git/objects`, { recursive: true }).length,
    stores: () => readdirSync(temporary),
  };
};

const code = Buffer.from("reviewed();\n");

void test("once the store of a clone is gone nothing is written, least of all to the clone", async (t) => {
  const { dir, own, stores } = setup(t);
  const before = own();
  const scope = createDisposerScope();
  await givePrivateObjects(dir, scope);
  scope.dispose();
  assert.equal(await writeBlob(code, dir), null);
  // Nor when the session that asks has ended by the time it is given one.
  await givePrivateObjects(dir, scope);
  assert.equal(await writeBlob(code, dir), null);
  assert.deepEqual([own(), stores()], [before, []]);
  const next = createDisposerScope();
  await givePrivateObjects(dir, next);
  const oid = await writeBlob(code, dir);
  assert.equal(await blobContentOrNull(oid!, dir), "reviewed();\n");
  assert.equal(own(), before);
  next.dispose();
  assert.deepEqual(stores(), []);
});

void test("a session that ends while the store is made takes none from another that waits for it", async (t) => {
  const { dir, own, stores } = setup(t);
  const before = own();
  const [ended, live] = [createDisposerScope(), createDisposerScope()];
  ended.dispose();
  await Promise.all([givePrivateObjects(dir, ended), givePrivateObjects(dir, live)]);
  assert.equal(stores().length, 1);
  const oid = await writeBlob(code, dir);
  assert.equal(await blobContentOrNull(oid!, dir), "reviewed();\n");
  assert.equal(own(), before);
  live.dispose();
  assert.deepEqual(stores(), []);
});

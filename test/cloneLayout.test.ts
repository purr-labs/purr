// Where clones live, and that no clone is ever made in, or removed around, another.
import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { join, relative } from "node:path";
import { createInterface } from "node:readline";

import { createDisposerScope } from "../src/cache.ts";
import {
  cloneDirFor,
  cloneIdAt,
  clonePlaces,
  containsOtherClone,
  isCloneSlot,
  isManagedCloneDir,
  isWhereItsPathSays,
  placesOnDisk,
  type CloneId,
} from "../src/cloneLayout.ts";
import {
  cacheCloneAt,
  resolveRepoDir,
  UnmanagedCloneError,
  type ResolveDeps,
} from "../src/sessions.ts";
import { makeBareSlot } from "./helpers/bareSlot.ts";
import { withEnv } from "./helpers/env.ts";
import { fakeAccount } from "./helpers/fakeGitHubEngine.ts";
import { builderGit } from "./helpers/fixtureGit.ts";
import { tmpDir } from "./helpers/tmp.ts";

const useCache = (t: TestContext): string => {
  const base = realpathSync(tmpDir(t, "purr-clone-layout-"));
  const cache = join(base, "cache");
  mkdirSync(cache);
  withEnv(t, { PURR_CACHE_DIR: cache, PURR_STATE_DIR: join(base, "state") });
  return cache;
};

const github = (owner: string, repo: string): CloneId => ({ host: "github.com", owner, repo });
/** The pair whose usual places nest: `repos/corp/tools` and `repos/corp/tools/cli`. */
const OUTER = github("corp", "tools");
const INNER: CloneId = { host: "corp", owner: "tools", repo: "cli" };

const nested = (a: string, b: string): boolean =>
  !relative(a, b).startsWith("..") || !relative(b, a).startsWith("..");

/** `resolveRepoDir` for `id` on the real disk; `remotes` answers a clone's origin by directory. */
const openClone = async (
  id: CloneId,
  remotes: Record<string, string> = {},
  /** Runs when a clone has been asked for and nothing of it is there yet. */
  beforeClone: () => void = () => {},
): Promise<{ dir: string; cloned: string[]; removed: string[] }> => {
  const cloned: string[] = [];
  const removed: string[] = [];
  const deps: ResolveDeps = {
    host: id.host,
    account: fakeAccount(),
    scope: createDisposerScope(),
    cwd: () => "/work/elsewhere",
    remoteRepoOf: (dir) => remotes[dir] ?? null,
    savedSessions: () => [],
    exists: existsSync,
    clone: (_repo, dir) => {
      beforeClone();
      cloned.push(dir);
      makeBareSlot(dir);
    },
    remove: (dir) => {
      removed.push(dir);
      rmSync(dir, { recursive: true });
    },
  };
  const dir = await resolveRepoDir({ owner: id.owner, repo: id.repo, number: 1 }, deps);
  return { dir, cloned, removed };
};

void test("cloneIdAt is the inverse of clonePlaces", (t) => {
  const cache = useCache(t);
  const hosts = ["github.com", "corp", "ghe.example", "corp:8443", "a.b.ghe.com"];
  const names = ["octo", "tools", "a.b", "corp", "refs", "x_y", "github.com", "repos"];
  const ids = Array.from({ length: 200 }, (_, i): CloneId => ({
    host: hosts[i % hosts.length]!,
    owner: names[Math.floor(i / hosts.length) % names.length]!,
    repo: `${names[(i * 3) % names.length]!}${i % 7 === 0 ? "" : String(i)}`,
  }));
  for (const id of ids) {
    const { usual, separate } = clonePlaces(id);
    assert.notEqual(usual, separate);
    assert.deepEqual(cloneIdAt(usual), id, usual);
    assert.deepEqual(cloneIdAt(separate), id, separate);
  }

  for (const place of [
    "repos",
    "repos/octo",
    "repos/github.com/o/r",
    "repos/api.github.com/o/r",
    "repos/GHE.example/o/r",
    "repos/a_b/o/r",
    "repos/corp/o/r/refs",
    "repos/octo/-r",
    "_clones/octo/smoke",
    "_clones/a_b/o/r",
    "_clones/corp/o/r/x",
    "moves/octo/smoke",
    "../repos/octo/smoke",
  ]) {
    assert.equal(cloneIdAt(join(cache, place)), null, place);
  }
});

void test("names that cannot overlap keep today's paths", async (t) => {
  const cache = useCache(t);
  const smoke = github("octo", "smoke");
  const enterprise: CloneId = { host: "ghe.example", owner: "octo", repo: "smoke" };
  const slot = join(cache, "repos", "octo", "smoke");
  const enterpriseSlot = join(cache, "repos", "ghe.example", "octo", "smoke");

  assert.equal(cloneDirFor(smoke), slot, "a new clone");
  assert.equal(cloneDirFor(enterprise), enterpriseSlot, "a new clone");
  mkdirSync(slot, { recursive: true });
  assert.equal(cloneDirFor(smoke), slot, "an empty slot");
  makeBareSlot(slot);
  makeBareSlot(enterpriseSlot);
  assert.equal(cloneDirFor(smoke), slot, "purr's clone");
  assert.equal(cloneDirFor(enterprise), enterpriseSlot, "purr's clone");

  // The reader's own clone, holding a bare repository of its own: linked into the slot, or there.
  const own = join(cache, "..", "own");
  mkdirSync(join(own, ".git"), { recursive: true });
  makeBareSlot(join(own, "fixture"));
  rmSync(slot, { recursive: true });
  symlinkSync(own, slot);
  assert.equal(cloneDirFor(smoke), slot, "a link to the reader's clone");
  rmSync(slot);
  mkdirSync(join(slot, ".git"), { recursive: true });
  makeBareSlot(join(slot, "fixture"));
  assert.equal(cloneDirFor(smoke), slot, "the reader's clone in the slot");
  await assert.rejects(() => openClone(smoke), UnmanagedCloneError);
  assert.ok(existsSync(join(slot, "fixture", "HEAD")));
});

void test("a bare repository inside the reader's clone is none of purr's", (t) => {
  const cache = useCache(t);
  const alias = join(cache, "..", "alias");
  symlinkSync(cache, alias);
  const inReaders = (reader: string, bare: string): boolean[] => {
    mkdirSync(join(cache, reader, ".git"), { recursive: true });
    makeBareSlot(join(cache, bare));
    return [cache, alias].map((root) => isManagedCloneDir(join(root, bare)));
  };
  for (const [reader, bare] of [
    ["repos/ghe.example", "repos/ghe.example/octo/smoke"],
    ["repos/ghe.example/octo", "repos/ghe.example/octo/tools"],
    ["repos/octo/own", "repos/octo/own/fixture"],
    ["repos/octo/own", "repos/octo/own/test/fixture"],
    ["_clones/corp/octo/own", "_clones/corp/octo/own/fixture"],
  ] as const) {
    assert.deepEqual(inReaders(reader, bare), [false, false], bare);
  }
  // Only an owner's directory is above a clone of github.com.
  assert.deepEqual(inReaders("repos/octo", "repos/octo/smoke"), [true, true]);
});

void test("the .git of a repository the reader made in the cache is not purr's, nor replaced", async (t) => {
  const cache = useCache(t);
  for (const reader of ["repos/octo", "_clones/github.com/octo"]) {
    const dir = makeBareSlot(join(cache, reader, ".git"));
    writeFileSync(join(dir, "mine"), "");
    assert.equal(cloneIdAt(dir), null, reader);
    assert.equal(isManagedCloneDir(dir), false, reader);
    await openClone(github("octo", ".git"), { [dir]: "me/mine" }).catch(() => {});
    assert.ok(existsSync(join(dir, "mine")), reader);
  }
});

void test("corp/tools on github.com and tools/cli on corp never nest, in either order", async (t) => {
  for (const order of [
    [OUTER, INNER],
    [INNER, OUTER],
  ]) {
    useCache(t);
    const dirs: string[] = [];
    for (const id of order) dirs.push((await openClone(id)).dir);
    assert.ok(!nested(dirs[0]!, dirs[1]!), dirs.join(" and "));
    assert.deepEqual(order.map(cloneDirFor), dirs, "each is found again where it was made");
    assert.ok(dirs.every(isManagedCloneDir), "both are purr's own");
  }
});

void test("a server's clone is made apart when its usual place is in or around another clone", (t) => {
  useCache(t);
  // An older purr made the inner clone, so the outer one's usual place is taken up.
  makeBareSlot(clonePlaces(INNER).usual);
  assert.equal(cloneDirFor(OUTER), clonePlaces(OUTER).separate);
  // The rule goes by the name: a server without a dot, before anything is on disk.
  const lone: CloneId = { host: "intranet", owner: "o", repo: "r" };
  assert.equal(cloneDirFor(lone), clonePlaces(lone).separate);
  const dotted = github("ghe.example", "octo");
  assert.equal(cloneDirFor(dotted), clonePlaces(dotted).separate);
  makeBareSlot(clonePlaces(dotted).usual);
  const within: CloneId = { host: "ghe.example", owner: "octo", repo: "smoke" };
  assert.equal(cloneDirFor(within), clonePlaces(within).separate);
});

void test("an existing nested pair stays where it is and both still resolve", async (t) => {
  useCache(t);
  const outer = makeBareSlot(clonePlaces(OUTER).usual);
  const inner = makeBareSlot(clonePlaces(INNER).usual);
  const remotes = { [outer]: "corp/tools", [inner]: "tools/cli" };
  assert.deepEqual(await openClone(OUTER, remotes), { dir: outer, cloned: [], removed: [] });
  assert.deepEqual(await openClone(INNER, remotes), { dir: inner, cloned: [], removed: [] });
  assert.equal(containsOtherClone(outer), true);
  assert.equal(containsOtherClone(inner), false);
});

void test("the outer clone is not replaced when its remote is wrong but another clone is inside", async (t) => {
  for (const kind of ["purr's", "the reader's"]) {
    useCache(t);
    const { usual, separate } = clonePlaces(OUTER);
    makeBareSlot(usual);
    const inner = clonePlaces(INNER).usual;
    if (kind === "purr's") makeBareSlot(inner);
    else mkdirSync(join(inner, ".git"), { recursive: true });

    const remotes = { [usual]: "corp/renamed", [separate]: "corp/tools" };
    const first = await openClone(OUTER, remotes);
    assert.deepEqual(first, { dir: separate, cloned: [separate], removed: [] }, kind);
    assert.ok(existsSync(join(usual, "HEAD")) && existsSync(inner), kind);
    // From then on everything that asks names the clone that was made.
    assert.equal(cloneDirFor(OUTER), separate, kind);
    assert.deepEqual(await openClone(OUTER, remotes), { dir: separate, cloned: [], removed: [] });
  }
});

void test("a clone that appears inside while the remote is read stops the replacement", async (t) => {
  useCache(t);
  const { usual, separate } = clonePlaces(OUTER);
  makeBareSlot(usual);
  const inner = clonePlaces(INNER).usual;
  const removed: string[] = [];
  const dir = await resolveRepoDir(
    { owner: OUTER.owner, repo: OUTER.repo, number: 1 },
    {
      host: OUTER.host,
      account: fakeAccount(),
      scope: createDisposerScope(),
      cwd: () => "/work/elsewhere",
      remoteRepoOf: (at) => {
        if (at !== usual) return null;
        makeBareSlot(inner);
        return "corp/renamed";
      },
      savedSessions: () => [],
      exists: existsSync,
      clone: (_repo, at) => void makeBareSlot(at),
      remove: (at) => void removed.push(at),
    },
  );
  assert.deepEqual([dir, removed], [separate, []]);
});

void test("a clone in a place that can nest is replaced by one in the separate place", async (t) => {
  for (const withOuter of [true, false]) {
    useCache(t);
    const outer = clonePlaces(OUTER).usual;
    if (withOuter) makeBareSlot(outer);
    const { usual, separate } = clonePlaces(INNER);
    makeBareSlot(usual);
    // Another process may choose the outer clone's place at the worst moment, the old inner one
    // gone and the new one not made.
    let chosen = "";
    const opened = await openClone(INNER, { [usual]: "tools/renamed" }, () => {
      chosen = cloneDirFor(OUTER);
    });
    assert.deepEqual(opened, { dir: separate, cloned: [separate], removed: [usual] });
    assert.ok(!nested(chosen, separate), `${chosen} and ${separate}`);
    assert.equal(existsSync(join(outer, "HEAD")), withOuter);
    assert.equal(cloneDirFor(INNER), separate);
  }
});

void test("a clone that can nest and vanished after it was chosen is made in the separate place", async (t) => {
  useCache(t);
  const { usual, separate } = clonePlaces(INNER);
  makeBareSlot(usual);
  const account = fakeAccount();
  const cloned: string[] = [];
  const dir = await cacheCloneAt(cloneDirFor(INNER), INNER, {
    host: INNER.host,
    account,
    scope: createDisposerScope(),
    cwd: () => "/work/elsewhere",
    remoteRepoOf: () => null,
    savedSessions: () => [],
    exists: (at) => {
      // Another process's cleanup, right before the slot is looked at.
      rmSync(usual, { recursive: true, force: true });
      return existsSync(at);
    },
    clone: (_repo, at) => void cloned.push(at),
    remove: () => assert.fail("nothing is left to remove"),
  });
  assert.deepEqual([dir, cloned], [separate, [separate]]);
});

void test("containsOtherClone counts every clone inside, whatever the spelling of its place", (t) => {
  const cache = useCache(t);
  // Neither is a place `clonePlaces` gives, so `cloneIdAt` knows neither.
  for (const inner of ["repos/Corp/tools/cli", "repos/a_b/tools/cli", "repos/corp/tools/-cli"]) {
    const dir = makeBareSlot(join(cache, inner));
    assert.equal(cloneIdAt(dir), null, inner);
    assert.equal(containsOtherClone(join(dir, "..")), true, inner);
  }
  assert.equal(containsOtherClone(makeBareSlot(join(cache, "repos/Octo/smoke"))), false);
});

void test("containsOtherClone takes a directory by any path to it, and refuses one it cannot place", (t) => {
  const cache = useCache(t);
  const link = join(cache, "..", "linked-cache");
  symlinkSync(cache, link);
  const outer = makeBareSlot(clonePlaces(OUTER).usual);
  makeBareSlot(clonePlaces(INNER).usual);
  const single = makeBareSlot(clonePlaces(github("octo", "smoke")).usual);
  const through = (dir: string): string => join(link, relative(cache, dir));

  for (const [configured, spell] of [
    [link, (dir: string) => dir],
    [cache, through],
    [link, through],
  ] as const) {
    withEnv(t, { PURR_CACHE_DIR: configured });
    assert.equal(containsOtherClone(spell(outer)), true, spell(outer));
    assert.equal(containsOtherClone(spell(single)), false, spell(single));
  }
  for (const dir of [cache, join(cache, ".."), join(cache, "moves"), tmpDir(t, "purr-away-")]) {
    assert.equal(containsOtherClone(dir), true, dir);
  }
});

void test("a separate place linked back to where clones nest is refused, not replaced", async (t) => {
  const cache = useCache(t);
  const { usual, separate } = clonePlaces(OUTER);
  makeBareSlot(usual);
  makeBareSlot(clonePlaces(INNER).usual);
  mkdirSync(join(cache, "_clones"));
  symlinkSync(join(cache, "repos"), join(cache, "_clones", "github.com"));
  await assert.rejects(
    () => openClone(OUTER, { [separate]: "corp/renamed", [usual]: "corp/renamed" }),
    /may contain another clone — refusing to overwrite/,
  );
  assert.ok(existsSync(join(clonePlaces(INNER).usual, "HEAD")));
});

void test("a clone whose contents cannot be listed is never replaced", async (t) => {
  if (process.platform === "win32" || process.getuid?.() === 0) return t.skip("needs permissions");
  useCache(t);
  const { usual, separate } = clonePlaces(OUTER);
  makeBareSlot(usual);
  chmodSync(usual, 0o311);
  assert.equal(containsOtherClone(usual), true);
  assert.deepEqual(await openClone(OUTER, { [usual]: "corp/renamed" }), {
    dir: separate,
    cloned: [separate],
    removed: [],
  });
});

void test("every slot is found under both roots, and nothing inside a clone or beyond a link", (t) => {
  const cache = useCache(t);
  const slotsOnDisk = () =>
    placesOnDisk()
      .filter(isCloneSlot)
      .map(({ dir, id }) => ({ dir, id }));
  assert.deepEqual(slotsOnDisk(), [], "no cache yet");
  const slot = (id: CloneId, place: "usual" | "separate" = "usual") => ({
    dir: clonePlaces(id)[place],
    id,
  });
  const smoke = slot(github("octo", "smoke"));
  const apart = slot({ host: "corp", owner: "o", repo: "r" }, "separate");
  for (const { dir } of [slot(OUTER), slot(INNER), apart]) makeBareSlot(dir);
  mkdirSync(join(smoke.dir, ".."), { recursive: true });
  execFileSync("git", ["init", "-q", "--bare", smoke.dir]);
  // On github.com an empty slot is one too, and so is the reader's own clone.
  const empty = slot(github("octo", "empty"));
  mkdirSync(empty.dir);
  const own = slot(github("octo", "own"));
  mkdirSync(join(own.dir, ".git"), { recursive: true });

  // None of these is a slot: a place inside a clone, a bare repository among the reader's files, a
  // link to a clone or to an owner's directory, a clone where no name leads.
  mkdirSync(join(smoke.dir, "refs", "heads"), { recursive: true });
  makeBareSlot(join(own.dir, "fixture"));
  symlinkSync(smoke.dir, join(cache, "repos", "octo", "linked"));
  symlinkSync(join(cache, "repos", "octo"), join(cache, "repos", "alias"));
  makeBareSlot(join(cache, "repos", "github.com", "o", "r"));

  const byDir = (a: { dir: string }, b: { dir: string }): number => (a.dir < b.dir ? -1 : 1);
  assert.deepEqual(
    slotsOnDisk().toSorted(byDir),
    [slot(OUTER), slot(INNER), smoke, empty, own, apart].toSorted(byDir),
  );
  assert.equal(containsOtherClone(smoke.dir), false, "a clone's own directories are not clones");
  assert.equal(containsOtherClone(join(cache, "repos", "octo", "linked")), false);
});

void test("a clone with a repository right inside it is not replaced, wherever it is", async (t) => {
  const smoke = github("octo", "smoke");
  const enterprise: CloneId = { host: "ghe.example", owner: "octo", repo: "smoke" };
  const intranet: CloneId = { host: "corp", owner: "octo", repo: "smoke" };
  for (const [id, place] of [
    [smoke, "usual"],
    [smoke, "separate"],
    [enterprise, "usual"],
    [intranet, "separate"],
  ] as const) {
    for (const inside of ["work/.git", "fixture/objects", "hooks/.git"]) {
      useCache(t);
      const { [place]: dir, separate } = clonePlaces(id);
      makeBareSlot(dir);
      assert.equal(containsOtherClone(dir), false);
      mkdirSync(join(dir, inside), { recursive: true });
      if (inside === "fixture/objects") makeBareSlot(join(dir, "fixture"));
      const label = `${dir} ${inside}`;
      assert.equal(containsOtherClone(dir), true, label);
      const opened = openClone(id, { [dir]: "octo/renamed" });
      if (dir === separate) await assert.rejects(opened, UnmanagedCloneError, label);
      else assert.deepEqual(await opened, { dir: separate, cloned: [separate], removed: [] });
      assert.ok(existsSync(join(dir, inside)), label);
      // Removing a link leaves what it leads to.
      rmSync(join(dir, inside.split("/")[0]!), { recursive: true });
      const own = join(dir, "..", "..", "own");
      mkdirSync(join(own, ".git"), { recursive: true });
      symlinkSync(own, join(dir, "work"));
      assert.equal(containsOtherClone(dir), false, label);
    }
  }
});

void test("a clone root may itself be a link: its clones are found, and nested ones still seen", (t) => {
  const cache = useCache(t);
  for (const root of ["repos", "_clones"]) {
    const elsewhere = join(cache, "..", `disk-${root}`);
    mkdirSync(elsewhere);
    symlinkSync(elsewhere, join(cache, root));
  }
  const outer = makeBareSlot(clonePlaces(OUTER).usual);
  const inner = makeBareSlot(clonePlaces(INNER).usual);
  const apart = makeBareSlot(clonePlaces(INNER).separate);
  assert.deepEqual(
    placesOnDisk()
      .filter(isCloneSlot)
      .map(({ dir }) => dir),
    [outer, inner, apart],
  );
  assert.deepEqual([outer, inner, apart].map(containsOtherClone), [true, false, false]);
  assert.ok([outer, inner, apart].every(isWhereItsPathSays));
  assert.equal(cloneDirFor(OUTER), outer);
});

void test("a bare repository among the files of the reader's own clone is never used or replaced", async (t) => {
  for (const host of ["corp", "ghe.example", "corp:8443"]) {
    for (const readers of ["own", "."]) {
      for (const remote of ["own/fixture", "own/renamed"]) {
        const cache = useCache(t);
        const id: CloneId = { host, owner: "own", repo: "fixture" };
        const { usual, separate } = clonePlaces(id);
        mkdirSync(join(cache, "repos", host, readers, ".git"), { recursive: true });
        makeBareSlot(usual);
        const remotes = { [usual]: remote, [separate]: "own/fixture" };
        const label = `${host} ${readers} ${remote}`;
        assert.deepEqual(
          await openClone(id, remotes),
          { dir: separate, cloned: [separate], removed: [] },
          label,
        );
        assert.ok(existsSync(join(usual, "HEAD")), label);
        assert.deepEqual(await openClone(id, remotes), { dir: separate, cloned: [], removed: [] });
      }
    }
  }
});

void test("a clone that turns out to be among the reader's files is not removed", async (t) => {
  const cache = useCache(t);
  const id: CloneId = { host: "ghe.example", owner: "own", repo: "fixture" };
  const { usual, separate } = clonePlaces(id);
  makeBareSlot(usual);
  const removed: string[] = [];
  const dir = await cacheCloneAt(cloneDirFor(id), id, {
    host: id.host,
    account: fakeAccount(),
    scope: createDisposerScope(),
    cwd: () => "/work/elsewhere",
    remoteRepoOf: (at) => {
      if (at !== usual) return null;
      mkdirSync(join(cache, "repos", "ghe.example", "own", ".git"));
      return "own/renamed";
    },
    savedSessions: () => [],
    exists: existsSync,
    clone: (_repo, at) => void makeBareSlot(at),
    remove: (at) => void removed.push(at),
  });
  assert.deepEqual([dir, removed], [separate, []]);
});

void test("on github.com a repository in an owner's directory changes nothing", async (t) => {
  const cache = useCache(t);
  const smoke = github("octo", "smoke");
  const { usual } = clonePlaces(smoke);
  makeBareSlot(usual);
  mkdirSync(join(cache, "repos", "octo", ".git"));
  assert.ok(isCloneSlot({ dir: usual, id: smoke }));
  assert.deepEqual(await openClone(smoke, { [usual]: "octo/smoke" }), {
    dir: usual,
    cloned: [],
    removed: [],
  });
  assert.deepEqual(await openClone(smoke, { [usual]: "octo/renamed" }), {
    dir: usual,
    cloned: [usual],
    removed: [usual],
  });
});

void test("two processes creating the pair at once end with two whole clones", async (t) => {
  const base = realpathSync(tmpDir(t, "purr-clone-race-"));
  const source = join(base, "source");
  builderGit("init", "-q", "-b", "main", source);
  writeFileSync(join(source, "a.txt"), "a\n");
  builderGit("-C", source, "add", "-A");
  builderGit("-C", source, "commit", "-q", "-m", "one");
  const head = builderGit("-C", source, "rev-parse", "HEAD");

  const caches = Array.from({ length: 20 }, (_, round) => join(base, `cache-${String(round)}`));
  for (const cache of caches) mkdirSync(cache);
  const worker = new URL("./helpers/cloneWorker.ts", import.meta.url).pathname;
  const start = ({ host, owner, repo }: CloneId) => {
    const child = spawn(process.execPath, [worker, host, owner, repo, source, ...caches], {
      stdio: ["pipe", "pipe", "inherit"],
    });
    t.after(() => child.kill("SIGKILL"));
    const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
    return {
      release: () => child.stdin.write("go\n"),
      next: async (): Promise<{ at?: string; dir?: string; error?: string }> =>
        JSON.parse(String((await lines.next()).value)),
    };
  };
  const processes = [start(OUTER), start(INNER)];

  for (const cache of caches) {
    // Both have chosen their directory and looked at it; neither has made anything.
    for (const at of await Promise.all(processes.map((p) => p.next()))) {
      assert.deepEqual(at, { at: "clone" });
    }
    assert.ok(!existsSync(join(cache, "repos")) && !existsSync(join(cache, "_clones")));
    for (const each of processes) each.release();
    const made = await Promise.all(processes.map((p) => p.next()));
    const [outer, inner] = made.map(({ dir, error }) => {
      assert.equal(error, undefined);
      return dir!;
    });
    assert.ok(!nested(outer!, inner!), `${outer} and ${inner}`);
    for (const dir of [outer!, inner!]) {
      assert.equal(builderGit("-C", dir, "rev-parse", "refs/heads/main"), head);
      builderGit("-C", dir, "fsck", "--connectivity-only");
    }
  }
});

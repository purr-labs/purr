// Bounded blob reads: `blobLinesInRange` streams `git cat-file blob` and stops
// after the last line asked for, keeping no text before the first;
// `blobContentWithin` stops once the content passes a byte cap. Neither ever
// holds a huge blob whole.
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";

import { tmpDir } from "./helpers/tmp.ts";
import {
  BlobRangeTooLargeError,
  blobContentWithin,
  blobLineArray,
  blobLinesInRange,
  GitError,
  MAX_BLOB_VIEW_BYTES,
  readBlobRange,
  RepoMissingError,
  setGitLauncherForTests,
} from "../src/git.ts";

/** A scratch repository and a way to write blobs into it. */
const repoWith = (
  t: Parameters<typeof tmpDir>[0],
): { dir: string; write: (content: string) => string } => {
  const dir = tmpDir(t, "purr-blob-bounded-");
  execFileSync("git", ["init", "-q", dir]);
  const write = (content: string): string =>
    execFileSync("git", ["-C", dir, "hash-object", "-w", "--stdin"], {
      input: content,
      encoding: "utf8",
    }).trim();
  return { dir, write };
};

/** Counts `cat-file blob` launches and records whether each child was killed. */
const watchLaunches = (): { blobReads: { killed: () => boolean }[]; restore: () => void } => {
  const blobReads: { killed: () => boolean }[] = [];
  const restore = setGitLauncherForTests((base) => ({
    ...base,
    spawn: (args, options) => {
      const child = base.spawn(args, options);
      if (args.includes("cat-file") && args.includes("blob")) {
        let killed = false;
        const kill = child.kill.bind(child);
        child.kill = (signal?: NodeJS.Signals | number) => {
          killed = true;
          return kill(signal);
        };
        blobReads.push({ killed: () => killed });
      }
      return child;
    },
  }));
  return { blobReads, restore };
};

void test("blobLinesInRange answers exactly blobLineArray's lines for any range", async (t) => {
  const { dir, write } = repoWith(t);
  const contents = [
    "a\nb\nc\n",
    "a\nb\nc",
    "a\r\nb\r\n",
    "\n\nx\n\n",
    "\n",
    "",
    "solo",
    "é😀\nñ\n",
  ];
  for (const content of contents) {
    const oid = write(content);
    const all = blobLineArray(content);
    for (const [from, to] of [
      [1, 1],
      [1, 3],
      [2, 2],
      [2, 9],
      [3, 3],
      [4, 9],
      [9, 12],
    ] as const) {
      assert.deepEqual(
        await blobLinesInRange(oid, from, to, dir),
        all.slice(from - 1, to),
        `${JSON.stringify(content)} ${from}..${to}`,
      );
    }
  }
});

void test("blobLinesInRange keeps a character split across stdout chunks whole", async (t) => {
  // "é" is two bytes; a fake git sends them in separate chunks.
  const bytes = Buffer.from("ab\ncé\nd\n", "utf8");
  const split = bytes.indexOf(0xc3) + 1;
  const restore = setGitLauncherForTests((base) => ({
    ...base,
    spawn: () => {
      const stdout = new PassThrough();
      const stderr = new PassThrough();
      const child = Object.assign(new EventEmitter(), {
        stdout,
        stderr,
        kill: () => true,
      });
      setImmediate(() => {
        stdout.write(bytes.subarray(0, split));
        setImmediate(() => {
          stdout.end(bytes.subarray(split));
          stdout.on("end", () => child.emit("close", 0, null));
        });
      });
      // oxlint-disable-next-line no-unsafe-type-assertion -- a minimal stand-in for git's child process
      return child as unknown as ChildProcess;
    },
  }));
  t.after(restore);
  assert.deepEqual(await blobLinesInRange("0".repeat(40), 1, 3), ["ab", "cé", "d"]);
});

void test("blobLinesInRange stops reading after the last line asked for", async (t) => {
  const { dir, write } = repoWith(t);
  const oid = write("0123456789\n".repeat(800_000)); // 8.8 MB
  const watch = watchLaunches();
  t.after(watch.restore);
  assert.deepEqual(await blobLinesInRange(oid, 2, 3, dir), ["0123456789", "0123456789"]);
  assert.equal(watch.blobReads.length, 1);
  assert.ok(watch.blobReads[0]!.killed(), "git was stopped before the end of the blob");
});

void test("readBlobRange stops git when its signal aborts", async (t) => {
  // A git that prints one line and then works on: only a kill ends it.
  const children: ChildProcess[] = [];
  const restore = setGitLauncherForTests((base) => ({
    ...base,
    spawn: (_args, options) => {
      const child = spawn("/bin/sh", ["-c", "echo first; exec sleep 5"], options);
      children.push(child);
      return child;
    },
  }));
  t.after(restore);
  const controller = new AbortController();
  const reason = new Error("abandoned");
  const reading = readBlobRange("0".repeat(40), 1, 9, { signal: controller.signal });
  children[0]!.stdout!.once("data", () => controller.abort(reason));
  await assert.rejects(reading, (error) => error === reason);
  assert.equal(children[0]!.signalCode, "SIGTERM", "git is gone once the read has ended");

  await assert.rejects(
    readBlobRange("0".repeat(40), 1, 9, { signal: controller.signal }),
    (error) => error === reason,
  );
  assert.equal(children.length, 1, "an aborted read starts no git");
});

void test("blobLinesInRange rejects when git can't read the blob", async (t) => {
  const { dir } = repoWith(t);
  await assert.rejects(blobLinesInRange("1".repeat(40), 1, 2, dir));
});

void test("blobLinesInRange refuses a range whose lines pass the file view's limit", async (t) => {
  const { dir, write } = repoWith(t);
  const oid = write(`short\n${"x".repeat(MAX_BLOB_VIEW_BYTES + 1)}\nafter\n`);
  // Before the huge line, nothing is held: the line after it is still readable.
  assert.deepEqual(await blobLinesInRange(oid, 3, 3, dir), ["after"]);
  await assert.rejects(blobLinesInRange(oid, 1, 2, dir), BlobRangeTooLargeError);
});

void test("blobContentWithin answers content up to the cap and null past it, stopping there", async (t) => {
  const { dir, write } = repoWith(t);
  const at = write("x".repeat(100));
  assert.equal(await blobContentWithin(at, 100, dir), "x".repeat(100));
  assert.equal(await blobContentWithin(at, 1000, dir), "x".repeat(100));
  assert.equal(await blobContentWithin(at, 99, dir), null);
  const big = write("y".repeat(8_000_000));
  const watch = watchLaunches();
  t.after(watch.restore);
  assert.equal(await blobContentWithin(big, 1000, dir), null);
  assert.ok(watch.blobReads[0]!.killed(), "git was stopped at the cap");
});

/**
 * A fake `git cat-file blob` whose script drives its pipes; records kills, and closes only when
 * the script says so, so a test can see what settles before git is gone.
 */
const fakeGit = (
  t: Parameters<typeof tmpDir>[0],
  script: (io: {
    stdout: PassThrough;
    close: (code: number) => void;
    killed: () => boolean;
  }) => void,
): void => {
  const restore = setGitLauncherForTests((base) => ({
    ...base,
    spawn: () => {
      const stdout = new PassThrough();
      const stderr = new PassThrough();
      let killed = false;
      const child = Object.assign(new EventEmitter(), {
        stdout,
        stderr,
        kill: () => {
          killed = true;
          return true;
        },
      });
      setImmediate(() =>
        script({ stdout, close: (code) => child.emit("close", code, null), killed: () => killed }),
      );
      // oxlint-disable-next-line no-unsafe-type-assertion -- a minimal stand-in for git's child process
      return child as unknown as ChildProcess;
    },
  }));
  t.after(restore);
};

void test("a range's limit counts UTF-8 bytes: at the limit it answers, one byte past it refuses", async (t) => {
  const { dir, write } = repoWith(t);
  // "é" is two UTF-8 bytes and one UTF-16 unit.
  const at = write(`${"é".repeat(MAX_BLOB_VIEW_BYTES / 2)}\n`);
  assert.equal((await blobLinesInRange(at, 1, 1, dir))[0]!.length, MAX_BLOB_VIEW_BYTES / 2);
  const over = write(`${"é".repeat(MAX_BLOB_VIEW_BYTES / 2)}x\n`);
  await assert.rejects(blobLinesInRange(over, 1, 1, dir), BlobRangeTooLargeError);
});

void test("a pipe that fails mid-read rejects the read, never answering partial content", async (t) => {
  fakeGit(t, ({ stdout, close }) => {
    stdout.write("partial");
    stdout.destroy(new Error("read failed"));
    setImmediate(() => close(0));
  });
  await assert.rejects(blobContentWithin("0".repeat(40), 1000), /read failed/);
});

void test("a stopped read settles only once its git has exited", async (t) => {
  let closeGit = (): void => {};
  let wasKilled = (): boolean => false;
  fakeGit(t, ({ stdout, close, killed }) => {
    wasKilled = killed;
    closeGit = () => close(143);
    stdout.write("a\nb\nc\n");
  });
  let settled = false;
  const read = blobLinesInRange("0".repeat(40), 1, 1).finally(() => {
    settled = true;
  });
  await new Promise((r) => setTimeout(r, 20));
  assert.ok(wasKilled(), "git was asked to stop");
  assert.equal(settled, false, "not settled while git is still running");
  closeGit();
  assert.deepEqual(await read, ["a"]);
});

void test("a missing clone rejects as RepoMissingError; another git failure as GitError", async (t) => {
  const { dir } = repoWith(t);
  const gone = `${dir}-gone`;
  await assert.rejects(blobLinesInRange("1".repeat(40), 1, 2, gone), RepoMissingError);
  await assert.rejects(blobContentWithin("1".repeat(40), 10, gone), RepoMissingError);
  await assert.rejects(blobLinesInRange("1".repeat(40), 1, 2, dir), GitError);
  await assert.rejects(blobContentWithin("1".repeat(40), 10, dir), GitError);
});

#!/usr/bin/env bun
// Moves the Bun pin in scripts/build-desktop-sidecar.ts (the BUN block: tag and
// one SHA-256 per distribution) to another release.
//
//   bun scripts/bump-bun.ts current        prints the pinned tag
//   bun scripts/bump-bun.ts bun-v1.4.4     rewrites the pin, hashes from that
//                                          release's SHASUMS256.txt
//
// The parsing and rewriting are pure functions (test/bumpBun.test.ts); only
// `main` touches the network and the file.

import { readFile, writeFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";

export const BUN_TAG = /^bun-v[0-9]+\.[0-9]+\.[0-9]+$/;
const SHA256 = /^[0-9a-f]{64}$/;
const SIDECAR = fileURLToPath(new URL("./build-desktop-sidecar.ts", import.meta.url));

const BLOCK = /^const BUN = \{\n[\s\S]*?^\};\n/m;
const VERSION = /^( {2}version: ")(bun-v[0-9.]+)(",\n)/m;
const DIST = /( {6}name: ")([A-Za-z0-9._-]+)(",\n {6}sha256: ")([0-9a-f]{64})(",\n)/g;

const blockOf = (source: string): string => {
  const block = BLOCK.exec(source)?.[0];
  if (block === undefined) throw new Error("the BUN block was not found in the sidecar script");
  return block;
};

/** The tag the sidecar script pins. */
export const currentTag = (source: string): string => {
  const tag = VERSION.exec(blockOf(source))?.[2];
  if (tag === undefined) throw new Error("the BUN block has no version line");
  return tag;
};

/** Asset name to sha256, from the text of a `SHASUMS256.txt` (`<hash>  <file>` lines). */
export const parseShasums = (text: string): Map<string, string> => {
  const sums = new Map<string, string>();
  for (const line of text.split(/\r?\n/)) {
    const m = /^(\S+) [ *]?(\S+)$/.exec(line);
    if (m) sums.set(m[2]!, m[1]!);
  }
  return sums;
};

/**
 * `source` with the BUN block moved to `tag` and the hashes in `shasums`. Throws
 * on a bad tag, a distribution missing from `shasums`, a hash that is not 64
 * lowercase hex characters, or a file that does not have the expected shape.
 */
export const bumpSource = (source: string, tag: string, shasums: string): string => {
  if (!BUN_TAG.test(tag)) throw new Error(`not a Bun release tag: ${JSON.stringify(tag)}`);
  const block = blockOf(source);
  const sums = parseShasums(shasums);
  let count = 0;
  const dists = block.replace(
    DIST,
    (_all, a: string, name: string, b: string, _old: string, c: string) => {
      count++;
      const sum = sums.get(`${name}.zip`);
      if (sum === undefined) throw new Error(`SHASUMS256.txt has no entry for ${name}.zip`);
      if (!SHA256.test(sum)) throw new Error(`bad sha256 for ${name}.zip: ${JSON.stringify(sum)}`);
      return `${a}${name}${b}${sum}${c}`;
    },
  );
  if (count !== 6) throw new Error(`expected 6 distributions in the BUN block, found ${count}`);
  if (!VERSION.test(dists)) throw new Error("the BUN block has no version line");
  const next = dists.replace(
    VERSION,
    (_all, a: string, _old: string, b: string) => `${a}${tag}${b}`,
  );
  return source.replace(block, () => next);
};

const main = async (arg: string | undefined): Promise<void> => {
  if (arg === undefined) throw new Error("usage: bump-bun.ts current | <bun-vX.Y.Z>");
  const source = await readFile(SIDECAR, "utf8");
  if (arg === "current") {
    console.log(currentTag(source));
    return;
  }
  if (!BUN_TAG.test(arg)) throw new Error(`not a Bun release tag: ${JSON.stringify(arg)}`);
  const url = `https://github.com/oven-sh/bun/releases/download/${arg}/SHASUMS256.txt`;
  const response = await fetch(url);
  if (!response.ok) throw new Error(`${url}: HTTP ${response.status}`);
  await writeFile(SIDECAR, bumpSource(source, arg, await response.text()));
  console.log(`pinned ${arg}`);
};

if (import.meta.main) {
  main(process.argv[2]).catch((error: unknown) => {
    console.error(`bump-bun: ${error instanceof Error ? error.message : String(error)}`);
    process.exit(1);
  });
}

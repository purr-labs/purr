// "One identity or several?" has one answer, the identity census (src/identityContexts.ts):
// `severalStored` for what the user sees, `severalActing` for work that needs a real choice.
// This scan keeps ad-hoc counts out of src/: a `multiIdentity` helper, a count of the acting
// candidates, or a count of the stored identities used as a gate.

import { test } from "node:test";
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { join, relative, resolve } from "node:path";

const SRC = resolve("src");
const OWNER = join(SRC, "identityContexts.ts");

const FORBIDDEN: readonly { pattern: RegExp; why: string }[] = [
  { pattern: /\bmultiIdentity\b/, why: "ambiguous: ask the census (severalStored/severalActing)" },
  {
    pattern: /\bactingCandidates\([^()]*\)\s*\.length\b/,
    why: "a count of the acting candidates: ask the census (severalActing/anyActing)",
  },
  {
    pattern: /\.identities\(\)\s*\.length\b/,
    why: "a count of the stored identities: ask the census (severalStored)",
  },
];

const sourcesUnder = (dir: string): string[] =>
  readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) return sourcesUnder(path);
    return /\.tsx?$/.test(entry.name) ? [path] : [];
  });

/** Every forbidden use in `text`, as `file:line: why`. */
const censusViolations = (file: string, text: string): string[] =>
  text
    .split("\n")
    .flatMap((line, index) =>
      FORBIDDEN.filter(({ pattern }) => pattern.test(line)).map(
        ({ why }) => `${file}:${index + 1}: ${why}`,
      ),
    );

void test("src/ asks the identity census instead of counting identities", () => {
  const violations = sourcesUnder(SRC)
    .filter((path) => path !== OWNER)
    .flatMap((path) => censusViolations(relative(process.cwd(), path), readFileSync(path, "utf8")));
  assert.deepEqual(violations, []);
});

void test("the scan catches each ad-hoc count", () => {
  assert.equal(censusViolations("x.ts", "if (!multiIdentity()) return;").length, 1);
  assert.equal(censusViolations("x.ts", "actingCandidates(identities).length >= 2").length, 1);
  assert.equal(censusViolations("x.ts", "account.identities().length < 2").length, 1);
  assert.deepEqual(censusViolations("x.ts", "const { severalStored } = census();"), []);
});

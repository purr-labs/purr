#!/usr/bin/env node
import { execFileSync } from "node:child_process";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { MarkChange } from "@purr/api-types";
import { sessionFor } from "../test/helpers/prServer.ts";
import { emptyReviewState } from "../test/helpers/ledger.ts";
import { applyReviewWrite } from "../src/reviewWrites.ts";
import { scopeCoverage } from "../src/coverage.ts";
import { changedLinesOf, scopeDiffFiles, setToIntervals } from "../src/marks.ts";
import { resolvedScope } from "../src/scopeResolver.ts";
import * as review from "../src/review.ts";
import { setWhitespaceMode } from "../src/whitespaceMode.ts";

process.env.PURR_STATE_DIR ||= mkdtempSync(join(tmpdir(), "purr-hidden-audit-"));

const repoDir = process.argv[2];
if (!repoDir) {
  console.error("usage: node scripts/hidden-review-audit.ts <repoDir> [commits=400]");
  process.exit(2);
}
const maxCommits = Number.parseInt(process.argv[3] ?? "400", 10);

await setWhitespaceMode("hidden");

const logOutput = execFileSync(
  "git",
  [
    "-C",
    repoDir,
    "log",
    "--first-parent",
    "--no-merges",
    "-n",
    String(maxCommits),
    "--format=%H %P",
  ],
  { encoding: "utf8" },
).trim();

const lines = logOutput.length > 0 ? logOutput.split("\n") : [];

type AuditSample =
  | {
      commit: string;
      path: string;
      reason: "display≠overlay";
      onlyDisplay: { add: number[]; del: number[] };
      onlyOverlay: { add: number[]; del: number[] };
    }
  | {
      commit: string;
      path: string;
      reason: "covered<total";
      covered: number;
      total: number;
    };

let processedCommits = 0;
let totalFiles = 0;
let unreviewable = 0;
let skipped = 0;
const samples: AuditSample[] = [];

for (const line of lines) {
  const parts = line.trim().split(/\s+/);
  const commit = parts[0];
  const parent = parts[1];
  if (!commit) continue;
  if (!parent) {
    skipped++;
    continue;
  }
  processedCommits++;

  const session = sessionFor(repoDir, [parent, commit], emptyReviewState());
  const scope = await resolvedScope(session, null);
  const files = await scopeDiffFiles(session, { base: parent, head: commit }, "hidden");

  for (const f of files) {
    const filePath = (f.path ?? f.oldPath)!;
    const overlayLines = changedLinesOf(f);

    const [diffRes] = await review.diffsFor(session, {
      scope,
      paths: [filePath],
      context: 3,
      ignoreWhitespace: true,
    });
    const displayFile = diffRes?.files.find((df) => (df.path ?? df.oldPath) === filePath);
    const displayAdd = new Set<number>();
    const displayDel = new Set<number>();
    if (displayFile) {
      for (const hunk of displayFile.hunks) {
        for (const hunkLine of hunk.lines) {
          if (hunkLine.type === "add" && typeof hunkLine.newNumber === "number") {
            displayAdd.add(hunkLine.newNumber);
          } else if (hunkLine.type === "del" && typeof hunkLine.oldNumber === "number") {
            displayDel.add(hunkLine.oldNumber);
          }
        }
      }
    }

    const onlyDisplayAdd = [...displayAdd].filter((l) => !overlayLines.add.has(l));
    const onlyDisplayDel = [...displayDel].filter((l) => !overlayLines.del.has(l));
    const onlyOverlayAdd = [...overlayLines.add].filter((l) => !displayAdd.has(l));
    const onlyOverlayDel = [...overlayLines.del].filter((l) => !displayDel.has(l));

    if (
      onlyDisplayAdd.length > 0 ||
      onlyDisplayDel.length > 0 ||
      onlyOverlayAdd.length > 0 ||
      onlyOverlayDel.length > 0
    ) {
      unreviewable++;
      if (samples.length < 8) {
        samples.push({
          commit,
          path: filePath,
          reason: "display≠overlay",
          onlyDisplay: { add: onlyDisplayAdd, del: onlyDisplayDel },
          onlyOverlay: { add: onlyOverlayAdd, del: onlyOverlayDel },
        });
      }
    }

    const changes: MarkChange[] = [];
    for (const [start, end] of setToIntervals(Array.from(overlayLines.add))) {
      changes.push({ path: filePath, side: "RIGHT", start, end, on: true });
    }
    for (const [start, end] of setToIntervals(Array.from(overlayLines.del))) {
      changes.push({ path: filePath, side: "LEFT", start, end, on: true });
    }
    if (changes.length > 0) {
      await applyReviewWrite(session, {
        scope: "head",
        expectedBase: parent,
        expectedHead: commit,
        changes,
        mode: "hidden",
      });
    }
  }

  const cov = await scopeCoverage(session, undefined, "hidden");
  for (const [, fc] of cov) {
    totalFiles++;
    if (fc.covered < fc.total) {
      unreviewable++;
      if (samples.length < 8) {
        samples.push({
          commit,
          path: fc.path,
          reason: "covered<total",
          covered: fc.covered,
          total: fc.total,
        });
      }
    }
  }
}

const output: {
  commits: number;
  files: number;
  unreviewable: number;
  skipped: number;
  samples?: AuditSample[];
} = {
  commits: processedCommits,
  files: totalFiles,
  unreviewable,
  skipped,
};
if (samples.length > 0) {
  output.samples = samples;
}
console.dir(output, { depth: null });
process.exit(unreviewable > 0 ? 1 : 0);

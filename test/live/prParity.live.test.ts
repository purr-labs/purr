import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";

import { capturePrRef, parseCaptureArgs } from "../../scripts/capturePrParity.ts";
import { mapGhPullRequest, mapGhPullRequestStatus } from "../../src/prQueries.ts";
import { normalizePullRequest, normalizePullRequestStatus } from "../../src/github.ts";
import { tmpDir } from "../helpers/tmp.ts";

/**
 * The fields both sides have: `gh pr view --json author` carries no `url`, which purr adds
 * from `PR_QUERY` (a bot author's GitHub-supplied profile), so it is left out of the match.
 */
const overlapping = <T extends { author?: { url?: string } | null }>(pr: T): T => {
  if (!pr.author || pr.author.url === undefined) return pr;
  const { url: _purrOnly, ...author } = pr.author;
  return { ...pr, author };
};

void test("pr parity live test against real GitHub", async (t) => {
  const envRefs = process.env.PURR_PARITY_REFS;
  if (!envRefs || envRefs.trim() === "") {
    t.skip("PURR_PARITY_REFS not set");
    return;
  }

  const rawArgs = envRefs.split(/[\s,]+/).filter(Boolean);
  const { refs } = parseCaptureArgs(rawArgs);

  const outDir = tmpDir(t, "purr-parity-live-");

  for (const ref of refs) {
    await capturePrRef(ref, outDir);

    const ghFull = JSON.parse(readFileSync(join(outDir, `${ref.name}.gh.full.json`), "utf8"));
    const ghStatus = JSON.parse(readFileSync(join(outDir, `${ref.name}.gh.status.json`), "utf8"));
    const rawFull = JSON.parse(readFileSync(join(outDir, `${ref.name}.raw.full.json`), "utf8"));
    const rawStatus = JSON.parse(readFileSync(join(outDir, `${ref.name}.raw.status.json`), "utf8"));

    const mappedFull = mapGhPullRequest(rawFull);
    const mappedStatus = mapGhPullRequestStatus(rawStatus);

    assert.deepEqual(
      overlapping(mappedFull),
      ghFull,
      `mapGhPullRequest(raw) did not match gh full json for ${ref.ref}`,
    );
    assert.deepEqual(
      mappedStatus,
      ghStatus,
      `mapGhPullRequestStatus(raw) did not match gh status json for ${ref.ref}`,
    );

    // Assert normalizer equality
    assert.deepEqual(
      overlapping(normalizePullRequest(mappedFull)),
      normalizePullRequest(ghFull),
      `normalizePullRequest did not match gh normalizer for ${ref.ref}`,
    );
    assert.deepEqual(
      normalizePullRequestStatus(mappedStatus),
      normalizePullRequestStatus(ghStatus),
      `normalizePullRequestStatus did not match gh status normalizer for ${ref.ref}`,
    );

    // PR_QUERY selects only the first page of 100 commits (the session's full
    // commit list comes from the local clone); totalCommits carries totalCount.
    const rawPr = rawFull.data?.repository?.pullRequest;
    if (rawPr && (rawPr.commits?.totalCount ?? 0) > 100) {
      assert.equal(
        mappedFull.commits.length,
        100,
        `expected PR_QUERY first-page commits capped at 100 for ${ref.ref}`,
      );
      assert.equal(mappedFull.totalCommits, rawPr.commits.totalCount);
    }
  }
});

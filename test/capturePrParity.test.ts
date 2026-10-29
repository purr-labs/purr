import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

import {
  parseCaptureArgs,
  assertNoSecrets,
  scrubEmails,
  writeParityFile,
  capturePrRef,
  SECRET_PATTERN,
  DEFAULT_OUT_DIR,
  type CaptureRunner,
} from "../scripts/capturePrParity.ts";
import { PR_FIELDS, PR_STATUS_FIELDS } from "../src/github.ts";
import { PR_QUERY, PR_STATUS_QUERY } from "../src/prQueries.ts";
import { tmpDir } from "./helpers/tmp.ts";

void test("parseCaptureArgs: parses single and multiple PR refs", () => {
  const res1 = parseCaptureArgs(["owner/repo#42"]);
  assert.equal(res1.outDir, DEFAULT_OUT_DIR);
  assert.deepEqual(res1.refs, [
    {
      owner: "owner",
      repo: "repo",
      number: 42,
      ref: "owner/repo#42",
      name: "owner_repo_42",
    },
  ]);

  const res2 = parseCaptureArgs(["foo/bar#1", "baz/qux#999"]);
  assert.equal(res2.refs.length, 2);
  assert.equal(res2.refs[0]?.name, "foo_bar_1");
  assert.equal(res2.refs[1]?.name, "baz_qux_999");
});

void test("parseCaptureArgs: parses custom names using prefix or suffix syntax", () => {
  const prefix = parseCaptureArgs(["largePr=cli/cli#1234"]);
  assert.equal(prefix.refs[0]?.name, "largePr");
  assert.equal(prefix.refs[0]?.ref, "cli/cli#1234");
  assert.equal(prefix.refs[0]?.number, 1234);

  const suffix = parseCaptureArgs(["cli/cli#5678:draftPr"]);
  assert.equal(suffix.refs[0]?.name, "draftPr");
  assert.equal(suffix.refs[0]?.ref, "cli/cli#5678");
  assert.equal(suffix.refs[0]?.number, 5678);
});

void test("parseCaptureArgs: parses custom output directory", () => {
  const res1 = parseCaptureArgs(["--out-dir", "custom/fixtures", "o/r#1"]);
  assert.equal(res1.outDir, "custom/fixtures");

  const res2 = parseCaptureArgs(["-o", "other/dir", "o/r#1"]);
  assert.equal(res2.outDir, "other/dir");

  const res3 = parseCaptureArgs(["--dir=equal/dir", "o/r#1"]);
  assert.equal(res3.outDir, "equal/dir");
});

void test("parseCaptureArgs: rejects missing or invalid arguments", () => {
  assert.throws(() => parseCaptureArgs([]), /No PR refs provided/);
  assert.throws(() => parseCaptureArgs(["--out-dir"]), /requires a directory/);
  assert.throws(() => parseCaptureArgs(["not-a-ref"]), /Invalid PR ref format/);
  assert.throws(() => parseCaptureArgs(["owner/repo"]), /Invalid PR ref format/);
  assert.throws(() => parseCaptureArgs(["owner#123"]), /Invalid PR ref format/);
  assert.throws(() => parseCaptureArgs(["--bad-flag", "o/r#1"]), /Unknown option/);
});

void test("secret refusal: regex catches ghp_, gho_, ghu_, ghs_ tokens of 20+ chars", () => {
  assert.ok(SECRET_PATTERN.test("ghp_12345678901234567890"));
  assert.ok(SECRET_PATTERN.test("gho_abcdefghijklmnopqrst"));
  assert.ok(SECRET_PATTERN.test("ghu_ABCDEFGHIJKLMNOPQRST"));
  assert.ok(SECRET_PATTERN.test("ghs_0123456789abcdef0123456789"));

  // Short tokens (< 20 chars) or unrelated strings do not match
  assert.ok(!SECRET_PATTERN.test("ghp_short12345"));
  assert.ok(!SECRET_PATTERN.test("normal_text_without_tokens"));
  assert.ok(!SECRET_PATTERN.test("commit: 7ca84ff6ab9a0614ddf22ef2e5572834b673078a"));
});

void test("assertNoSecrets: throws when secrets are present and writeParityFile does not create file", (t) => {
  const dir = tmpDir(t, "secret-test-");
  const targetFile = join(dir, "leaked.json");

  const dirtyPayload = JSON.stringify({
    token: "ghp_12345678901234567890abcdef",
  });

  assert.throws(() => assertNoSecrets(dirtyPayload, targetFile), /content contains secret token/);
  assert.throws(() => writeParityFile(targetFile, dirtyPayload), /content contains secret token/);
  assert.equal(existsSync(targetFile), false, "file must NOT be written when secret is detected");
});

void test("scrubEmails: recursively replaces all email string properties with user@example.com", () => {
  const input = {
    title: "PR Title",
    commits: [
      {
        oid: "abc1234",
        authors: [
          { name: "Alice", email: "alice@realcompany.com" },
          { name: "Bob", email: "bob@personal.org" },
        ],
      },
    ],
    nested: {
      author: {
        email: "charlie@secret.io",
      },
      tags: ["one", "two"],
      count: 42,
    },
  };

  const scrubbed = scrubEmails(input);
  assert.deepEqual(scrubbed, {
    title: "PR Title",
    commits: [
      {
        oid: "abc1234",
        authors: [
          { name: "Alice", email: "user@example.com" },
          { name: "Bob", email: "user@example.com" },
        ],
      },
    ],
    nested: {
      author: {
        email: "user@example.com",
      },
      tags: ["one", "two"],
      count: 42,
    },
  });
});

void test("scrubEmails: scrubs emails embedded inside non-email strings identically in gh and raw outputs", () => {
  const ghOutput = {
    commits: [
      {
        messageHeadline: "fix: resolve bug",
        messageBody: "Reviewed-By: A <a@b.co>\nCo-authored-by: B <b@corp.com>",
      },
    ],
  };
  const rawOutput = {
    data: {
      repository: {
        pullRequest: {
          commits: {
            nodes: [
              {
                commit: {
                  messageHeadline: "fix: resolve bug",
                  messageBody: "Reviewed-By: A <a@b.co>\nCo-authored-by: B <b@corp.com>",
                },
              },
            ],
          },
        },
      },
    },
  };

  const scrubbedGh = scrubEmails(ghOutput);
  const scrubbedRaw = scrubEmails(rawOutput);

  assert.equal(
    scrubbedGh.commits[0]?.messageBody,
    "Reviewed-By: A <user@example.com>\nCo-authored-by: B <user@example.com>",
  );
  assert.equal(
    scrubbedRaw.data.repository.pullRequest.commits.nodes[0]?.commit.messageBody,
    "Reviewed-By: A <user@example.com>\nCo-authored-by: B <user@example.com>",
  );
});

void test("writeParityFile: writes safe content successfully", (t) => {
  const dir = tmpDir(t, "safe-write-test-");
  const targetFile = join(dir, "sub", "safe.json");

  const safeContent = JSON.stringify({ ok: true });
  writeParityFile(targetFile, safeContent);

  assert.equal(existsSync(targetFile), true);
  assert.equal(readFileSync(targetFile, "utf8"), safeContent);
});

void test("capturePrRef: calls runner and writes all 4 files with pagination", async (t) => {
  const dir = tmpDir(t, "capture-pr-test-");

  const calls: {
    prView: Array<{ owner: string; repo: string; number: number; fields: string }>;
    graphql: Array<{ query: string; variables: Record<string, unknown> }>;
  } = {
    prView: [],
    graphql: [],
  };

  const mockRunner: CaptureRunner = {
    async runGhPrView(owner, repo, number, fields) {
      calls.prView.push({ owner, repo, number, fields });
      if (fields === PR_FIELDS) {
        return JSON.stringify({
          number,
          title: "Full PR",
          id: "PR_1",
          commits: [{ authors: [{ email: "dev@company.com" }] }],
        });
      }
      return JSON.stringify({ title: "Status PR", state: "OPEN" });
    },

    async runGhGraphql(query, variables) {
      calls.graphql.push({ query, variables });

      if (query === PR_QUERY) {
        return JSON.stringify({
          data: {
            repository: {
              pullRequest: {
                id: "PR_NODE_1",
                number: variables["number"],
                reviews: {
                  nodes: [{ id: "REV_1" }],
                  pageInfo: { hasNextPage: true, endCursor: "CURSOR_REV_1" },
                },
                statusCheckRollup: {
                  nodes: [
                    {
                      commit: {
                        statusCheckRollup: {
                          contexts: {
                            nodes: [{ __typename: "CheckRun", name: "check1" }],
                            pageInfo: { hasNextPage: true, endCursor: "CURSOR_CHK_1" },
                          },
                        },
                      },
                    },
                  ],
                },
              },
            },
          },
        });
      }

      if (query.includes("PurrPullRequestReviews")) {
        return JSON.stringify({
          data: {
            node: {
              reviews: {
                nodes: [{ id: "REV_2" }],
                pageInfo: { hasNextPage: false, endCursor: null },
              },
            },
          },
        });
      }

      if (query.includes("PurrPullRequestStatusChecks")) {
        return JSON.stringify({
          data: {
            node: {
              statusCheckRollup: {
                nodes: [
                  {
                    commit: {
                      statusCheckRollup: {
                        contexts: {
                          nodes: [{ __typename: "StatusContext", context: "ci/lint" }],
                          pageInfo: { hasNextPage: false, endCursor: null },
                        },
                      },
                    },
                  },
                ],
              },
            },
          },
        });
      }

      if (query === PR_STATUS_QUERY) {
        return JSON.stringify({
          data: {
            repository: {
              pullRequest: {
                id: "PR_NODE_1",
                number: variables["number"],
                state: "OPEN",
                reviews: {
                  nodes: [],
                  pageInfo: { hasNextPage: false, endCursor: null },
                },
                statusCheckRollup: {
                  nodes: [],
                },
              },
            },
          },
        });
      }

      throw new Error(`Unexpected query in mockRunner: ${query}`);
    },
  };

  const ref = {
    owner: "testowner",
    repo: "testrepo",
    number: 77,
    ref: "testowner/testrepo#77",
    name: "testpr",
  };

  await capturePrRef(ref, dir, mockRunner);

  // Assert calls
  assert.equal(calls.prView.length, 2);
  assert.equal(calls.prView[0]?.fields, PR_FIELDS);
  assert.equal(calls.prView[1]?.fields, PR_STATUS_FIELDS);

  // Graphql: PR_QUERY + reviews page 2 + statusCheck page 2 + PR_STATUS_QUERY = 4 calls
  assert.equal(calls.graphql.length, 4);

  // Assert written files
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- JSON fixture parse
  const ghFull = JSON.parse(readFileSync(join(dir, "testpr.gh.full.json"), "utf8")) as {
    title: string;
    commits: Array<{ authors: Array<{ email: string }> }>;
  };
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- JSON fixture parse
  const ghStatus = JSON.parse(readFileSync(join(dir, "testpr.gh.status.json"), "utf8")) as {
    title: string;
  };
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- JSON fixture parse
  const rawFull = JSON.parse(readFileSync(join(dir, "testpr.raw.full.json"), "utf8")) as {
    data: {
      repository: {
        pullRequest: {
          reviews: { nodes: unknown[]; pageInfo: { hasNextPage: boolean } };
          statusCheckRollup: {
            nodes: Array<{
              commit: {
                statusCheckRollup: {
                  contexts: { nodes: unknown[]; pageInfo: { hasNextPage: boolean } };
                };
              };
            }>;
          };
        };
      };
    };
  };
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- JSON fixture parse
  const rawStatus = JSON.parse(readFileSync(join(dir, "testpr.raw.status.json"), "utf8")) as {
    data: { repository: { pullRequest: { state: string } } };
  };

  assert.equal(ghFull.title, "Full PR");
  assert.equal(ghFull.commits[0]?.authors[0]?.email, "user@example.com");
  assert.equal(ghStatus.title, "Status PR");
  assert.equal(rawStatus.data.repository.pullRequest.state, "OPEN");

  // Reviews were merged
  const reviews = rawFull.data.repository.pullRequest.reviews;
  assert.equal(reviews.nodes.length, 2);
  assert.equal(reviews.pageInfo.hasNextPage, false);

  // Status check contexts were merged
  const contexts =
    rawFull.data.repository.pullRequest.statusCheckRollup.nodes[0]?.commit.statusCheckRollup
      .contexts;
  assert.equal(contexts?.nodes.length, 2);
  assert.equal(contexts?.pageInfo.hasNextPage, false);
});

void test("capturePrRef: aborts and writes nothing if runner returns a secret", async (t) => {
  const dir = tmpDir(t, "capture-secret-test-");

  const mockRunner: CaptureRunner = {
    async runGhPrView() {
      return JSON.stringify({ leaked: "ghp_12345678901234567890abcdef" });
    },
    async runGhGraphql() {
      return JSON.stringify({ data: { repository: { pullRequest: {} } } });
    },
  };

  const ref = {
    owner: "o",
    repo: "r",
    number: 1,
    ref: "o/r#1",
    name: "badpr",
  };

  await assert.rejects(() => capturePrRef(ref, dir, mockRunner), /content contains secret token/);

  assert.equal(existsSync(join(dir, "badpr.gh.full.json")), false);
  assert.equal(existsSync(join(dir, "badpr.gh.status.json")), false);
  assert.equal(existsSync(join(dir, "badpr.raw.full.json")), false);
  assert.equal(existsSync(join(dir, "badpr.raw.status.json")), false);
});

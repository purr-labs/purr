// A demo tour and the review it points into, for the tour's tests: a session whose files and
// commits the tour's targets name, with nothing reviewed yet.

import type { DemoTourPayload, SessionPayload } from "@purr/api-types";

import { makeCommit, makeFile, makeSession } from "./fixtures.tsx";

export const TOUR: DemoTourPayload = {
  pushed: false,
  merged: false,
  pushRefusal: null,
  scenario: { id: "typescript", language: "TypeScript" },
  targets: {
    movedSource: { path: "src/auth/middleware.ts", line: 12 },
    movedTarget: {
      path: "src/auth/validator.ts",
      line: 5,
      endLine: 34,
      symbol: "verifySessionClaims",
    },
    valueFlow: { path: "src/auth/middleware.ts", line: 18, column: 8, symbol: "rawToken" },
    inboxThreads: ["thread-open", "thread-other"],
    behaviorChange: { path: "src/auth/validator.ts", line: 25, endLine: 31 },
    docs: { path: "README.md", line: 7 },
    dependency: { path: "package.json", line: 9 },
    fix: { path: "src/cache/ttlStore.ts", line: 8 },
    definition: { path: "src/auth/middleware.ts", line: 20, column: 10, symbol: "readCached" },
  },
  names: { movedFunction: "verifySessionClaims" },
};

/** The same tour in another language's scenario. */
export const PYTHON_TOUR: DemoTourPayload = {
  ...TOUR,
  scenario: { id: "python", language: "Python" },
  names: { movedFunction: "verify_session_claims", flowValue: "raw_token" },
};

export const VIEWER = "you";

const HEAD_PATHS = [
  "src/cache/ttlStore.ts",
  "src/auth/claims.generated.ts",
  "package.json",
  "README.md",
  "src/auth/validator.ts",
  "src/auth/middleware.ts",
] as const;

export type HeadPath = (typeof HEAD_PATHS)[number];

/** A demo session carrying `tour`, with the head files in `reviewed` marked reviewed. */
export const tourSession = (
  tour: DemoTourPayload = TOUR,
  { reviewed = [] as readonly HeadPath[], commitsReviewed = [0, 0, 0] } = {},
): SessionPayload => {
  const file = (path: HeadPath) =>
    makeFile(path, {
      additions: path.endsWith(".generated.ts") ? 120 : 10,
      deletions: 2,
      generated: path.endsWith(".generated.ts"),
      reviewed: reviewed.includes(path),
    });
  const commits = [
    makeCommit({
      oid: "c1".padEnd(40, "1"),
      subject: "feat(cache): add bounded TTL cache store",
      // As the demo's first commit does: the dependency and the docs come with it.
      files: [
        file("src/cache/ttlStore.ts"),
        file("src/auth/claims.generated.ts"),
        file("package.json"),
        file("README.md"),
      ],
      reviewedCount: commitsReviewed[0],
    }),
    makeCommit({
      oid: "c2".padEnd(40, "2"),
      subject: "refactor(auth): extract session claim validator",
      files: [file("src/auth/validator.ts"), file("src/auth/middleware.ts")],
      reviewedCount: commitsReviewed[1],
    }),
    makeCommit({
      oid: "c3".padEnd(40, "3"),
      subject: "chore: regenerate claims",
      files: [file("src/auth/claims.generated.ts")],
      reviewedCount: commitsReviewed[2],
    }),
  ];
  const session = makeSession({ provider: { demo: tour }, commits });
  return {
    ...session,
    viewerLogin: VIEWER,
    headFiles: HEAD_PATHS.map(file),
  };
};

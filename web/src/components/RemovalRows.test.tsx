import { QueryClientProvider } from "@tanstack/react-query";
import { act, renderHook } from "@testing-library/react";
import type { ReactElement, ReactNode } from "react";
import { afterEach, beforeEach, expect, it } from "vitest";
import type { ReviewSummary } from "@purr/api-types";

import { queryClient } from "../queryClient.ts";
import { goneKey } from "../lib/gonePath.ts";
import { useUi } from "../store.ts";
import { fixtureRef, makeSession, resetUi, seedSession } from "../test/fixtures.tsx";
import { useSpotCounts } from "./RemovalRows.tsx";

const removedFrom = (headPath: string): ReviewSummary["changedSinceReview"][number] => ({
  path: headPath,
  headPath,
  status: "changed",
  lines: 1,
  groups: [],
  fileId: `base:${headPath}`,
  items: [
    {
      id: `${headPath}-1`,
      version: "v1",
      kind: "removed",
      count: 1,
      left: 1,
      done: [],
      firstLine: "gone",
      placements: [
        {
          key: "RIGHT:2",
          above: { side: "RIGHT", line: 2 },
          headLine: 2,
          owner: null,
          look: [],
          onChanged: false,
          done: [],
          left: 1,
        },
      ],
    },
  ],
});

const wrapper = ({ children }: { children: ReactNode }): ReactElement => (
  <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
);

beforeEach(() => {
  const session = makeSession();
  resetUi({ pr: fixtureRef, scope: "head", markdownDiffMode: "raw" });
  seedSession(queryClient, fixtureRef, {
    ...session,
    summary: {
      ...session.summary,
      changedSinceReview: [
        removedFrom("src/widget.ts"),
        removedFrom("README.md"),
        { ...removedFrom("old.md"), headPath: null },
      ],
    },
  });
});

afterEach(() => queryClient.clear());

const GONE = goneKey({ fileId: "base:old.md", path: "old.md" });

it("counts removals only in files whose diff shows them", () => {
  const { result } = renderHook(useSpotCounts, { wrapper });
  expect([...result.current]).toEqual([
    ["src/widget.ts", 1],
    ["README.md", 1],
    [GONE, 1],
  ]);
  // A rendered document has no rows to put them among.
  act(() => useUi.setState({ markdownDiffMode: "rendered" }));
  expect([...result.current.keys()]).toEqual(["src/widget.ts", GONE]);
  // A commit's own diff has none.
  act(() => useUi.setState({ scope: "commit-oid" }));
  expect(result.current.size).toBe(0);
});

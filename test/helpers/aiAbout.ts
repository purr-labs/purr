// What is said of a change, as a test says it.
import type { ThreadAnchor } from "@purr/scope";

import type {
  AboutChange,
  ArtifactEntry,
  Remark,
  StackEntry,
  Talk,
  TalkThread,
} from "../../src/ai/about.ts";
import type { StackedChange } from "../../src/providers/operations.ts";

export const remark = (by: string, text: string, changes: Partial<Remark> = {}): Remark => ({
  by,
  part: by === "mona" ? "author" : "reviewer",
  at: "2026-12-01T10:00:00Z",
  text,
  ...changes,
});

export const thread = (path: string, changes: Partial<TalkThread> = {}): TalkThread => ({
  path,
  anchor: null,
  isWholeFile: false,
  isResolved: false,
  isOutdated: false,
  hunk: "",
  remarks: [remark("hubot", "Why?")],
  isCut: false,
  ...changes,
});

/** Lines after the change, or before it, by their numbers in `rev`. */
export const anchor = (
  rev: string,
  from: number,
  to = from,
  side: ThreadAnchor["side"] = "RIGHT",
): Pick<TalkThread, "anchor"> => ({
  anchor: { rev, side, line: to, startLine: from === to ? null : from, isOriginal: false },
});

export const artifact = (key: string, title: string, text: string | null = "") => ({
  key,
  title,
  format: "markdown" as const,
  size: text?.length ?? 0,
  by: "mona",
  text,
});

/** Pull request `number` of a stack. */
export const layer = (
  number: number,
  title: string,
  changes: Partial<StackEntry> = {},
): StackEntry => ({ number, title, state: "OPEN", isDraft: false, isThis: false, ...changes });

export const stacked = (title: string, changes: Partial<StackedChange> = {}): StackedChange => ({
  title,
  author: "mona",
  state: "OPEN",
  isDraft: false,
  description: "",
  files: [],
  hasMoreFiles: false,
  ...changes,
});

interface Said extends Partial<Talk> {
  commits?: readonly string[];
  artifacts?: readonly (ArtifactEntry & { text: string | null })[];
  stack?: readonly StackEntry[];
  /** What the others of the stack are, by number. */
  stacked?: Readonly<Record<number, StackedChange>>;
}

/** A change `mona` opened, of which this is said. */
export const aboutOf = (said: Said = {}): AboutChange => ({
  talk: async () => ({
    remarks: said.remarks ?? [],
    threads: said.threads ?? [],
    isPartial: said.isPartial ?? false,
    base: said.base ?? "",
    head: said.head ?? "",
  }),
  commits: async () => ({
    commits: (said.commits ?? []).map((message, index) => ({
      oid: String(index + 1)
        .repeat(40)
        .slice(0, 40),
      by: "Mona",
      message,
    })),
    hasMore: false,
  }),
  ...(said.artifacts === undefined
    ? {}
    : {
        artifacts: {
          list: async () => ({ artifacts: said.artifacts ?? [], hasMore: false }),
          read: async (key) => said.artifacts?.find((one) => one.key === key) ?? null,
        },
      }),
  ...(said.stack === undefined
    ? {}
    : {
        stack: {
          list: async () => ({ entries: said.stack ?? [], hasMore: false }),
          read: async (number) => said.stacked?.[number] ?? null,
        },
      }),
});

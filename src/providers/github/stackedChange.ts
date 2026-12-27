// GitHub's wire shapes for another pull request of a stack and its files, validated and mapped to
// the provider's neutral ones.
import type { FileStatus } from "@purr/api-types";
import { z } from "zod";

import type { StackedChange, StackedFile } from "../operations.ts";

const wirePull = z.object({
  title: z.string(),
  body: z.string().nullish(),
  state: z.enum(["open", "closed"]),
  merged: z.boolean().nullish(),
  draft: z.boolean().nullish(),
  user: z.object({ login: z.string() }).nullish(),
});

const wireFile = z.object({
  filename: z.string(),
  previous_filename: z.string().nullish(),
  status: z.string(),
  additions: z.number(),
  deletions: z.number(),
  patch: z.string().nullish(),
});

// oxlint-disable-next-line purr/no-adhoc-state -- constant: GitHub's words for purr's
const STATUSES: ReadonlyMap<string, FileStatus> = new Map([
  ["added", "added"],
  ["removed", "removed"],
  ["renamed", "renamed"],
  ["copied", "copied"],
]);

/** The pull request `raw` is; throws when that is not the shape GitHub documents. */
export const mapStackedPull = (raw: unknown): Omit<StackedChange, "files" | "hasMoreFiles"> => {
  const { title, body, state, merged, draft, user } = wirePull.parse(raw);
  return {
    title,
    author: user?.login ?? null,
    state: merged === true ? "MERGED" : state === "open" ? "OPEN" : "CLOSED",
    isDraft: draft === true,
    description: body ?? "",
  };
};

/** The files of one page; throws as `mapStackedPull` does. */
export const mapStackedFiles = (raw: unknown): StackedFile[] =>
  z
    .array(wireFile)
    .parse(raw)
    .map(({ filename, previous_filename: previous, status, additions, deletions, patch }) => ({
      path: filename,
      oldPath: previous ?? filename,
      // `changed` and `unchanged` are a mode that is another, at most.
      status: STATUSES.get(status) ?? "modified",
      additions,
      deletions,
      patch: patch ?? null,
    }));

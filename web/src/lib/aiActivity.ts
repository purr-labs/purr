// What a model looked at, in words for the reader.
import type { AiActivity } from "./aiTranscript.ts";

/** What purr's tools do; an agent's own tools say it themselves. */
const DONE = new Map<string, (label: string) => string>([
  ["read_file", (path) => `Read ${path}`],
  ["grep", (pattern) => `Searched for ${pattern}`],
  ["list_dir", (path) => `Listed ${path === "" ? "the repository's root" : path}`],
  ["read_diff", (path) => `Read the diff of ${path}`],
  ["changed_files", (path) => `Listed the changed files${path && ` in ${path}`}`],
  ["read_comments", () => "Read the comments"],
  ["read_review_threads", (path) => `Read the review comments${path && ` on ${path}`}`],
  ["read_commits", () => "Read the commit messages"],
  [
    "read_stacked_pr",
    (label) => (label === "" ? "Listed the stack" : `Read ${label} of the stack`),
  ],
  // Which pieces it asked for says nothing to the reader, and it can get fewer.
  ["read_pieces", () => "Read more of the diff"],
  ["list_unplaced", () => "Checked which changes have no stop yet"],
  ["read_artifact", (title) => (title === "" ? "Listed the artifacts" : `Read “${title}”`)],
]);

export const activityText = ({ tool, label }: AiActivity): string =>
  DONE.get(tool)?.(label) ?? (label === "" ? tool : label);

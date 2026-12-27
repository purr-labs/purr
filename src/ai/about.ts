// What is said of a change outside its code: comments, reviews, commit messages, artifacts, and the
// pull requests it is stacked with. A feature is given a part of it up front (`overview.ts`), and
// its model reads the rest with tools (`tools/about.ts`). The server says where it comes from; nothing here names a provider.
import type { ArtifactFormat, PrGithubState } from "@purr/api-types";
import { threadAnchor, type ThreadAnchor } from "@purr/scope";

import type { SharedReview, SharedReviewThread } from "../prLayers.ts";
import type { StackedChange } from "../providers/operations.ts";

/** A text and whose it is: `author` is who opened the change. */
export interface Remark {
  by: string | undefined;
  part: "author" | "reviewer" | "bot";
  at: string;
  text: string;
  /** What a submitted review concluded; missing for a comment. */
  verdict?: string;
}

/** A conversation on the code of the change. */
export interface TalkThread {
  /** The file's name in the change's head. */
  path: string;
  /** The lines it was written on. Null for one on the whole file, and where that is not known. */
  anchor: ThreadAnchor | null;
  isWholeFile: boolean;
  isResolved: boolean;
  isOutdated: boolean;
  /** The diff it was written on, down to its line; empty when that is not known. */
  hunk: string;
  remarks: readonly Remark[];
  /** Whether it has more than `remarks`. */
  isCut: boolean;
}

/** Only what everyone who can see the change can: never what the reader has not sent. */
export interface Talk {
  /** Top-level comments and the texts of submitted reviews, oldest first. */
  remarks: readonly Remark[];
  threads: readonly TalkThread[];
  /** Whether some of `remarks` could not be read. */
  isPartial: boolean;
  /** The versions the change goes between as it is now. */
  base: string;
  head: string;
}

export interface CommitText {
  oid: string;
  by: string;
  message: string;
}

export interface ArtifactEntry {
  key: string;
  title: string;
  format: ArtifactFormat;
  /** Bytes. */
  size: number;
  by: string | undefined;
}

/** A pull request of the stack the change is in. */
export interface StackEntry {
  number: number;
  title: string;
  state: PrGithubState;
  isDraft: boolean;
  /** Whether it is the change itself. */
  isThis: boolean;
}

/**
 * Reads what is said of one change, as it is said at the time. It outlives the request that made
 * it: its conversation asks it nothing once its owner is gone.
 */
export interface AboutChange {
  talk: () => Promise<Talk>;
  /** The change's commits, oldest first. */
  commits: (signal: AbortSignal) => Promise<{ commits: readonly CommitText[]; hasMore: boolean }>;
  /** Missing where the provider has none. */
  artifacts?: {
    /** Each one's newest version. */
    list: () => Promise<{ artifacts: readonly ArtifactEntry[]; hasMore: boolean }>;
    /** Null when it is not there any more; `text` is null for one that cannot be read as text. */
    read: (key: string) => Promise<(ArtifactEntry & { text: string | null }) | null>;
  };
  /** Missing where the provider has none. */
  stack?: {
    /** From the bottom up; none when the change is in no stack. */
    list: () => Promise<{ entries: readonly StackEntry[]; hasMore: boolean }>;
    /** Another one of it, by its number; null when there is none by that number in it. */
    read: (number: number, signal: AbortSignal) => Promise<StackedChange | null>;
  };
}

/** `review` as it is said to a model about a change `author` opened, from `base` to `head`. */
export const talkOf = (
  review: Pick<SharedReview, "conversation" | "threads" | "timeline" | "timelineError">,
  change: {
    author: string | undefined;
    base: string;
    head: string;
    /** Whether a commit is one of the change's own. */
    isRev: (rev: string) => boolean;
  },
): Talk => {
  /**
   * Whether its lines may be those of a push purr has not seen: by the versions it knows, they
   * would be other lines. A page moves such a thread once it knows better; a model asks once.
   */
  const isElsewhere = ({ isOutdated, commit }: SharedReviewThread): boolean =>
    !isOutdated && typeof commit === "string" && !change.isRev(commit);
  const remark = (
    by: string | undefined,
    isBot: boolean | undefined,
    at: string,
    text: string,
  ): Remark => {
    const isAuthor = by !== undefined && by === change.author;
    return { by, part: isAuthor ? "author" : isBot === true ? "bot" : "reviewer", at, text };
  };
  const comments = review.conversation.map(({ author, authorIsBot, createdAt, body }) =>
    remark(author, authorIsBot, createdAt, body),
  );
  const reviews = review.timeline.flatMap((event) =>
    event.type === "review" && event.body.trim() !== ""
      ? [
          {
            ...remark(event.actor, event.actorIsBot, event.at, event.body),
            verdict: event.state.toLowerCase().replaceAll("_", " "),
          },
        ]
      : [],
  );
  return {
    base: change.base,
    head: change.head,
    isPartial: review.timelineError !== undefined,
    remarks: [...comments, ...reviews].toSorted((a, b) => Date.parse(a.at) - Date.parse(b.at)),
    threads: review.threads.map((thread) => ({
      path: thread.path,
      anchor: isElsewhere(thread) ? null : threadAnchor(thread, change, change.isRev),
      isWholeFile: thread.subjectType === "FILE",
      isResolved: thread.isResolved,
      isOutdated: thread.isOutdated,
      hunk: thread.diffHunk,
      remarks: thread.comments.map(({ author, authorIsBot, createdAt, body }) =>
        remark(author, authorIsBot, createdAt, body),
      ),
      isCut: thread.commentsTruncated,
    })),
  };
};

import { useMemo, useState } from "react";
import type { ReviewThreadPayload } from "@purr/api-types";

/**
 * Keeps the thread the user is actively replying to in the rendered list if it
 * disappears from `liveThreads` mid-composition (e.g. the root comment was
 * deleted on GitHub while the user was typing).
 *
 * Keeping the thread mounted ensures the reply `<textarea>` never unmounts
 * unexpectedly and drops focus onto `document.body` (which would turn the
 * user's remaining keystrokes into global keyboard shortcuts). Once the user
 * dismisses the reply box (`activeReplyId` becomes `null` or moves to another
 * thread), the deleted thread disappears cleanly.
 */
export interface ThreadsWithActiveReplyResult {
  threads: readonly ReviewThreadPayload[];
  /** Id of the preserved thread when it is no longer present in `liveThreads`, or `null`. */
  deletedThreadId: string | null;
}

export const useThreadsWithActiveReply = (
  liveThreads: readonly ReviewThreadPayload[],
  activeReplyId: string | null,
): ThreadsWithActiveReplyResult => {
  const [preserved, setPreserved] = useState<ReviewThreadPayload | null>(null);

  const liveMatch =
    activeReplyId !== null
      ? (liveThreads.find((thread) => thread.id === activeReplyId) ?? null)
      : null;

  if (activeReplyId === null) {
    if (preserved !== null) setPreserved(null);
  } else if (liveMatch !== null) {
    if (preserved !== liveMatch) setPreserved(liveMatch);
  } else if (preserved !== null && preserved.id !== activeReplyId) {
    setPreserved(null);
  }

  const missingActive =
    activeReplyId !== null && liveMatch === null && preserved?.id === activeReplyId
      ? preserved
      : null;

  const threads = useMemo(
    () => (missingActive ? [...liveThreads, missingActive] : liveThreads),
    [liveThreads, missingActive],
  );

  return { threads, deletedThreadId: missingActive ? missingActive.id : null };
};

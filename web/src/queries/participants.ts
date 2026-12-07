// Who this PR's own data has confirmed as a person or a GitHub App, derived once at the app's
// root and shared: every rendered comment, CI summary and preview resolves its mentions from
// it with no query observer of its own.

import { createContext, useMemo } from "react";
import { useQuery } from "@tanstack/react-query";
import type { PrLocated } from "@purr/api-types";
import { buildParticipantKinds, type ParticipantKind } from "../lib/mentionLinks.ts";
import { DISABLED_REVIEW_QUERY_OPTIONS, reviewQuery } from "./review.ts";
import { DISABLED_SESSION_QUERY_OPTIONS, sessionQuery } from "./session.ts";
import { useReviewProjection } from "./reviewMutations.ts";

import type { PrTab } from "../lib/prRef.ts";
/** A ref no review is ever cached under, while no PR is open. */
const NO_PR: PrTab = {
  locator: "none",
  repoPath: "",
  repoName: "",
  repoOwner: "",
  number: 0,
};

/**
 * The active PR's confirmed participants (`buildParticipantKinds`): its author from the
 * session, and its threads, conversation and timeline from the review. Provided by
 * `PrRevisionProvider`; `null` outside it.
 */
export const MentionParticipantsContext = createContext<ReadonlyMap<
  string,
  ParticipantKind
> | null>(null);

/**
 * The value `MentionParticipantsContext` provides: the review of `pr` as displayed (its cache
 * under `revision`, with its writes projected) and its session, read through disabled
 * observers (fetching nothing), once for the app.
 */
export const useMentionParticipantsValue = (
  pr: PrLocated | null,
  revision: string | null | undefined,
): ReadonlyMap<string, ParticipantKind> => {
  const reviewOptions = useMemo(
    () => (pr ? { ...reviewQuery(pr, revision), enabled: false } : DISABLED_REVIEW_QUERY_OPTIONS),
    // oxlint-disable-next-line react-hooks/exhaustive-deps -- keyed by the ref's value
    [pr?.locator, revision],
  );
  const sessionOptions = useMemo(
    () => (pr ? { ...sessionQuery(pr, revision), enabled: false } : DISABLED_SESSION_QUERY_OPTIONS),
    // oxlint-disable-next-line react-hooks/exhaustive-deps -- keyed by the ref's value
    [pr?.locator, revision],
  );
  const cached = useQuery(reviewOptions).data;
  // The review as `useReview` displays it: the cached answer with this PR's accepted and
  // pending writes applied, so a participant a write just confirmed counts before (or
  // without) a follow-up read.
  const review = useReviewProjection(pr ?? NO_PR, cached, pr !== null);
  const author = useQuery(sessionOptions).data?.pr;
  const login = author?.author;
  const isBot = author?.authorIsBot;
  const url = author?.authorUrl;
  return useMemo(
    () => buildParticipantKinds(review, { login, isBot, url }),
    [review, login, isBot, url],
  );
};

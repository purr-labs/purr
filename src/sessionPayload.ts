// What a change's session says on the wire, whichever provider serves it: its fields as the client
// reads them, and its checks answer.

import type {
  CommitView,
  PrChecksPayload,
  PrGithubState,
  PrInfo,
  ProviderCapabilities,
  ReviewStatePayload,
  SessionPayload,
  WhitespaceMode,
} from "@purr/api-types";
import type { PolledChecks } from "./poller/types.ts";
import { stateActionsOf } from "./prStateActions.ts";
import type { ChangeReview, ChangeState, HostReviewDecision } from "./providers/operations.ts";
import { createReadCollector, withReadCollector } from "./readCollector.ts";
import * as review from "./review.ts";
import type { Session } from "./review.ts";
import { undoTop } from "./reviewUndo.ts";
import { reviewKey } from "./reviewWrites.ts";
import { knownScopeRevs, resolutionOf, resolvedHeadScope, resolvedScope } from "./scopeResolver.ts";

/** A change's state as the wire spells it. */
export const WIRE_STATES: Readonly<Record<ChangeState, PrGithubState>> = {
  open: "OPEN",
  closed: "CLOSED",
  merged: "MERGED",
};

const WIRE_DECISIONS: Readonly<
  Record<NonNullable<HostReviewDecision>, NonNullable<ReviewStatePayload["githubDecision"]>>
> = {
  approved: "APPROVED",
  "changes-requested": "CHANGES_REQUESTED",
  "review-required": "REVIEW_REQUIRED",
};

/** A change's review state as the wire spells it, the host's decision in its wire field. */
export const wireReview = ({
  decision,
  hostDecision,
  ...rest
}: ChangeReview): ReviewStatePayload => ({
  decision,
  githubDecision: hostDecision === null ? null : WIRE_DECISIONS[hostDecision],
  ...rest,
});

/** The subset of `Session.pr` the client reads. */
export const prInfo = (session: Session): PrInfo => ({
  number: session.pr.number,
  title: session.pr.title,
  body: session.pr.body,
  url: session.pr.url,
  author: session.pr.author?.login,
  // The author's kind whenever it is known (a person's `false` too, so a person whose login
  // matches a catalog App keeps a personal link); omitted while unknown (a legacy stored
  // author without it), and `authorUrl` only for a bot the provider gave one for.
  ...(typeof session.pr.author?.isBot === "boolean"
    ? { authorIsBot: session.pr.author.isBot }
    : {}),
  ...(session.pr.author?.isBot && session.pr.author.url !== undefined
    ? { authorUrl: session.pr.author.url }
    : {}),
  baseRefName: session.pr.baseBranch,
  headRefName: session.pr.headBranch,
  isDraft: session.pr.draft ?? false,
  ...(session.pr.viewerCanUpdate === undefined
    ? {}
    : { viewerCanUpdate: session.pr.viewerCanUpdate }),
  state: WIRE_STATES[session.pr.state],
  additions: session.pr.additions,
  deletions: session.pr.deletions,
  // Seeds the header's chip/pill with what the session build already read; the poller's own
  // `GET checks` (below) refreshes it afterward on its 60s tick.
  checks: session.pr.checks,
  review: wireReview(session.pr.review),
  lifecycle: session.pr.lifecycle,
  assignees: session.pr.assignees,
});

export const sessionPayloadOf = async (
  session: Session,
  commitViewsFn: (mode: WhitespaceMode) => Promise<CommitView[]>,
  mode: WhitespaceMode,
): Promise<
  Omit<SessionPayload, "stamp" | "ref" | "capabilities" | "connection" | "statusPolled">
> => {
  const collector = createReadCollector();
  return withReadCollector(collector, async () => {
    const commits = await commitViewsFn(mode);
    const headFiles = await review.headView(session, mode);
    const summary = await review.summary(session, mode);
    const churn = await review.churnBreakdown(session);
    const headIdentity = resolutionOf(resolvedHeadScope(session));
    const commitIdentities: Record<string, string> = {};
    for (const c of commits) {
      commitIdentities[c.oid] = resolutionOf(
        await resolvedScope(session, { kind: "commit", oid: c.oid }),
      );
    }
    const complete = !collector.incomplete;
    const top = undoTop(reviewKey(session));
    return {
      snapshotId: session.snapshotId,
      repo: session.repo,
      base: session.base,
      head: session.head,
      pr: prInfo(session),
      commits,
      commitsLoading: session.commitsPaging === "loading",
      commitsTotal: session.pr.totalCommits ?? commits.length,
      headFiles,
      summary,
      churn,
      sinceRevs: [...knownScopeRevs(session)],
      // `undefined` (never successfully looked up) reads the same to the client as
      // "no prior review": the scope simply isn't offered.
      lastReview: session.lastReview ?? null,
      // Same lookup, same `undefined`-reads-as-null convention: the reviewer
      // pill falls back to its viewer-less wording.
      viewerLogin: session.viewerLogin ?? null,
      // A session built by hand (a test double) carries no snapshot; read that as
      // an unmanaged, complete clone — the state that offers no download action
      // and annotates nothing.
      clone: session.clone ?? { managed: false, history: "full" },
      identities: { head: headIdentity, commits: commitIdentities },
      complete,
      undoTop: top,
      mode,
    };
  });
};

/**
 * A checks answer for `session`: the observation `checks`, with the state changes the viewer
 * may make from the state it observed (`stateActionsOf`), as the change is served
 * (`capabilities`).
 */
export const checksAnswer = (
  session: Session,
  checks: PolledChecks,
  capabilities: ProviderCapabilities,
): PrChecksPayload => ({
  ...checks,
  stateActions: stateActionsOf(
    {
      state: checks.prState ?? WIRE_STATES[session.pr.state],
      isDraft: checks.isDraft ?? session.pr.draft ?? false,
      viewerCanUpdate: session.pr.viewerCanUpdate,
    },
    capabilities,
  ),
});

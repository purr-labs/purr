import { useMemo, type ReactNode } from "react";
import { useQuery } from "@tanstack/react-query";
import type { PrActivityPayload, PrRefPayload } from "@purr/api-types";

import type { LastSeenMark } from "../lib/activity.ts";
import { stackChipLabel } from "../lib/stackLayers.ts";
import { buildTabCard, truncateBranchHead } from "../lib/tabCard.ts";
import { checksQuery } from "../queries/checks.ts";
import { useChecksProjection } from "../queries/checksMutations.ts";
import { useReviewProjection } from "../queries/reviewMutations.ts";
import { reviewQuery, sessionQuery } from "../queries.ts";
import { prTabKey, useUi } from "../store.ts";
import { ReviewPillPartsView, StatusLineView } from "./statusIcons.tsx";

export interface TabCardProps {
  tab: PrRefPayload;
  activity?: PrActivityPayload;
  mark?: LastSeenMark;
  viewerLogin: string | null;
  active: boolean;
}

/**
 * The PR tab tooltip's at-a-glance card (design doc, tab-tooltip-card
 * layer): title, identity, size/progress, verdict+court, checks+threads,
 * last activity, unseen-activity lines (the old `TabTooltipContent`,
 * merged in — never a second tooltip), and the "open to load"/staleness
 * footer lines. `buildTabCard` (`lib/tabCard.ts`) is the pure model; this
 * component only does the (cache-only) reads and renders its lines,
 * dropping any slot the model left `undefined`.
 */
export const TabCard = ({ tab, activity, mark, viewerLogin, active }: TabCardProps): ReactNode => {
  const progressMode = useUi((state) => state.progressMode);
  // The tab's persisted identity snapshot — the one source that exists for a
  // RESTORED tab with no session and no live activity, and the reason this card
  // never has to say "open to load details" any more. A store read, not a
  // query: it was restored synchronously at boot (design §4.3).
  const identity = useUi((state) => state.identities[prTabKey(tab)]);
  // Disabled observers: none of these three initiates a fetch. They read
  // whatever `useSession`/`useReview`/`useChecks` already put in the cache
  // while this tab was actually active. The `Tooltip`
  // primitive mounts `content` only while open, so these only run while the
  // card is on screen; there is no fetch here of any kind, not even the cheap
  // non-`gh` `checks` route (a hover must never be what starts a clone).
  const sessionQueryOpts = useMemo(() => ({ ...sessionQuery(tab), enabled: false }), [tab]);
  const sessionRead = useQuery(sessionQueryOpts);
  const reviewQueryOpts = useMemo(() => ({ ...reviewQuery(tab), enabled: false }), [tab]);
  const reviewRead = useQuery(reviewQueryOpts);
  const checksQueryOpts = useMemo(() => ({ ...checksQuery(tab), enabled: false }), [tab]);
  const checksRead = useQuery(checksQueryOpts);
  const review = useReviewProjection(tab, reviewRead.data);
  const checks = useChecksProjection(tab, checksRead.data);

  const model = buildTabCard({
    ref: tab,
    activity,
    mark,
    identity,
    session: sessionRead.data,
    sessionAt: sessionRead.dataUpdatedAt,
    sessionErrored: sessionRead.isError,
    review,
    reviewAt: reviewRead.dataUpdatedAt,
    checks,
    checksAt: checksRead.dataUpdatedAt,
    viewerLogin,
    active,
    now: Date.now(),
  });

  const verdictCourt = model.verdict || model.court;
  const hasChecksThreads = model.checks !== undefined || model.threads !== undefined;
  // The card is non-interactive but its own contents are still a live
  // TOOLTIP — a native `title` on a span inside it stacked the browser's
  // OWN tooltip on top of ours the moment the pointer rested there. A
  // truncated head name instead hides its truncated visible text from
  // assistive tech and exposes the full pair through a `.visually-hidden`
  // span — sighted users get the visible (possibly truncated) form, AT
  // gets the full one, same split `Spinner.tsx`'s `BusyAnnouncer` already
  // uses that class for.
  const branches = model.identity.branches;
  const truncatedHead = branches ? truncateBranchHead(branches.head) : null;
  const headTruncated = branches !== undefined && truncatedHead !== branches.head;

  let progressText = "";
  if (model.size?.summary && model.size.summary.total > 0) {
    if (progressMode === "size-excl-generated") {
      const { total, reviewed } = model.size.summary.sizeExcludingGenerated;
      const isComplete = total > 0 && reviewed === total;
      progressText = `${isComplete ? 100 : Math.floor(total ? (reviewed / total) * 100 : 0)}% reviewed (no gen)`;
    } else if (progressMode === "size") {
      const { total, reviewed } = model.size.summary.size;
      const isComplete = total > 0 && reviewed === total;
      progressText = `${isComplete ? 100 : Math.floor(total ? (reviewed / total) * 100 : 0)}% reviewed`;
    } else {
      progressText = `${model.size.summary.reviewed} / ${model.size.summary.total} reviewed`;
    }
  }

  return (
    <span className="pr-tab-card">
      {model.title && <span className="pr-tab-card-title">{model.title}</span>}
      <span className={`pr-tab-card-line${model.title ? "" : " pr-tab-card-identity-lead"}`}>
        <span className="pr-tab-card-ref">{model.identity.ref}</span>
        {model.identity.chip && (
          <span
            className={`chip pr-state-chip pr-state-${model.identity.chip.kind} pr-tab-card-chip`}
          >
            {model.identity.chip.label}
          </span>
        )}
        {model.stack && (
          <span className="chip stack-chip pr-tab-card-chip">{stackChipLabel(model.stack)}</span>
        )}
        {model.identity.author && <span> {model.identity.author}</span>}
        {branches &&
          (headTruncated ? (
            <span>
              {" "}
              <span aria-hidden="true">
                {truncatedHead} → {branches.base}
              </span>
              <span className="visually-hidden">
                {branches.head} → {branches.base}
              </span>
            </span>
          ) : (
            <span>
              {" "}
              {truncatedHead} → {branches.base}
            </span>
          ))}
      </span>
      {model.size && (
        <span className="pr-tab-card-line">
          <span className="pr-tab-card-add">+{model.size.additions}</span>{" "}
          <span className="pr-tab-card-del">−{model.size.deletions}</span>
          {` · ${model.size.files} file${model.size.files === 1 ? "" : "s"}`}
          {progressText && (
            <span>
              {" · "}
              {progressText}
            </span>
          )}
        </span>
      )}
      {verdictCourt && (
        <span className="pr-tab-card-line">
          {model.verdict && (
            <span
              className={
                model.verdict.stale ? "reviewer-pill-stale pr-tab-card-verdict" : undefined
              }
            >
              <ReviewPillPartsView parts={model.verdict.parts} />
            </span>
          )}
          {model.verdict && model.court && " · "}
          {model.court}
        </span>
      )}
      {hasChecksThreads && (
        <span className="pr-tab-card-line">
          {model.checks && <StatusLineView line={model.checks} />}
          {model.checks && model.threads && " · "}
          {model.threads}
        </span>
      )}
      {model.activity && <span className="pr-tab-card-line">{model.activity}</span>}
      {model.loadError && (
        <span className="pr-tab-card-line pr-tab-card-muted">{model.loadError}</span>
      )}
      {model.unseen.length > 0 && (
        <>
          <span className="pr-tab-card-rule" aria-hidden="true" />
          {model.unseen.map((line, index) => (
            // A fixed, ordered snapshot of this render's unseen lines — no
            // stable id exists (or is needed) for one, same convention the
            // deleted `TabTooltipContent` used.
            // oxlint-disable-next-line no-array-index-key -- see above
            <span key={index} className="pr-tab-card-line">
              <StatusLineView line={line} />
            </span>
          ))}
          {model.more > 0 && (
            <span className="pr-tab-card-line pr-tab-card-muted">+{model.more} more</span>
          )}
        </>
      )}
      {/* ONE footer string for every tier (tab-identity design §7). The old
          "open to refresh" suffix is gone: the card is non-interactive and
          clicking the TAB is the refresh, so the phrase only ever restated
          that. */}
      {model.staleAs && (
        <span className="pr-tab-card-line pr-tab-card-muted">as of {model.staleAs}</span>
      )}
    </span>
  );
};

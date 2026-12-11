import { useMemo, type ReactNode } from "react";
import { useQuery } from "@tanstack/react-query";
import type { PrActivityPayload } from "@purr/api-types";
import { css, cva } from "styled-system/css";
import { visuallyHidden } from "styled-system/patterns";

import type { LastSeenMark } from "../lib/activity.ts";
import { stackChipLabel } from "../lib/stackLayers.ts";
import { buildTabCard, truncateBranchHead } from "../lib/tabCard.ts";
import { usePrRevisions } from "../queries/acting.ts";
import { checksQuery } from "../queries/checks.ts";
import { useChecksProjection } from "../queries/checksMutations.ts";
import { useReviewProjection } from "../queries/reviewMutations.ts";
import { reviewQuery, sessionQuery } from "../queries.ts";
import { useUi } from "../store.ts";
import { ReviewPillPartsView, StatusLineView } from "./statusIcons.tsx";

import type { PrTab } from "../lib/prRef.ts";
const cardClass = css({
  display: "flex",
  flexDirection: "column",
  gap: "1.5",
});

const titleClass = css({
  lineClamp: "[2]",
  fontWeight: "semibold",
  whiteSpace: "normal",
});

const lineRecipe = cva({
  base: {
    whiteSpace: "nowrap",
    overflow: "hidden",
    textOverflow: "ellipsis",
  },
  variants: {
    lead: {
      true: {
        fontFamily: "mono",
        fontWeight: "semibold",
      },
      false: {},
    },
    muted: {
      true: {
        color: "text.muted",
      },
      false: {},
    },
  },
  defaultVariants: {
    lead: false,
    muted: false,
  },
});

const refClass = css({
  fontFamily: "mono",
});

const chipGapWrapClass = css({
  display: "inline-block",
  paddingInlineStart: "3",
});

const cardChipRecipe = cva({
  base: {
    fontFamily: "[inherit]",
    fontSize: "xs",
    display: "inline-flex",
    alignItems: "center",
    gap: "2",
    height: "[18px]",
    border: "none",
    borderRadius: "full",
    paddingBlock: "0",
    paddingInline: "2.5",
    whiteSpace: "nowrap",
    boxSizing: "border-box",
  },
  variants: {
    kind: {
      open: {
        fontWeight: "medium",
        background: "[color-mix(in srgb, {colors.green} 16%, transparent)]",
        color: "green",
      },
      merged: {
        fontWeight: "medium",
        background: "[color-mix(in srgb, {colors.purple} 16%, transparent)]",
        color: "purple",
      },
      closed: {
        fontWeight: "medium",
        background: "[color-mix(in srgb, {colors.red} 16%, transparent)]",
        color: "red",
      },
      draft: {
        fontWeight: "medium",
        background: "control.bg",
        color: "text.muted",
      },
      stack: {
        font: "[inherit]",
        background: "control.bg",
        color: "text.muted",
      },
    },
  },
});

const addClass = css({
  color: "green",
});

const delClass = css({
  color: "red",
});

const staleVerdictClass = css({
  borderWidth: "1px",
  borderStyle: "dashed",
  borderColor: "yellow",
  paddingBlock: "0",
  paddingInline: "1",
});

const ruleWrapClass = css({
  display: "block",
  paddingBlock: "1.5",
});

const ruleClass = css({
  display: "block",
  height: "[1px]",
  background: "border",
});

const chipKindOf = (kind: string): "open" | "merged" | "closed" | "draft" => {
  if (kind === "merged" || kind === "closed" || kind === "draft") return kind;
  return "open";
};

export interface TabCardProps {
  tab: PrTab;
  activity?: PrActivityPayload;
  mark?: LastSeenMark;
  /** The strip's login (`useStripViewerLogin`): the review pill's "you". */
  viewerLogin: string | null;
  /** The strip's set (`useYou` of `viewerLogin`): the court and the activity dot. */
  you: readonly string[];
  active: boolean;
  /** The login the tab acts as, named only with two or more identities. */
  actingLogin?: string | null;
  /** That identity's optional user-configured label. */
  actingLabel?: string | null;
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
export const TabCard = ({
  tab,
  activity,
  mark,
  viewerLogin,
  you,
  active,
  actingLogin,
  actingLabel,
}: TabCardProps): ReactNode => {
  const progressMode = useUi((state) => state.progressMode);
  // The tab's persisted identity snapshot — the one source that exists for a
  // RESTORED tab with no session and no live activity, and the reason this card
  // never has to say "open to load details" any more. A store read, not a
  // query: it was restored synchronously at boot (design §4.3).
  const identity = useUi((state) => state.identities[tab.locator]);
  // Disabled observers: none of these three initiates a fetch. They read
  // whatever `useSession`/`useReview`/`useChecks` already put in the cache
  // while this tab was actually active. The `Tooltip`
  // primitive mounts `content` only while open, so these only run while the
  // card is on screen; there is no fetch here of any kind, not even the cheap
  // non-`gh` `checks` route (a hover must never be what starts a clone).
  // Keyed by the tab's own revision, re-keyed when it changes; read from the
  // cache only, so a hover never asks the server for a tab's identity either.
  const tabs = useMemo(() => [tab], [tab]);
  const revision = usePrRevisions(tabs);
  const sessionQueryOpts = useMemo(
    () => ({ ...sessionQuery(tab), enabled: false }),
    [tab, revision],
  );
  const sessionRead = useQuery(sessionQueryOpts);
  const reviewQueryOpts = useMemo(() => ({ ...reviewQuery(tab), enabled: false }), [tab, revision]);
  const reviewRead = useQuery(reviewQueryOpts);
  const checksQueryOpts = useMemo(() => ({ ...checksQuery(tab), enabled: false }), [tab, revision]);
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
    you,
    active,
    now: Date.now(),
  });

  const verdictCourt = model.verdict || model.court;
  const hasChecksThreads = model.checks !== undefined || model.threads !== undefined;
  // The card is non-interactive but its own contents are still a live
  // TOOLTIP — a native `title` on a span inside it stacked the browser's
  // OWN tooltip on top of ours the moment the pointer rested there. A
  // truncated head name instead hides its truncated visible text from
  // assistive tech and exposes the full pair through a visually-hidden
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
    <span data-tab-card="" className={cardClass}>
      {model.title && <span className={titleClass}>{model.title}</span>}
      <span className={lineRecipe({ lead: !model.title })}>
        <span className={refClass}>{model.identity.ref}</span>
        {model.identity.chip && (
          <span className={chipGapWrapClass}>
            <span className={cardChipRecipe({ kind: chipKindOf(model.identity.chip.kind) })}>
              {model.identity.chip.label}
            </span>
          </span>
        )}
        {model.stack && (
          <span className={chipGapWrapClass}>
            <span className={cardChipRecipe({ kind: "stack" })}>{stackChipLabel(model.stack)}</span>
          </span>
        )}
        {model.identity.author && <span> {model.identity.author}</span>}
        {branches &&
          (headTruncated ? (
            <span>
              {" "}
              <span aria-hidden="true">
                {truncatedHead} → {branches.base}
              </span>
              <span className={visuallyHidden()}>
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
      {actingLogin ? (
        <span className={lineRecipe()}>
          as {actingLabel ? `${actingLabel} (@${actingLogin})` : `@${actingLogin}`}
        </span>
      ) : null}
      {model.size && (
        <span className={lineRecipe()}>
          <span className={addClass}>+{model.size.additions}</span>{" "}
          <span className={delClass}>−{model.size.deletions}</span>
          {model.size.files !== undefined &&
            ` · ${model.size.files} file${model.size.files === 1 ? "" : "s"}`}
          {progressText && (
            <span>
              {" · "}
              {progressText}
            </span>
          )}
        </span>
      )}
      {verdictCourt && (
        <span className={lineRecipe()}>
          {model.verdict && (
            <span className={model.verdict.stale ? staleVerdictClass : undefined}>
              <ReviewPillPartsView parts={model.verdict.parts} />
            </span>
          )}
          {model.verdict && model.court && " · "}
          {model.court}
        </span>
      )}
      {hasChecksThreads && (
        <span className={lineRecipe()}>
          {model.checks && <StatusLineView line={model.checks} />}
          {model.checks && model.threads && " · "}
          {model.threads}
        </span>
      )}
      {model.activity && <span className={lineRecipe()}>{model.activity}</span>}
      {model.loadError && <span className={lineRecipe({ muted: true })}>{model.loadError}</span>}
      {model.unseen.length > 0 && (
        <>
          <span className={ruleWrapClass} aria-hidden="true">
            <span className={ruleClass} />
          </span>
          {model.unseen.map((line, index) => (
            // A fixed, ordered snapshot of this render's unseen lines — no
            // stable id exists (or is needed) for one, same convention the
            // deleted `TabTooltipContent` used.
            // oxlint-disable-next-line no-array-index-key -- see above
            <span key={index} className={lineRecipe()}>
              <StatusLineView line={line} />
            </span>
          ))}
          {model.more > 0 && (
            <span className={lineRecipe({ muted: true })}>+{model.more} more</span>
          )}
        </>
      )}
      {/* ONE footer string for every tier (tab-identity design §7). The old
          "open to refresh" suffix is gone: the card is non-interactive and
          clicking the TAB is the refresh, so the phrase only ever restated
          that. */}
      {model.staleAs && <span className={lineRecipe({ muted: true })}>as of {model.staleAs}</span>}
    </span>
  );
};

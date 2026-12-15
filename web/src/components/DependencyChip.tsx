// Dependency insight chips and popover cards (spec §4.1/§4.2).
//
// A dependency added or changed in a manifest/lockfile renders a chip
// on its line in the diff (RIGHT side). Hovering or focusing the chip displays
// a hovercard with key dependency facts: version provenance, deprecation, license,
// install scripts, weekly downloads, GitHub repository stars/scorecard, and
// known security advisories.

import { useId, type ReactNode } from "react";
import { Copy } from "lucide-react";
import type { DependencyChangeItem, DependencyInsightPayload } from "@purr/api-types";
import { css, cva, sva } from "styled-system/css";
import { copyToClipboard } from "../lib/clipboard.ts";
import {
  chipSignal,
  chipText,
  eolStatusText,
  formatCompactCount,
} from "../lib/dependencySignal.ts";
import { exactTime, relativeTime } from "../lib/time.ts";
import { retryDependencyInsight, useDependencyInsight } from "../queries.ts";
import { useDependencyScreenFor } from "./FileAnnotations.tsx";
import { useUi } from "../store.ts";
import { Badge } from "@/ui";
import { Button } from "../ui/Button/Button.tsx";
import { HoverSurface, useHoverIntent } from "./Hovercard.tsx";
import { Tooltip } from "./Tooltip.tsx";

const depChipRecipe = cva({
  base: {
    fontFamily: "[inherit]",
    fontSize: "small",
    display: "inline-flex",
    alignItems: "center",
    gap: "2",
    height: "[18px]",
    background: "control.bg",
    borderWidth: "1px",
    borderStyle: "solid",
    borderColor: "transparent",
    borderRadius: "full",
    paddingBlock: "0",
    paddingInline: "3.5",
    whiteSpace: "nowrap",
    boxSizing: "border-box",
    cursor: "pointer",
  },
  variants: {
    level: {
      alert: { color: "red", borderColor: "red" },
      caution: { color: "yellow", borderColor: "yellow" },
      good: { color: "green", borderColor: "green" },
      fact: { color: "text.muted" },
    },
  },
});

const depSignalRecipe = sva({
  slots: ["root", "text", "detail"],
  base: {
    root: {
      display: "flex",
      flexDirection: "column",
      gap: "1",
      paddingBlock: "2",
      paddingInline: "3",
      borderRadius: "sm",
    },
    text: {
      fontWeight: "semibold",
    },
    detail: {
      fontSize: "small",
      opacity: "[0.85]",
    },
  },
  variants: {
    level: {
      alert: {
        root: {
          background: "[color-mix(in srgb, {colors.red} 14%, {colors.bg.raised})]",
          color: "red",
        },
      },
      caution: {
        root: {
          background: "[color-mix(in srgb, {colors.yellow} 14%, {colors.bg.raised})]",
          color: "yellow",
        },
      },
      good: {
        root: {
          background: "[color-mix(in srgb, {colors.green} 14%, {colors.bg.raised})]",
          color: "green",
        },
      },
      fact: {
        root: {
          background: "control.bg",
          color: "text.muted",
        },
      },
    },
  },
});

const depCardRecipe = sva({
  slots: [
    "card",
    "header",
    "titleRow",
    "name",
    "version",
    "mutedCaption",
    "signals",
    "noMatchingVersion",
    "facts",
    "factLabel",
    "factValue",
    "copyDigestBtn",
    "section",
    "sectionHeading",
    "eolRow",
    "eolLabel",
    "eolStatus",
    "notScannedNote",
    "advisory",
    "advisoryHeader",
    "advisorySummary",
    "advisoryFixed",
    "advisoryNew",
    "upgradeHint",
    "severityBadge",
    "unavailableSection",
    "footer",
  ],
  base: {
    card: {
      display: "flex",
      flexDirection: "column",
      gap: "4",
      fontSize: "caption",
      color: "text",
    },
    header: {
      display: "flex",
      flexDirection: "column",
      gap: "1",
    },
    titleRow: {
      display: "flex",
      alignItems: "baseline",
      gap: "4",
    },
    name: {
      fontWeight: "semibold",
      fontSize: "body",
      color: "text",
    },
    version: {
      fontFamily: "mono",
      fontSize: "caption",
      color: "text.muted",
    },
    mutedCaption: {
      fontSize: "caption",
      color: "text.muted",
    },
    signals: {
      display: "flex",
      flexDirection: "column",
      gap: "2",
    },
    noMatchingVersion: {
      color: "text.muted",
    },
    facts: {
      display: "grid",
      gridTemplateColumns: "[auto 1fr]",
      rowGap: "2",
      columnGap: "5",
      fontSize: "caption",
    },
    factLabel: {
      color: "text.muted",
    },
    factValue: {
      color: "text",
    },
    copyDigestBtn: {
      display: "inline-flex",
      alignItems: "center",
      justifyContent: "center",
      verticalAlign: "middle",
      border: "none",
      background: "transparent",
      color: "inherit",
      cursor: "pointer",
      paddingBlock: "px",
      paddingInline: "1",
      borderRadius: "xs",
      lineHeight: "[1]",
      opacity: "[0.6]",
      "&:hover, &:focus-visible": {
        opacity: "[1]",
        background: "control.bg",
        color: "text",
      },
    },
    section: {
      display: "flex",
      flexDirection: "column",
      gap: "3",
      borderTopWidth: "1px",
      borderTopStyle: "solid",
      borderTopColor: "border",
      paddingTop: "4",
    },
    sectionHeading: {
      fontWeight: "semibold",
      fontSize: "caption",
      color: "text",
    },
    eolRow: {
      display: "flex",
      justifyContent: "space-between",
      alignItems: "baseline",
      fontSize: "caption",
    },
    eolLabel: {
      color: "text",
    },
    eolStatus: {
      color: "yellow",
      fontSize: "small",
    },
    notScannedNote: {
      fontSize: "small",
      color: "text.muted",
      fontStyle: "italic",
    },
    advisory: {
      display: "flex",
      flexDirection: "column",
      gap: "1",
    },
    advisoryHeader: {
      display: "flex",
      alignItems: "center",
      gap: "3",
    },
    advisorySummary: {
      fontSize: "caption",
      color: "text",
    },
    advisoryFixed: {
      fontSize: "small",
      color: "text.muted",
    },
    advisoryNew: {
      fontSize: "small",
      color: "yellow",
      fontWeight: "semibold",
    },
    upgradeHint: {
      fontSize: "caption",
      color: "text.muted",
      paddingBottom: "2",
    },
    severityBadge: {
      fontSize: "small",
      color: "text.muted",
      paddingBlock: "px",
      paddingInline: "2",
      borderRadius: "sm",
      background: "[color-mix(in srgb, {colors.border} 50%, transparent)]",
    },
    unavailableSection: {
      display: "flex",
      alignItems: "center",
      justifyContent: "space-between",
      gap: "4",
      paddingTop: "4",
      borderTopWidth: "1px",
      borderTopStyle: "solid",
      borderTopColor: "border",
      color: "yellow",
      fontSize: "caption",
    },
    footer: {
      display: "flex",
      flexWrap: "wrap",
      gap: "4",
      paddingTop: "4",
      borderTopWidth: "1px",
      borderTopStyle: "solid",
      borderTopColor: "border",
      fontSize: "small",
      "& a": {
        color: "accent",
        textDecoration: "underline",
        "&:hover": {
          color: "text",
        },
      },
    },
  },
});

const depCardClasses = depCardRecipe();

const visuallyHiddenClass = css({
  position: "absolute",
  width: "[1px]",
  height: "[1px]",
  overflow: "hidden",
  clip: "[rect(0 0 0 0)]",
  whiteSpace: "nowrap",
});

const SEVERITY_ORDER: Record<string, number> = {
  CRITICAL: 4,
  HIGH: 3,
  MODERATE: 2,
  LOW: 1,
};

const advisoryBadgeText = (
  severity: "CRITICAL" | "HIGH" | "MODERATE" | "LOW" | null,
  cvssScore: number | null,
): string => {
  if (severity === null) {
    return "Not rated";
  }
  if (cvssScore !== null) {
    return `${severity} ${cvssScore}`;
  }
  return severity;
};

interface DependencyCardProps {
  item: DependencyChangeItem;
  insight?: DependencyInsightPayload;
  onRetry: () => void;
}

const DependencyCard = ({ item, insight, onRetry }: DependencyCardProps): ReactNode => {
  const versionDisplay = insight?.version ?? item.version ?? item.spec;
  let chosenReason = "";
  if (item.versionSource === "lockfile" && item.lockfile) {
    chosenReason = `from ${item.lockfile}`;
  } else if (item.versionSource === "range") {
    chosenReason = `newest matching ${item.spec}`;
  }

  let changeText = "added";
  if (item.change === "changed") {
    const prev = item.previousVersion ?? item.previousSpec ?? "";
    const curr = item.version ?? item.spec;
    changeText = `${prev} → ${curr}`;
  }

  const allSignals = [...item.signals, ...(insight?.signals ?? [])];

  const sortedAdvisories = (insight?.advisories ?? []).toSorted((a, b) => {
    const rankA = a.severity ? (SEVERITY_ORDER[a.severity] ?? 0) : 0;
    const rankB = b.severity ? (SEVERITY_ORDER[b.severity] ?? 0) : 0;
    if (rankA !== rankB) return rankB - rankA;
    const scoreA = a.cvssScore ?? -1;
    const scoreB = b.cvssScore ?? -1;
    if (scoreA !== scoreB) return scoreB - scoreA;
    return a.id.localeCompare(b.id);
  });

  const upgradeHint = insight?.upgradeTo
    ? `Upgrading to ${insight.upgradeTo} or later fixes all of these`
    : "";

  return (
    <div className={depCardClasses.card}>
      <div className={depCardClasses.header}>
        <div className={depCardClasses.titleRow}>
          <span className={depCardClasses.name}>{item.displayName}</span>
          <span className={depCardClasses.version}>{versionDisplay}</span>
          {chosenReason && <span className={depCardClasses.mutedCaption}>({chosenReason})</span>}
          {insight?.sample && (
            <Badge tone="neutral" size="sm" data-dep-sample="">
              Sample
            </Badge>
          )}
        </div>
        <div className={depCardClasses.mutedCaption}>{changeText}</div>
      </div>

      {allSignals.length > 0 && (
        <div className={depCardClasses.signals}>
          {allSignals.map((s, i) => {
            const sigClasses = depSignalRecipe({ level: s.level });
            return (
              <div key={`${s.kind}-${i}`} className={sigClasses.root}>
                <span className={sigClasses.text}>{s.text}</span>
                {s.detail && <span className={sigClasses.detail}>{s.detail}</span>}
              </div>
            );
          })}
        </div>
      )}

      {insight &&
        (insight.noMatchingVersion ? (
          <div className={depCardClasses.noMatchingVersion} data-no-matching-version="">
            No published version matches {item.lookup?.range ?? item.spec}
          </div>
        ) : (
          <div className={depCardClasses.facts}>
            {insight.details.kind === "docker" && (
              <>
                <div className={depCardClasses.factLabel}>Image</div>
                <div className={depCardClasses.factValue}>{item.name}</div>
              </>
            )}
            {insight.details.kind === "npm" &&
              typeof insight.details.weeklyDownloads === "number" && (
                <>
                  <div className={depCardClasses.factLabel}>Weekly downloads</div>
                  <div className={depCardClasses.factValue}>
                    {formatCompactCount(insight.details.weeklyDownloads)}
                  </div>
                </>
              )}
            {insight.details.kind === "npm" &&
              insight.publishedAt &&
              !(
                insight.version !== null &&
                insight.version === insight.latestVersion &&
                Boolean(insight.latestPublishedAt)
              ) && (
                <>
                  <div className={depCardClasses.factLabel}>Version published</div>
                  <div className={depCardClasses.factValue} title={exactTime(insight.publishedAt)}>
                    {insight.version
                      ? `${insight.version} (${relativeTime(insight.publishedAt)})`
                      : relativeTime(insight.publishedAt)}
                  </div>
                </>
              )}
            {insight.details.kind === "npm" &&
              insight.details.rangeMinVersion &&
              insight.details.rangeMinPublishedAt && (
                <>
                  <div className={depCardClasses.factLabel}>Range minimum</div>
                  <div
                    className={depCardClasses.factValue}
                    title={exactTime(insight.details.rangeMinPublishedAt)}
                  >
                    {`${insight.details.rangeMinVersion} (${relativeTime(insight.details.rangeMinPublishedAt)})`}
                  </div>
                </>
              )}
            {insight.details.kind === "docker" && insight.publishedAt && (
              <>
                <div className={depCardClasses.factLabel}>Last rebuilt</div>
                <div className={depCardClasses.factValue} title={exactTime(insight.publishedAt)}>
                  {relativeTime(insight.publishedAt)}
                </div>
              </>
            )}
            {insight.latestVersion && (
              <>
                <div className={depCardClasses.factLabel}>Latest</div>
                <div
                  className={depCardClasses.factValue}
                  title={
                    insight.latestPublishedAt ? exactTime(insight.latestPublishedAt) : undefined
                  }
                >
                  {insight.latestPublishedAt
                    ? `${insight.latestVersion} (${relativeTime(insight.latestPublishedAt)})`
                    : insight.latestVersion}
                </div>
              </>
            )}
            {insight.details.kind === "npm" && insight.details.firstPublishedAt && (
              <>
                <div className={depCardClasses.factLabel}>First published</div>
                <div
                  className={depCardClasses.factValue}
                  title={exactTime(insight.details.firstPublishedAt)}
                >
                  {relativeTime(insight.details.firstPublishedAt)}
                </div>
              </>
            )}
            {insight.license && (
              <>
                <div className={depCardClasses.factLabel}>License</div>
                <div className={depCardClasses.factValue}>{insight.license}</div>
              </>
            )}
            {insight.details.kind === "npm" &&
              (insight.details.installScripts === null ? (
                <>
                  <div className={depCardClasses.factLabel}>Install scripts</div>
                  <div className={depCardClasses.factValue}>Unknown</div>
                </>
              ) : (
                insight.details.installScripts.length > 0 && (
                  <>
                    <div className={depCardClasses.factLabel}>Install scripts</div>
                    <div className={depCardClasses.factValue}>
                      {insight.details.installScripts.join(", ")}
                    </div>
                  </>
                )
              ))}
            {insight.details.kind === "docker" && !insight.details.visible && (
              <>
                <div className={depCardClasses.factLabel}>Visibility</div>
                <div className={depCardClasses.factValue}>Not visible without credentials</div>
              </>
            )}
            {insight.details.kind === "docker" && (
              <>
                {insight.details.visible && (
                  <>
                    <div className={depCardClasses.factLabel}>Registry</div>
                    <div className={depCardClasses.factValue}>{insight.details.registry}</div>
                    {insight.details.official && (
                      <>
                        <div className={depCardClasses.factLabel}>Official</div>
                        <div className={depCardClasses.factValue}>Yes</div>
                      </>
                    )}
                    {typeof insight.details.pulls === "number" && (
                      <>
                        <div className={depCardClasses.factLabel}>Pulls</div>
                        <div className={depCardClasses.factValue}>
                          {formatCompactCount(insight.details.pulls)}
                        </div>
                      </>
                    )}
                    {typeof insight.details.stars === "number" && (
                      <>
                        <div className={depCardClasses.factLabel}>Stars</div>
                        <div className={depCardClasses.factValue}>
                          {formatCompactCount(insight.details.stars)}
                        </div>
                      </>
                    )}
                  </>
                )}
                {insight.details.pinCurrent === false && (
                  <>
                    <div className={depCardClasses.factLabel}>Pin</div>
                    <div className={depCardClasses.factValue}>
                      the tag has moved on since this pin
                    </div>
                  </>
                )}
                {insight.details.pinCurrent === true && (
                  <>
                    <div className={depCardClasses.factLabel}>Pin</div>
                    <div className={depCardClasses.factValue}>Current</div>
                  </>
                )}
                {insight.details.digest &&
                  (() => {
                    const raw = insight.details.digest;
                    const shortDigest = raw.startsWith("sha256:")
                      ? raw.slice("sha256:".length, "sha256:".length + 12)
                      : raw.slice(0, 12);
                    return (
                      <>
                        <div className={depCardClasses.factLabel}>Digest</div>
                        <div className={depCardClasses.factValue}>
                          <span title={raw}>{shortDigest}</span>{" "}
                          <Tooltip content="Copy digest">
                            <button
                              type="button"
                              className={depCardClasses.copyDigestBtn}
                              aria-label="Copy digest"
                              onClick={() => {
                                void copyToClipboard(raw);
                              }}
                            >
                              <Copy size={11} aria-hidden="true" />
                            </button>
                          </Tooltip>
                        </div>
                      </>
                    );
                  })()}
              </>
            )}
            {insight.repo && (
              <>
                <div className={depCardClasses.factLabel}>Repository</div>
                <div className={depCardClasses.factValue}>
                  <a href={insight.repo.url} target="_blank" rel="noreferrer">
                    {insight.repo.url.replace(/^https?:\/\//, "")}
                  </a>
                  {insight.repo.trust === "claimed" && " (unverified claim)"}
                </div>
              </>
            )}
            {typeof insight.repo?.stars === "number" && (
              <>
                <div className={depCardClasses.factLabel}>Stars</div>
                <div className={depCardClasses.factValue}>
                  {formatCompactCount(insight.repo.stars)}
                </div>
              </>
            )}
            {typeof insight.repo?.openIssues === "number" && (
              <>
                <div className={depCardClasses.factLabel}>Open issues</div>
                <div className={depCardClasses.factValue}>{insight.repo.openIssues}</div>
              </>
            )}
            {insight.repo?.scorecard && (
              <>
                <div className={depCardClasses.factLabel}>Scorecard</div>
                <div className={depCardClasses.factValue}>
                  {insight.repo.scorecard.score}/10
                  {typeof insight.repo.scorecard.maintained === "number" &&
                    ` · Maintained ${insight.repo.scorecard.maintained}/10`}
                </div>
              </>
            )}
          </div>
        ))}

      {insight?.endOfLife && insight.endOfLife.length > 0 && (
        <div className={depCardClasses.section}>
          <div className={depCardClasses.sectionHeading}>End of life</div>
          {insight.endOfLife.map((fact) => (
            <div key={`${fact.product}-${fact.cycle}`} className={depCardClasses.eolRow}>
              <span className={depCardClasses.eolLabel}>
                {fact.label} {fact.cycle}
              </span>
              <span className={depCardClasses.eolStatus}>{eolStatusText(fact)}</span>
            </div>
          ))}
        </div>
      )}

      {insight?.details.kind === "docker" && (
        <div className={depCardClasses.notScannedNote}>
          Image vulnerabilities are not listed: that needs an image scan
        </div>
      )}

      {sortedAdvisories.length > 0 && (
        <div className={depCardClasses.section}>
          {upgradeHint && <div className={depCardClasses.upgradeHint}>{upgradeHint}</div>}
          {sortedAdvisories.map((a) => {
            const title = a.aliases.find((al) => al.startsWith("CVE-")) ?? a.id;
            return (
              <div key={a.id} className={depCardClasses.advisory}>
                <div className={depCardClasses.advisoryHeader} data-advisory-header="">
                  {a.url ? (
                    <a href={a.url} target="_blank" rel="noreferrer">
                      {title}
                    </a>
                  ) : (
                    <span>{title}</span>
                  )}
                  <span className={depCardClasses.severityBadge}>
                    {advisoryBadgeText(a.severity, a.cvssScore)}
                  </span>
                  {a.introduced && <span className={depCardClasses.advisoryNew}>new</span>}
                </div>
                <div className={depCardClasses.advisorySummary}>{a.summary}</div>
                {a.fixedIn && (
                  <div className={depCardClasses.advisoryFixed}>Fixed in {a.fixedIn}</div>
                )}
              </div>
            );
          })}
        </div>
      )}

      {insight?.fixedByChange && insight.fixedByChange.length > 0 && (
        <div className={depCardClasses.section}>
          <div className={depCardClasses.sectionHeading}>Fixed by this change</div>
          {insight.fixedByChange.map((a) => (
            <div key={a.id} className={depCardClasses.advisory}>
              <div className={depCardClasses.advisoryHeader} data-advisory-header="">
                {a.url ? (
                  <a href={a.url} target="_blank" rel="noreferrer">
                    {a.id}
                  </a>
                ) : (
                  <span>{a.id}</span>
                )}
                {a.aliases.length > 0 && <span>({a.aliases.join(", ")})</span>}
                {a.severity && <span>· {a.severity}</span>}
              </div>
              <div className={depCardClasses.advisorySummary}>{a.summary}</div>
            </div>
          ))}
        </div>
      )}

      {insight?.unavailable && insight.unavailable.length > 0 && (
        <div className={depCardClasses.unavailableSection}>
          <div>
            {insight.unavailable.map((u) => (
              <div key={u}>{u} unavailable</div>
            ))}
          </div>
          <Button size="sm" onClick={onRetry}>
            Retry
          </Button>
        </div>
      )}

      {insight?.sample ? (
        <div className={depCardClasses.footer} data-dep-footer="">
          <span className={depCardClasses.mutedCaption}>
            Recorded for the demo: a fictional package and advisory, with no public page
          </span>
        </div>
      ) : (
        insight &&
        insight.links.length > 0 && (
          <div className={depCardClasses.footer} data-dep-footer="">
            {insight.links.map((link) => (
              <a key={link.label} href={link.url} target="_blank" rel="noreferrer">
                {link.label}
              </a>
            ))}
          </div>
        )
      )}
    </div>
  );
};

/**
 * Inline chip displaying dependency change summary and signal status,
 * with hovercard revealing detailed dependency facts (spec §4.1/§4.2).
 */
export const DependencyChip = ({ item }: { item: DependencyChangeItem }): ReactNode => {
  const pr = useUi((state) => state.pr);
  const showDependencyInsights = useUi((state) => state.showDependencyInsights);
  const hover = useHoverIntent<DependencyChangeItem>();
  const id = useId();

  const isLockfile = item.origin === "lockfile";
  const screen = useDependencyScreenFor(item);

  const { data: insight } = useDependencyInsight(
    item.lookup,
    item.previousLookup,
    isLockfile ? { enabled: Boolean(hover.open) } : undefined,
  );

  if (!showDependencyInsights) return null;

  const screenSignal =
    screen?.signals.find((s) => s.level === "alert") ??
    item.signals[0] ??
    screen?.signals[0] ??
    null;

  if (isLockfile && !screenSignal) {
    return null;
  }

  // A lockfile chip shows its screen, the view's current answer; a card the
  // reader opened earlier may be older and only fills the hovercard.
  const fromInsight = insight && !isLockfile;
  const now = Date.now();
  const text = fromInsight ? chipText(item, insight, now) : (screenSignal?.text ?? null);
  if (!text) return null;

  const chosenSignal = fromInsight ? chipSignal(item, insight) : screenSignal;
  const level: "alert" | "caution" | "good" | "fact" = chosenSignal?.level ?? "fact";

  const handleRetry = (): void => {
    if (pr && item.lookup) {
      void retryDependencyInsight(pr, item.lookup, item.previousLookup);
    }
  };

  return (
    <>
      <button
        type="button"
        data-dep-chip=""
        data-level={level}
        className={depChipRecipe({ level })}
        aria-describedby={hover.open ? id : undefined}
        onPointerEnter={(e) => hover.scheduleOpen(item, e.currentTarget)}
        onPointerLeave={hover.scheduleClose}
        onFocus={(e) => hover.scheduleOpen(item, e.currentTarget, true)}
        onBlur={hover.scheduleClose}
      >
        <span className={visuallyHiddenClass}>{item.displayName}:</span> {text}
      </button>
      {hover.open && (
        <HoverSurface
          id={id}
          variant="dependency"
          trigger={hover.open.trigger}
          onPointerEnter={hover.cancelClose}
          onPointerLeave={hover.scheduleClose}
        >
          <DependencyCard item={item} insight={insight} onRetry={handleRetry} />
        </HoverSurface>
      )}
    </>
  );
};

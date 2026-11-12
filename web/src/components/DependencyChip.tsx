// Dependency insight chips and popover cards (spec §4.1/§4.2).
//
// A dependency added or changed in a manifest/lockfile renders a chip
// on its line in the diff (RIGHT side). Hovering or focusing the chip displays
// a hovercard with key dependency facts: version provenance, deprecation, license,
// install scripts, weekly downloads, GitHub repository stars/scorecard, and
// known security advisories.

import { useId, type ReactNode } from "react";
import semver from "semver";
import { Copy } from "lucide-react";
import type { DependencyChangeItem, DependencyInsightPayload } from "@purr/api-types";
import { cx } from "../lib/cx.ts";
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
import { HoverSurface, useHoverIntent } from "./Hovercard.tsx";
import { Tooltip } from "./Tooltip.tsx";
import styles from "./DependencyChip.module.css";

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

  const allHaveFixedIn =
    sortedAdvisories.length > 0 &&
    sortedAdvisories.every(
      (a) => typeof a.fixedIn === "string" && semver.valid(a.fixedIn) !== null,
    );

  let upgradeHint = "";
  if (allHaveFixedIn) {
    const sortedFixes = sortedAdvisories
      .map((a) => a.fixedIn!)
      .toSorted((v1, v2) => semver.rcompare(v1, v2));
    upgradeHint = `Upgrading to ${sortedFixes[0]} or later fixes all of these`;
  }

  return (
    <div className={styles.card}>
      <div className={styles.header}>
        <div className={styles["title-row"]}>
          <span className={styles.name}>{item.displayName}</span>
          <span className={styles.version}>{versionDisplay}</span>
          {chosenReason && <span className={styles["chosen-reason"]}>({chosenReason})</span>}
        </div>
        <div className={styles["change-badge"]}>{changeText}</div>
      </div>

      {allSignals.length > 0 && (
        <div className={styles.signals}>
          {allSignals.map((s, i) => (
            <div key={`${s.kind}-${i}`} className={cx(styles.signal, styles[`signal-${s.level}`])}>
              <span className={styles["signal-text"]}>{s.text}</span>
              {s.detail && <span className={styles["signal-detail"]}>{s.detail}</span>}
            </div>
          ))}
        </div>
      )}

      {insight &&
        (insight.noMatchingVersion ? (
          <div className={styles["no-matching-version"]}>
            No published version matches {item.lookup?.range ?? item.spec}
          </div>
        ) : (
          <dl className={styles.facts}>
            {insight.details.kind === "docker" && (
              <>
                <dt>Image</dt>
                <dd>{item.name}</dd>
              </>
            )}
            {insight.details.kind === "npm" &&
              typeof insight.details.weeklyDownloads === "number" && (
                <>
                  <dt>Weekly downloads</dt>
                  <dd>{formatCompactCount(insight.details.weeklyDownloads)}</dd>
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
                  <dt>Version published</dt>
                  <dd title={exactTime(insight.publishedAt)}>
                    {insight.version
                      ? `${insight.version} (${relativeTime(insight.publishedAt)})`
                      : relativeTime(insight.publishedAt)}
                  </dd>
                </>
              )}
            {insight.details.kind === "npm" &&
              insight.details.rangeMinVersion &&
              insight.details.rangeMinPublishedAt && (
                <>
                  <dt>Range minimum</dt>
                  <dd title={exactTime(insight.details.rangeMinPublishedAt)}>
                    {`${insight.details.rangeMinVersion} (${relativeTime(insight.details.rangeMinPublishedAt)})`}
                  </dd>
                </>
              )}
            {insight.details.kind === "docker" && insight.publishedAt && (
              <>
                <dt>Last rebuilt</dt>
                <dd title={exactTime(insight.publishedAt)}>{relativeTime(insight.publishedAt)}</dd>
              </>
            )}
            {insight.latestVersion && (
              <>
                <dt>Latest</dt>
                <dd
                  title={
                    insight.latestPublishedAt ? exactTime(insight.latestPublishedAt) : undefined
                  }
                >
                  {insight.latestPublishedAt
                    ? `${insight.latestVersion} (${relativeTime(insight.latestPublishedAt)})`
                    : insight.latestVersion}
                </dd>
              </>
            )}
            {insight.details.kind === "npm" && insight.details.firstPublishedAt && (
              <>
                <dt>First published</dt>
                <dd title={exactTime(insight.details.firstPublishedAt)}>
                  {relativeTime(insight.details.firstPublishedAt)}
                </dd>
              </>
            )}
            {insight.license && (
              <>
                <dt>License</dt>
                <dd>{insight.license}</dd>
              </>
            )}
            {insight.details.kind === "npm" &&
              (insight.details.installScripts === null ? (
                <>
                  <dt>Install scripts</dt>
                  <dd>Unknown</dd>
                </>
              ) : (
                insight.details.installScripts.length > 0 && (
                  <>
                    <dt>Install scripts</dt>
                    <dd>{insight.details.installScripts.join(", ")}</dd>
                  </>
                )
              ))}
            {insight.details.kind === "docker" && !insight.details.visible && (
              <>
                <dt>Visibility</dt>
                <dd>Not visible without credentials</dd>
              </>
            )}
            {insight.details.kind === "docker" && (
              <>
                {insight.details.visible && (
                  <>
                    <dt>Registry</dt>
                    <dd>{insight.details.registry}</dd>
                    {insight.details.official && (
                      <>
                        <dt>Official</dt>
                        <dd>Yes</dd>
                      </>
                    )}
                    {typeof insight.details.pulls === "number" && (
                      <>
                        <dt>Pulls</dt>
                        <dd>{formatCompactCount(insight.details.pulls)}</dd>
                      </>
                    )}
                    {typeof insight.details.stars === "number" && (
                      <>
                        <dt>Stars</dt>
                        <dd>{formatCompactCount(insight.details.stars)}</dd>
                      </>
                    )}
                  </>
                )}
                {insight.details.pinCurrent === false && (
                  <>
                    <dt>Pin</dt>
                    <dd>the tag has moved on since this pin</dd>
                  </>
                )}
                {insight.details.pinCurrent === true && (
                  <>
                    <dt>Pin</dt>
                    <dd>Current</dd>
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
                        <dt>Digest</dt>
                        <dd>
                          <span title={raw}>{shortDigest}</span>{" "}
                          <Tooltip content="Copy digest">
                            <button
                              type="button"
                              className="commit-copy"
                              aria-label="Copy digest"
                              onClick={() => {
                                void copyToClipboard(raw);
                              }}
                            >
                              <Copy size={11} aria-hidden="true" />
                            </button>
                          </Tooltip>
                        </dd>
                      </>
                    );
                  })()}
              </>
            )}
            {insight.repo && (
              <>
                <dt>Repository</dt>
                <dd>
                  <a href={insight.repo.url} target="_blank" rel="noreferrer">
                    {insight.repo.url.replace(/^https?:\/\//, "")}
                  </a>
                  {insight.repo.trust === "claimed" && " (unverified claim)"}
                </dd>
              </>
            )}
            {typeof insight.repo?.stars === "number" && (
              <>
                <dt>Stars</dt>
                <dd>{formatCompactCount(insight.repo.stars)}</dd>
              </>
            )}
            {typeof insight.repo?.openIssues === "number" && (
              <>
                <dt>Open issues</dt>
                <dd>{insight.repo.openIssues}</dd>
              </>
            )}
            {insight.repo?.scorecard && (
              <>
                <dt>Scorecard</dt>
                <dd>
                  {insight.repo.scorecard.score}/10
                  {typeof insight.repo.scorecard.maintained === "number" &&
                    ` · Maintained ${insight.repo.scorecard.maintained}/10`}
                </dd>
              </>
            )}
          </dl>
        ))}

      {insight?.endOfLife && insight.endOfLife.length > 0 && (
        <div className={styles["eol-section"]}>
          <div className={styles["eol-heading"]}>End of life</div>
          {insight.endOfLife.map((fact) => (
            <div key={`${fact.product}-${fact.cycle}`} className={styles["eol-row"]}>
              <span className={styles["eol-label"]}>
                {fact.label} {fact.cycle}
              </span>
              <span className={styles["eol-status"]}>{eolStatusText(fact)}</span>
            </div>
          ))}
        </div>
      )}

      {insight?.details.kind === "docker" && (
        <div className={styles["not-scanned-note"]}>
          Image vulnerabilities are not listed: that needs an image scan
        </div>
      )}

      {sortedAdvisories.length > 0 && (
        <div className={styles.advisories}>
          {upgradeHint && <div className={styles["upgrade-hint"]}>{upgradeHint}</div>}
          {sortedAdvisories.map((a) => {
            const title = a.aliases.find((al) => al.startsWith("CVE-")) ?? a.id;
            return (
              <div key={a.id} className={styles.advisory}>
                <div className={styles["advisory-header"]}>
                  <a href={a.url} target="_blank" rel="noreferrer">
                    {title}
                  </a>
                  <span className={styles["severity-badge"]}>
                    {advisoryBadgeText(a.severity, a.cvssScore)}
                  </span>
                  {a.introduced && <span className={styles["advisory-new"]}>new</span>}
                </div>
                <div className={styles["advisory-summary"]}>{a.summary}</div>
                {a.fixedIn && <div className={styles["advisory-fixed"]}>Fixed in {a.fixedIn}</div>}
              </div>
            );
          })}
        </div>
      )}

      {insight?.fixedByChange && insight.fixedByChange.length > 0 && (
        <div className={styles["fixed-by-change"]}>
          <div className={styles["fixed-heading"]}>Fixed by this change</div>
          {insight.fixedByChange.map((a) => (
            <div key={a.id} className={styles.advisory}>
              <div className={styles["advisory-header"]}>
                <a href={`https://osv.dev/vulnerability/${a.id}`} target="_blank" rel="noreferrer">
                  {a.id}
                </a>
                {a.aliases.length > 0 && <span>({a.aliases.join(", ")})</span>}
                {a.severity && <span>· {a.severity}</span>}
              </div>
              <div className={styles["advisory-summary"]}>{a.summary}</div>
            </div>
          ))}
        </div>
      )}

      {insight?.unavailable && insight.unavailable.length > 0 && (
        <div className={styles["unavailable-section"]}>
          <div>
            {insight.unavailable.map((u) => (
              <div key={u}>{u} unavailable</div>
            ))}
          </div>
          <button type="button" className={styles["retry-btn"]} onClick={onRetry}>
            Retry
          </button>
        </div>
      )}

      {insight && (
        <div className={styles.footer}>
          {insight.links?.map((link) => (
            <a key={link.label} href={link.url} target="_blank" rel="noreferrer">
              {link.label}
            </a>
          ))}
          {insight.details.kind === "npm" &&
            insight.advisories &&
            insight.advisories.length > 0 && (
              <a
                href={`https://osv.dev/list?ecosystem=npm&q=${encodeURIComponent(item.name)}`}
                target="_blank"
                rel="noreferrer"
              >
                OSV
              </a>
            )}
        </div>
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
        className={cx("chip", styles.chip, styles[level])}
        aria-describedby={hover.open ? id : undefined}
        onPointerEnter={(e) => hover.scheduleOpen(item, e.currentTarget)}
        onPointerLeave={hover.scheduleClose}
        onFocus={(e) => hover.scheduleOpen(item, e.currentTarget, true)}
        onBlur={hover.scheduleClose}
      >
        <span className="visually-hidden">{item.displayName}:</span> {text}
      </button>
      {hover.open && (
        <HoverSurface
          id={id}
          className={styles.surface}
          position={hover.open.position}
          onPointerEnter={hover.cancelClose}
          onPointerLeave={hover.scheduleClose}
        >
          <DependencyCard item={item} insight={insight} onRetry={handleRetry} />
        </HoverSurface>
      )}
    </>
  );
};

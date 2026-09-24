import { useState, type ReactNode } from "react";
import { AlertCircle, AlertTriangle, Info } from "lucide-react";
import type { CheckAnnotationLevel, CheckAnnotationPayload } from "@purr/api-types";

import { cx } from "../lib/cx.ts";
import styles from "./AnnotationCard.module.css";

const LEVEL_LABEL: Record<CheckAnnotationLevel, string> = {
  FAILURE: "Error",
  WARNING: "Warning",
  NOTICE: "Notice",
};

const LevelIcon = ({ level }: { level: CheckAnnotationLevel }): ReactNode => {
  switch (level) {
    case "FAILURE":
      return <AlertCircle size={14} aria-hidden="true" />;
    case "WARNING":
      return <AlertTriangle size={14} aria-hidden="true" />;
    case "NOTICE":
    default:
      return <Info size={14} aria-hidden="true" />;
  }
};

export interface AnnotationCardProps {
  annotation: CheckAnnotationPayload;
  /** Where the annotation came from, for a view whose right side is not the head; null = no label. */
  provenance?: "head" | "commit" | null;
  /** The commit its check run ran on — the PR head for a `"head"` provenance, named in the label. */
  sourceRev?: string;
}

/**
 * Compact diff card for one CI check annotation.
 * Shows level icon + label (Error/Warning/Notice), check name (linking to checkUrl when available),
 * optional provenance label, title (when present and non-null), and message.
 */
export const AnnotationCard = ({
  annotation,
  provenance = null,
  sourceRev,
}: AnnotationCardProps): ReactNode => {
  const [expanded, setExpanded] = useState(false);
  const isLong = annotation.message.length > 200 || annotation.message.split("\n").length > 3;
  const shortRev = sourceRev ? sourceRev.slice(0, 7) : "";

  const levelClass =
    annotation.level === "FAILURE"
      ? styles["annotation-card-failure"]
      : annotation.level === "WARNING"
        ? styles["annotation-card-warning"]
        : styles["annotation-card-notice"];

  const badgeClass =
    annotation.level === "FAILURE"
      ? styles["annotation-badge-failure"]
      : annotation.level === "WARNING"
        ? styles["annotation-badge-warning"]
        : styles["annotation-badge-notice"];

  return (
    <div
      className={cx(styles["annotation-card"], levelClass)}
      data-annotation-id={annotation.id}
      data-level={annotation.level}
    >
      <div className={styles["annotation-header"]}>
        <span className={cx(styles["annotation-badge"], badgeClass)}>
          <LevelIcon level={annotation.level} />
          {LEVEL_LABEL[annotation.level]}
        </span>
        {annotation.checkUrl ? (
          <a
            className={styles["annotation-check-link"]}
            href={annotation.checkUrl}
            target="_blank"
            rel="noreferrer"
          >
            {annotation.checkName}
          </a>
        ) : (
          <span className={styles["annotation-check-name"]}>{annotation.checkName}</span>
        )}
      </div>

      {provenance === "head" && (
        <div className={styles["annotation-provenance"]}>
          Reported on the PR head{shortRev ? ` ${shortRev}` : ""}
        </div>
      )}
      {provenance === "commit" && (
        <div className={styles["annotation-provenance"]}>From checks on this commit</div>
      )}

      {annotation.title !== null && annotation.title !== "" && (
        <div className={styles["annotation-title"]}>{annotation.title}</div>
      )}

      <div
        className={cx(
          styles["annotation-message"],
          isLong && !expanded && styles["annotation-message-clamped"],
        )}
      >
        {annotation.message}
      </div>

      {isLong && (
        <button
          type="button"
          className={styles["annotation-expand-btn"]}
          onClick={() => setExpanded((prev) => !prev)}
        >
          {expanded ? "Show less" : "Show more"}
        </button>
      )}
    </div>
  );
};

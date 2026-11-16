import { useState, type ReactNode } from "react";
import { AlertCircle, AlertTriangle, Info } from "lucide-react";
import type { CheckAnnotationLevel, CheckAnnotationPayload } from "@purr/api-types";
import { sva } from "styled-system/css";

const annotationCardRecipe = sva({
  slots: [
    "wrap",
    "card",
    "header",
    "badge",
    "checkName",
    "checkLink",
    "provenance",
    "title",
    "message",
    "expandBtn",
  ],
  base: {
    wrap: {
      paddingTop: "1",
    },
    card: {
      display: "flex",
      flexDirection: "column",
      gap: "1",
      borderRadius: "card",
      background: "bg.raised",
      borderWidth: "1px",
      borderStyle: "solid",
      paddingBlock: "2",
      paddingInline: "3",
      fontSize: "caption",
      color: "text",
    },
    header: {
      display: "flex",
      alignItems: "center",
      flexWrap: "wrap",
      gap: "2",
    },
    badge: {
      display: "inline-flex",
      alignItems: "center",
      gap: "2",
      fontWeight: "semibold",
      fontSize: "caption",
      textTransform: "uppercase",
      letterSpacing: "[0.03em]",
    },
    checkName: {
      color: "text.muted",
      fontSize: "caption",
    },
    checkLink: {
      color: "text.muted",
      fontSize: "caption",
      textDecoration: "underline",
      "&:hover": {
        color: "text",
      },
    },
    provenance: {
      fontSize: "caption",
      color: "text.muted",
    },
    title: {
      fontWeight: "semibold",
      color: "text",
      fontSize: "caption",
    },
    message: {
      whiteSpace: "pre-wrap",
      fontFamily: "mono",
      fontSize: "caption",
      color: "text",
      wordBreak: "break-word",
      lineHeight: "[1.4]",
    },
    expandBtn: {
      display: "inline-block",
      alignSelf: "flex-start",
      background: "transparent",
      border: "none",
      padding: "0",
      color: "text.muted",
      fontSize: "caption",
      cursor: "pointer",
      "&:hover": {
        color: "text",
        textDecoration: "underline",
      },
    },
  },
  variants: {
    level: {
      FAILURE: {
        card: {
          borderColor: "[color-mix(in srgb, {colors.red} 45%, {colors.hairline})]",
        },
        badge: {
          color: "red",
        },
      },
      WARNING: {
        card: {
          borderColor: "[color-mix(in srgb, {colors.yellow} 45%, {colors.hairline})]",
        },
        badge: {
          color: "yellow",
        },
      },
      NOTICE: {
        card: {
          borderColor: "[color-mix(in srgb, {colors.accent} 45%, {colors.hairline})]",
        },
        badge: {
          color: "accent",
        },
      },
    },
    clamped: {
      true: {
        message: {
          lineClamp: "[3]",
        },
      },
      false: {},
    },
  },
  defaultVariants: {
    level: "NOTICE",
    clamped: false,
  },
});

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
  const classes = annotationCardRecipe({
    level: annotation.level,
    clamped: isLong && !expanded,
  });

  return (
    <div className={classes.wrap}>
      <div
        className={classes.card}
        data-annotation-id={annotation.id}
        data-level={annotation.level}
      >
        <div className={classes.header}>
          <span className={classes.badge}>
            <LevelIcon level={annotation.level} />
            {LEVEL_LABEL[annotation.level]}
          </span>
          {annotation.checkUrl ? (
            <a
              className={classes.checkLink}
              href={annotation.checkUrl}
              target="_blank"
              rel="noreferrer"
            >
              {annotation.checkName}
            </a>
          ) : (
            <span className={classes.checkName}>{annotation.checkName}</span>
          )}
        </div>

        {provenance === "head" && (
          <div className={classes.provenance}>
            Reported on the PR head{shortRev ? ` ${shortRev}` : ""}
          </div>
        )}
        {provenance === "commit" && (
          <div className={classes.provenance}>From checks on this commit</div>
        )}

        {annotation.title !== null && annotation.title !== "" && (
          <div className={classes.title}>{annotation.title}</div>
        )}

        <div className={classes.message}>{annotation.message}</div>

        {isLong && (
          <button
            type="button"
            className={classes.expandBtn}
            onClick={() => setExpanded((prev) => !prev)}
          >
            {expanded ? "Show less" : "Show more"}
          </button>
        )}
      </div>
    </div>
  );
};

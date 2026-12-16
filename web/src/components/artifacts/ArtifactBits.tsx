// Small pieces the Conversation card and the Artifacts panel share. They stay out of
// ArtifactList.tsx so the card does not pull the lazily loaded panel into the eager bundle.

import type { ReactNode } from "react";
import { FileCode, FileQuestion, FileText } from "lucide-react";
import { css } from "styled-system/css";
import type { ArtifactFormat, ArtifactVersionRef } from "@purr/api-types";

import { Badge } from "@/ui";
import { exactDate, exactTime } from "../../lib/time.ts";

const formatIconClass = css({
  flex: "none",
  color: "text.muted",
});

const FORMAT_NAMES: Record<ArtifactFormat, string> = {
  markdown: "Markdown",
  html: "HTML",
  unsupported: "Other format",
};

export const FormatIcon = ({ format }: { format: ArtifactFormat }): ReactNode => {
  const Icon = format === "markdown" ? FileText : format === "html" ? FileCode : FileQuestion;
  return (
    <Icon size={14} role="img" aria-label={FORMAT_NAMES[format]} className={formatIconClass} />
  );
};

/**
 * "Added by X, updated {date}" for `version`, as one text run (the reader's header and the
 * Conversation card share it).
 */
export const ArtifactByline = ({ version }: { version: ArtifactVersionRef }): ReactNode => {
  const author = version.createdBy;
  const updated = version.updatedAt ?? version.createdAt;
  return (
    <span>
      Added by {author?.login ?? "Unknown"}
      {author?.isBot === true && (
        <>
          {" "}
          <Badge size="sm" variant="outline">
            bot
          </Badge>
        </>
      )}
      {updated !== null && (
        <>
          , updated <span title={exactTime(updated)}>{exactDate(updated)}</span>
        </>
      )}
    </span>
  );
};

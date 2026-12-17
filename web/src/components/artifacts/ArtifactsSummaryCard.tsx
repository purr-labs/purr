// The Conversation pane's Artifacts card (spec §5.4): the three most recently updated artifacts,
// as GitHub's Overview card lists them. It points to the Artifacts tab and holds no control of
// its own. It reads discovery's newest list, whatever the scope, and renders nothing until that
// list is ok with at least one artifact.

import { useState, type ReactNode } from "react";
import { sva } from "styled-system/css";
import type { ArtifactSummary } from "@purr/api-types";

import { Button, ListRow, Pill } from "@/ui";
import { relationPill } from "../../lib/artifacts.ts";
import { useArtifactsNewest } from "../../queries/artifacts.ts";
import { useCapability } from "../../queries/session.ts";
import { openArtifact, setInspectorTab } from "../../store.ts";
import { ArtifactByline, FormatIcon } from "./ArtifactList.tsx";

/** How many artifacts the card lists. */
const CARD_ROWS = 3;

const cardRecipe = sva({
  slots: ["card", "head", "title", "rows", "rowBody", "rowTop", "rowTitle", "rowMeta", "foot"],
  base: {
    card: {
      display: "flex",
      flexDirection: "column",
      gap: "2",
      paddingBlock: "3",
    },
    head: {
      display: "flex",
      alignItems: "center",
      gap: "2",
    },
    title: {
      fontSize: "body",
      fontWeight: "semibold",
    },
    rows: {
      listStyle: "none",
      padding: "0",
      display: "flex",
      flexDirection: "column",
    },
    rowBody: {
      display: "flex",
      flexDirection: "column",
      gap: "1",
      minWidth: "[0]",
      flex: "[1]",
    },
    rowTop: {
      display: "flex",
      alignItems: "center",
      gap: "2",
      minWidth: "[0]",
    },
    rowTitle: {
      overflow: "hidden",
      textOverflow: "ellipsis",
      whiteSpace: "nowrap",
      minWidth: "[0]",
      flex: "[1]",
    },
    rowMeta: {
      fontSize: "small",
      color: "text.muted",
    },
    foot: {
      display: "flex",
    },
  },
});

const classes = cardRecipe();

/** Latest `newest.updatedAt` first; an artifact with none ("") sorts last. */
const latestUpdated = (list: readonly ArtifactSummary[]): ArtifactSummary[] =>
  list
    .toSorted((a, b) => (b.newest.updatedAt ?? "").localeCompare(a.newest.updatedAt ?? ""))
    .slice(0, CARD_ROWS);

export const ArtifactsSummaryCard = (): ReactNode => {
  const offered = useCapability("artifacts");
  const { data } = useArtifactsNewest();
  // Open by default; "hide" and "show" as the timeline's pushed-commits row words them.
  const [expanded, setExpanded] = useState(true);
  if (!offered || data === undefined || data.artifacts.length === 0) return null;
  const rows = latestUpdated(data.artifacts);
  return (
    <section aria-label="Artifacts" data-artifacts-card="" className={classes.card}>
      <div className={classes.head}>
        <div role="heading" aria-level={3} className={classes.title}>
          Artifacts
        </div>
        <Button variant="ghost" size="sm" onClick={() => setExpanded((v) => !v)}>
          {expanded ? "hide" : "show"}
        </Button>
      </div>
      {expanded && (
        <>
          <ul className={classes.rows}>
            {rows.map((artifact) => (
              <li key={artifact.key}>
                <ListRow as="button" type="button" onClick={() => openArtifact(artifact.key)}>
                  <span className={classes.rowBody}>
                    <span className={classes.rowTop}>
                      <FormatIcon format={artifact.format} />
                      <span className={classes.rowTitle}>{artifact.newest.title}</span>
                      <Pill>{relationPill(artifact.newest, data)}</Pill>
                    </span>
                    <span className={classes.rowMeta}>
                      <ArtifactByline version={artifact.newest} />
                    </span>
                  </span>
                </ListRow>
              </li>
            ))}
          </ul>
          <div className={classes.foot}>
            <Button variant="ghost" size="sm" onClick={() => setInspectorTab("artifacts")}>
              View all artifacts
            </Button>
          </div>
        </>
      )}
    </section>
  );
};

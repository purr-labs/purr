// The Inspector's Artifacts tab: the PR's artifacts judged against the displayed commit (spec
// §5.4), in the states that must not look alike (§5.8). The Inspector mounts one per PR (keyed by
// its locator), so what is open and the filter start afresh for each PR.

import { useState, type ReactNode } from "react";
import { css, sva } from "styled-system/css";
import { ARTIFACTS_UNAVAILABLE_CODE, type ArtifactSummary } from "@purr/api-types";

import { Button, EmptyState, Notice, Text } from "@/ui";
import { ApiError } from "../../api.ts";
import { groupArtifacts } from "../../lib/artifacts.ts";
import { openInBrowser } from "../../lib/openInBrowser.ts";
import { prPagePath } from "../../lib/prRef.ts";
import { useArtifacts } from "../../queries/artifacts.ts";
import { useWebUrl } from "../../queries/auth.ts";
import { selectDescribedPr, useUi } from "../../store.ts";
import { isResponseRefusal, patHintOf, ResponseRefusalText } from "../ResponseRefusal.tsx";
import { LoadingLine } from "../Spinner.tsx";
import { ArtifactList } from "./ArtifactList.tsx";

/** Which of a row's versions is open: the commit's own, or the newest. */
export interface OpenArtifact {
  key: string;
  which: "selected" | "newest";
}

const panelRecipe = sva({
  slots: ["panel", "header", "title", "list", "reader"],
  base: {
    panel: {
      display: "flex",
      flexDirection: "column",
      flex: "[1]",
      minHeight: "[0]",
    },
    header: {
      flex: "none",
      paddingTop: "4.5",
      paddingBottom: "3",
      paddingInline: "5",
    },
    title: {
      fontSize: "body",
      fontWeight: "semibold",
    },
    list: {
      flex: "[0 1 auto]",
      minHeight: "[0]",
      overflowY: "auto",
      paddingInline: "4",
      paddingBottom: "3",
    },
    reader: {
      flex: "[1 1 0]",
      minHeight: "[0]",
      overflowY: "auto",
      borderTopWidth: "1px",
      borderTopStyle: "solid",
      borderTopColor: "hairline",
      paddingBlock: "4",
      paddingInline: "5",
    },
  },
});

const classes = panelRecipe();

const truncatedClass = css({
  display: "flex",
  alignItems: "center",
  flexWrap: "wrap",
  gap: "1",
});

const defaultOpen = (artifacts: readonly ArtifactSummary[]): OpenArtifact | null => {
  const first = groupArtifacts(artifacts)[0]?.items[0];
  return first ? { key: first.key, which: first.selected ? "selected" : "newest" } : null;
};

/** Where a row's version opens. Task 15's reader replaces this. */
const OpenArtifactRegion = ({
  artifact,
  which,
}: {
  artifact: ArtifactSummary;
  which: OpenArtifact["which"];
}): ReactNode => {
  const version = which === "selected" ? (artifact.selected ?? artifact.newest) : artifact.newest;
  return (
    <section aria-label="Open artifact" data-which={which} className={classes.reader}>
      <Text as="div" weight="semibold">
        {version.title}
      </Text>
    </section>
  );
};

export const ArtifactsPanel = (): ReactNode => {
  const scope = useUi((state) => state.scope);
  const pr = useUi(selectDescribedPr);
  const webUrl = useWebUrl();
  // The panel shows only while its tab does, so the scope's list is read only then.
  const query = useArtifacts(scope, true);
  const [chosen, setChosen] = useState<OpenArtifact | null>(null);

  const artifactsPage = pr ? webUrl?.(`${prPagePath(pr)}/artifacts`) : undefined;
  const { data, error } = query;
  const code = error instanceof ApiError ? error.code : undefined;

  let body: ReactNode;
  let open: { artifact: ArtifactSummary; which: OpenArtifact["which"] } | null = null;
  if (code === ARTIFACTS_UNAVAILABLE_CODE) {
    body = <EmptyState compact>Artifacts aren't available for this repository</EmptyState>;
  } else if (isResponseRefusal(error)) {
    // forbidden / sso-required (and an org's app restriction): the app's own refusal wording.
    const hint = patHintOf(error);
    body = (
      <EmptyState compact>
        <span>
          <ResponseRefusalText error={error} />
        </span>
        {hint !== null && <span>{hint}</span>}
        <Button onClick={() => void query.refetch()}>Try again</Button>
      </EmptyState>
    );
  } else if (data === undefined) {
    body =
      error === null ? (
        <LoadingLine text="Loading artifacts…" size="sm" inline inset="sm" />
      ) : (
        <EmptyState compact>
          <span>Couldn't load artifacts — {error.message}</span>
          <Button onClick={() => void query.refetch()}>Retry</Button>
        </EmptyState>
      );
  } else {
    // An answer that failed to refresh (offline, say) keeps its rows: the app's offline
    // indicator says they may be stale.
    const target =
      (chosen !== null && data.artifacts.some((a) => a.key === chosen.key) ? chosen : null) ??
      defaultOpen(data.artifacts);
    const artifact = target ? data.artifacts.find((a) => a.key === target.key) : undefined;
    if (target && artifact) open = { artifact, which: target.which };
    body = (
      <>
        {data.truncated && (
          <Notice>
            <span className={truncatedClass}>
              Some artifacts couldn't be loaded
              {artifactsPage !== undefined && (
                <>
                  {" · "}
                  <Button variant="ghost" size="xs" onClick={() => openInBrowser(artifactsPage)}>
                    Open on GitHub
                  </Button>
                </>
              )}
            </span>
          </Notice>
        )}
        {data.artifacts.length === 0 ? (
          data.truncated ? null : (
            <EmptyState compact>No artifacts</EmptyState>
          )
        ) : (
          <ArtifactList
            payload={data}
            openKey={open?.artifact.key ?? null}
            onOpen={(picked) =>
              setChosen({ key: picked.key, which: picked.selected ? "selected" : "newest" })
            }
          />
        )}
      </>
    );
  }

  return (
    <section aria-label="Artifacts" data-artifacts-panel="" className={classes.panel}>
      <header className={classes.header}>
        <div role="heading" aria-level={3} className={classes.title}>
          Artifacts
        </div>
      </header>
      <div className={classes.list}>{body}</div>
      {open && <OpenArtifactRegion artifact={open.artifact} which={open.which} />}
    </section>
  );
};

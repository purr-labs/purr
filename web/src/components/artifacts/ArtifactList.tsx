// The Artifacts tab's rows: a compact filter bar (name, format, author) above the commit-aware
// groups. Every relation and selection is the server's (spec §5.2); the rows only word it.

import { useMemo, type ReactNode } from "react";
import { ChevronDown, FileCode, FileQuestion, FileText } from "lucide-react";
import { css, sva } from "styled-system/css";
import type {
  ArtifactFormat,
  ArtifactSummary,
  ArtifactsPayload,
  ArtifactVersionRef,
} from "@purr/api-types";

import {
  Badge,
  Button,
  EmptyState,
  ListRow,
  MenuGroup,
  MenuPopup,
  MenuPortal,
  MenuPositioner,
  MenuRadioGroup,
  MenuRadioItem,
  MenuRoot,
  MenuTrigger,
  Pill,
  Segmented,
  TextInput,
  type SegmentedOption,
} from "@/ui";
import {
  artifactAuthor,
  artifactAuthors,
  artifactTitle,
  filterArtifacts,
  groupArtifacts,
  missingEvidence,
  relationPill,
  shownVersion,
} from "../../lib/artifacts.ts";
import { exactDate, exactTime } from "../../lib/time.ts";

const listRecipe = sva({
  slots: ["filters", "filterRow", "group", "groupLabel", "rows", "rowBody", "rowTop", "rowMeta"],
  base: {
    filters: {
      display: "flex",
      flexDirection: "column",
      gap: "2",
      paddingBottom: "3",
    },
    filterRow: {
      display: "flex",
      // A long author login (`github-actions[bot]`) moves the author menu onto its own line
      // in a narrow Inspector rather than past the row's edge (its button does not wrap).
      flexWrap: "wrap",
      alignItems: "center",
      justifyContent: "space-between",
      gap: "2",
    },
    group: {
      display: "flex",
      flexDirection: "column",
      paddingBottom: "3",
    },
    groupLabel: {
      fontSize: "small",
      fontWeight: "semibold",
      color: "text.muted",
      paddingBlock: "1",
      paddingInline: "3",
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
    rowMeta: {
      display: "flex",
      alignItems: "center",
      flexWrap: "wrap",
      gap: "2",
      fontSize: "small",
      color: "text.muted",
    },
  },
});

const classes = listRecipe();

const titleClass = css({
  overflow: "hidden",
  textOverflow: "ellipsis",
  whiteSpace: "nowrap",
  minWidth: "[0]",
  flex: "[1]",
});

const formatIconClass = css({
  flex: "none",
  color: "text.muted",
});

const menuLayerClass = css({ zIndex: "popoverLayer" });

type FormatChoice = "all" | Exclude<ArtifactFormat, "unsupported">;

/**
 * What the filter bar narrows the rows to. The panel owns it, so it outlives the switcher's
 * popover, whose list mounts only while it is open (spec §5.4).
 */
export interface ArtifactFilter {
  query: string;
  format: FormatChoice;
  /** undefined: every author. */
  author: string | undefined;
}

export const NO_ARTIFACT_FILTER: ArtifactFilter = { query: "", format: "all", author: undefined };

const FORMAT_OPTIONS: readonly SegmentedOption<FormatChoice>[] = [
  { value: "all", label: "All" },
  { value: "markdown", label: "Markdown" },
  { value: "html", label: "HTML" },
];

/** The author menu's value for "every author" (never a GitHub login: logins have no spaces). */
const ALL_AUTHORS = "all authors";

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

/** The reader's byline names its author in the text colour, semibold, on its muted line. */
const strongLoginClass = css({ color: "text", fontWeight: "semibold" });

/**
 * "Added by X, updated {date}" for `version`, as one text run (the reader's byline and the
 * Conversation card share it). `strongLogin`: the author stands out (the reader's).
 */
export const ArtifactByline = ({
  version,
  strongLogin = false,
}: {
  version: ArtifactVersionRef;
  strongLogin?: boolean;
}): ReactNode => {
  const author = version.createdBy;
  const updated = version.updatedAt ?? version.createdAt;
  return (
    <span>
      Added by{" "}
      {strongLogin ? (
        <span className={strongLoginClass}>{author?.login ?? "Unknown"}</span>
      ) : (
        (author?.login ?? "Unknown")
      )}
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

/**
 * What a row judged against another commit's list shows while this commit's list loads: the
 * relation words, muted and marked `data-stale`, until the scope's own answer arrives.
 */
const staleClass = css({ opacity: "[0.55]" });

export const Judged = ({ stale, children }: { stale: boolean; children: ReactNode }): ReactNode =>
  stale ? (
    <span data-stale="" className={staleClass}>
      {children}
    </span>
  ) : (
    children
  );

const ArtifactRow = ({
  artifact,
  payload,
  stale,
  open,
  onOpen,
}: {
  artifact: ArtifactSummary;
  payload: ArtifactsPayload;
  stale: boolean;
  open: boolean;
  onOpen: (artifact: ArtifactSummary) => void;
}): ReactNode => {
  const author = artifactAuthor(artifact);
  const missing = missingEvidence(artifact, payload);
  return (
    <li>
      <ListRow
        as="button"
        type="button"
        active={open}
        aria-current={open ? "true" : undefined}
        data-artifact-key={artifact.key}
        onClick={() => onOpen(artifact)}
      >
        <span className={classes.rowBody}>
          <span className={classes.rowTop}>
            <FormatIcon format={artifact.format} />
            <span className={titleClass}>{artifactTitle(artifact)}</span>
            <Judged stale={stale}>
              <Pill>{relationPill(shownVersion(artifact), payload)}</Pill>
            </Judged>
          </span>
          {(author !== null || missing !== null) && (
            <span className={classes.rowMeta}>
              {author !== null && <span>{author.login}</span>}
              {author?.isBot === true && (
                <Badge size="sm" variant="outline">
                  bot
                </Badge>
              )}
              {missing !== null && (
                <Judged stale={stale}>
                  <span>{missing}</span>
                </Judged>
              )}
            </span>
          )}
        </span>
      </ListRow>
    </li>
  );
};

const AuthorFilter = ({
  authors,
  value,
  onChange,
}: {
  authors: readonly string[];
  value: string | undefined;
  onChange: (author: string | undefined) => void;
}): ReactNode => (
  <MenuRoot>
    <MenuTrigger
      render={
        // The shown text leads the name (WCAG 2.5.3, label in name), then what it filters.
        <Button variant="ghost" size="sm" aria-label={`${value ?? "Any author"}, author filter`}>
          {value ?? "Any author"}
          <ChevronDown size={12} aria-hidden="true" />
        </Button>
      }
    />
    <MenuPortal>
      <MenuPositioner side="bottom" align="end" sideOffset={4} className={menuLayerClass}>
        <MenuPopup tone="pop">
          <MenuGroup>
            <MenuRadioGroup
              value={value ?? ALL_AUTHORS}
              onValueChange={(next: unknown) => {
                if (typeof next === "string") onChange(next === ALL_AUTHORS ? undefined : next);
              }}
            >
              <MenuRadioItem value={ALL_AUTHORS}>Any author</MenuRadioItem>
              {authors.map((login) => (
                <MenuRadioItem key={login} value={login}>
                  {login}
                </MenuRadioItem>
              ))}
            </MenuRadioGroup>
          </MenuGroup>
        </MenuPopup>
      </MenuPositioner>
    </MenuPortal>
  </MenuRoot>
);

/**
 * The list's filter bar and groups. `openKey` is the artifact the panel shows; picking a row
 * opens it. `filter` is the panel's, changed through `onFilterChange`.
 */
export const ArtifactList = ({
  payload,
  stale = false,
  busy = false,
  openKey,
  onOpen,
  filter,
  onFilterChange,
}: {
  payload: ArtifactsPayload;
  /**
   * `payload` may not describe the scope now (another scope's answer standing in, or an old
   * head's whose refresh failed): its relations are muted, as the PR browser does.
   */
  stale?: boolean;
  /** A placeholder stands in or a read is running: the list is `aria-busy`. */
  busy?: boolean;
  openKey: string | null;
  onOpen: (artifact: ArtifactSummary) => void;
  filter: ArtifactFilter;
  onFilterChange: (filter: ArtifactFilter) => void;
}): ReactNode => {
  const { query, format, author } = filter;
  const authors = useMemo(() => artifactAuthors(payload.artifacts), [payload.artifacts]);
  const groups = useMemo(
    () =>
      groupArtifacts(
        filterArtifacts(payload.artifacts, query, {
          ...(author === undefined ? {} : { author }),
          ...(format === "all" ? {} : { format }),
        }),
      ),
    [payload.artifacts, query, author, format],
  );
  return (
    <>
      <div className={classes.filters}>
        <TextInput
          size="sm"
          fullWidth
          placeholder="Filter by name"
          aria-label="Filter artifacts by name"
          value={query}
          onChange={(event) => onFilterChange({ ...filter, query: event.target.value })}
          noAutocorrect
        />
        <div className={classes.filterRow}>
          <Segmented
            size="mini"
            aria-label="Format"
            value={format}
            onValueChange={(next) => onFilterChange({ ...filter, format: next })}
            options={FORMAT_OPTIONS}
          />
          {(authors.length > 1 || author !== undefined) && (
            <AuthorFilter
              authors={authors}
              value={author}
              onChange={(next) => onFilterChange({ ...filter, author: next })}
            />
          )}
        </div>
      </div>
      <div role="group" aria-label="Artifact list" aria-busy={busy || undefined}>
        {groups.length === 0 ? (
          <EmptyState compact>No artifacts match your search</EmptyState>
        ) : (
          groups.map((group) => (
            <section key={group.id} aria-label={group.label} className={classes.group}>
              <div className={classes.groupLabel} aria-hidden="true">
                {group.label}
              </div>
              <ul className={classes.rows}>
                {group.items.map((artifact) => (
                  <ArtifactRow
                    key={artifact.key}
                    artifact={artifact}
                    payload={payload}
                    stale={stale}
                    open={artifact.key === openKey}
                    onOpen={onOpen}
                  />
                ))}
              </ul>
            </section>
          ))
        )}
      </div>
    </>
  );
};

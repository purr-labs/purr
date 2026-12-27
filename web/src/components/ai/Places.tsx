// The lines a question is about, as chips that lead to them: in the box where it is written, where
// each can be taken out, and above its answer.
import type { ReactNode } from "react";
import { css } from "styled-system/css";
import type { AiAskedPlace } from "@purr/api-types";

import { Chip, Tooltip } from "@/ui";
import { jumpToAsked, placeName } from "../../lib/aiPlaces.ts";
import { jump } from "../../reviewNavigation.ts";

const listClass = css({
  display: "flex",
  flexWrap: "wrap",
  gap: "2",
  minWidth: "[0]",
});

const itemClass = css({ display: "flex", minWidth: "[0]", maxWidth: "full" });

const nameClass = css({
  display: "flex",
  minWidth: "[0]",
  padding: "0",
  border: "none",
  background: "transparent",
  color: "inherit",
  font: "[inherit]",
  cursor: "pointer",
  "&:hover:not([aria-disabled])": { color: "accent" },
  "&[aria-disabled]": { cursor: "default" },
});

// The folder gives way first, so that what is cut is never the file or its lines.
const folderClass = css({
  flexShrink: "9999",
  minWidth: "[0]",
  overflow: "hidden",
  textOverflow: "ellipsis",
});

const linesClass = css({ minWidth: "[0]", overflow: "hidden", textOverflow: "ellipsis" });

/** The two parts of a place's name, in a flex row on one line. */
export const PlaceText = ({ folder, lines }: { folder: string; lines: string }): ReactNode => (
  <>
    <span className={folderClass}>{folder}</span>
    <span className={linesClass}>{lines}</span>
  </>
);

export interface ShownPlace {
  place: AiAskedPlace;
  /** The view they are in; null when they are not there any more, or that is not known. */
  scope: string | null;
  /** Why they cannot be asked about as they are. */
  lost?: string;
}

export const Places = ({
  places,
  onRemove,
}: {
  places: readonly ShownPlace[];
  onRemove?: (index: number) => void;
}): ReactNode => (
  <div role="list" className={listClass}>
    {places.map(({ place, scope, lost }, index) => {
      const { folder, lines } = placeName(place);
      const name = `${folder}${lines}`;
      const to = scope === null ? null : jumpToAsked(place, scope);
      return (
        // oxlint-disable-next-line react/no-array-index-key -- a chip has no state of its own
        <div role="listitem" key={index} className={itemClass}>
          <Chip
            mono
            truncate
            tone={lost === undefined ? "default" : "warning"}
            removeLabel={`Remove ${name}`}
            {...(onRemove ? { onRemove: () => onRemove(index) } : {})}
          >
            <Tooltip content={name}>
              <button
                type="button"
                className={nameClass}
                aria-label={name}
                // Not `disabled`: the tooltip would wrap it in a box that does not shrink.
                aria-disabled={to === null || undefined}
                onClick={() => {
                  if (to !== null) void jump(() => to);
                }}
              >
                <PlaceText folder={folder} lines={lines} />
              </button>
            </Tooltip>
            {lost}
          </Chip>
        </div>
      );
    })}
  </div>
);

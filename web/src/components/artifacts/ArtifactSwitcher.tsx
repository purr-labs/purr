// The Artifacts tab's list, folded into one bar while an artifact is open (spec §5.4): the open
// artifact as a trigger that opens the list in a popover over the reader, steppers through the
// list's full grouped order, and Close. The reader below takes the rest of the panel's height.
// The bar is the title's one place (F10): the trigger is wrapped in the title's heading.

import { useId, useMemo, useRef, useState, type KeyboardEvent, type ReactNode } from "react";
import { ChevronDown, ChevronLeft, ChevronRight, X } from "lucide-react";
import { css } from "styled-system/css";
import type { ArtifactSummary, ArtifactsPayload } from "@purr/api-types";

import { Button, IconButton, Popover } from "@/ui";
import { groupArtifacts } from "../../lib/artifacts.ts";
import { FormatIcon, Judged } from "./ArtifactList.tsx";
import { shownRef, type ArtifactWhich } from "./ArtifactReader.tsx";

const barClass = css({
  flex: "none",
  paddingInline: "4",
  paddingBottom: "1",
  // Its width decides whether the trigger has room for its count (below).
  containerType: "inline-size",
  containerName: "artifact-switcher",
});

// The popover's anchor: the trigger and steppers without the bar's padding, so the popover lines
// up with them and stays inside the panel (the Inspector's edge is the viewport's).
const barRowClass = css({
  display: "grid",
  // The trigger takes what the steppers leave; its zero minimum lets a long title ellipsize
  // rather than push the bar past the panel's edge.
  gridTemplateColumns: "[minmax(0, 1fr) auto auto auto]",
  alignItems: "center",
  gap: "1",
});

// The title's heading around the trigger: a grid, so the trigger fills the column as it did
// when it was the grid's own item.
const headingClass = css({
  display: "grid",
  gridTemplateColumns: "[minmax(0, 1fr)]",
  minWidth: "[0]",
});

const triggerTitleClass = css({
  flex: "[1 1 auto]",
  minWidth: "[0]",
  overflow: "hidden",
  textOverflow: "ellipsis",
  textAlign: "left",
  fontWeight: "semibold",
});

const triggerCountClass = css({
  flex: "none",
  color: "text.muted",
  fontSize: "caption",
  fontVariantNumeric: "tabular-nums",
  // A narrow panel (under ~340px: the bar's padding aside) gives the title the room: the count
  // stays in the trigger's name.
  "@container artifact-switcher (max-width: 323px)": {
    display: "none",
  },
});

const chevronClass = css({ flex: "none", color: "text.muted" });

const layerClass = css({ zIndex: "popoverLayer" });

const popupClass = css({
  // The bar's width (the positioner's anchor), a cap on the height, and the list scrolling inside.
  width: "[var(--anchor-width)]",
  maxHeight: "[min(60vh, var(--available-height))]",
  display: "flex",
  flexDirection: "column",
  overflow: "hidden",
});

const popupScrollClass = css({
  flex: "[1 1 auto]",
  minHeight: "[0]",
  overflowY: "auto",
  paddingInline: "3",
  paddingBlock: "3",
});

export const ArtifactSwitcher = ({
  payload,
  stale,
  openKey,
  openSummary,
  which,
  onOpen,
  onClose,
  list,
}: {
  payload: ArtifactsPayload;
  /** `payload` is another scope's answer standing in while this one's loads. */
  stale: boolean;
  openKey: string;
  /** The open artifact as it was opened: its title when the list no longer has it. */
  openSummary: ArtifactSummary;
  /** Which of its versions the reader shows: the title is that version's. */
  which: ArtifactWhich;
  onOpen: (artifact: ArtifactSummary) => void;
  /** Closes the reader (✕, or Escape on it, as anywhere in the reader). */
  onClose: () => void;
  /** The panel's list (its filter bar and groups), handed what a pick does. */
  list: (onPick: (artifact: ArtifactSummary) => void) => ReactNode;
}): ReactNode => {
  const [open, setOpen] = useState(false);
  const rowRef = useRef<HTMLDivElement>(null);
  const titleId = useId();
  // The full grouped order, whatever the list's filter: filters are for finding, stepping walks
  // every artifact (spec §5.4).
  const order = useMemo(
    () => groupArtifacts(payload.artifacts).flatMap((group) => group.items),
    [payload.artifacts],
  );
  const index = order.findIndex((artifact) => artifact.key === openKey);
  // An artifact deleted upstream has no place in the order: no count, and nowhere to step from.
  const current = order[index] ?? openSummary;
  // The version the reader shows: its title, as the reader's own heading had it.
  const title = shownRef(current, which).title;
  const count = index < 0 ? null : `${index + 1} of ${order.length}`;
  const previous = index > 0 ? order[index - 1] : undefined;
  const next = index >= 0 ? order[index + 1] : undefined;
  const pick = (artifact: ArtifactSummary): void => {
    setOpen(false);
    onOpen(artifact);
  };
  const closeOnEscape = (event: KeyboardEvent<HTMLButtonElement>): void => {
    if (event.key !== "Escape" || event.nativeEvent.isComposing) return;
    event.preventDefault();
    event.stopPropagation();
    onClose();
  };
  return (
    <div
      role="group"
      aria-label="Artifact switcher"
      aria-busy={stale || undefined}
      className={barClass}
    >
      <div ref={rowRef} className={barRowClass}>
        {/* guardNested: a pick in the author menu (its own portal) or its Escape is not this one's. */}
        <Popover.Root open={open} onOpenChange={setOpen} guardNested>
          {/* The open artifact's heading, named by its title alone; the trigger inside it says
              what it does. */}
          <div role="heading" aria-level={4} aria-labelledby={titleId} className={headingClass}>
            <Popover.Trigger
              render={
                <Button
                  aria-label={`Switch artifact: ${title}${count === null ? "" : `, ${count}`}`}
                >
                  <FormatIcon format={current.format} />
                  <span id={titleId} className={triggerTitleClass}>
                    {title}
                  </span>
                  {count !== null && (
                    <Judged stale={stale}>
                      <span className={triggerCountClass}>{count}</span>
                    </Judged>
                  )}
                  <ChevronDown size={14} aria-hidden="true" className={chevronClass} />
                </Button>
              }
            />
          </div>
          <Popover.Portal>
            <Popover.Positioner
              anchor={rowRef}
              side="bottom"
              align="start"
              sideOffset={4}
              className={layerClass}
            >
              <Popover.Popup aria-label="All artifacts" className={popupClass}>
                <div data-artifact-list-scroll="" className={popupScrollClass}>
                  {list(pick)}
                </div>
              </Popover.Popup>
            </Popover.Positioner>
          </Popover.Portal>
        </Popover.Root>
        {/* At an end a stepper is aria-disabled, not disabled: it keeps focus (a disabled button
            would drop it to the body as the last step lands) and its click does nothing. */}
        <IconButton
          variant="ghost"
          size="sm"
          aria-label="Previous artifact"
          icon={<ChevronLeft size={16} />}
          aria-disabled={previous === undefined || undefined}
          onClick={() => {
            if (previous !== undefined) onOpen(previous);
          }}
        />
        <IconButton
          variant="ghost"
          size="sm"
          aria-label="Next artifact"
          icon={<ChevronRight size={16} />}
          aria-disabled={next === undefined || undefined}
          onClick={() => {
            if (next !== undefined) onOpen(next);
          }}
        />
        {/* Outside the reader's scroller, so always in sight however far the reader scrolls. */}
        <IconButton
          variant="ghost"
          size="sm"
          aria-label="Close artifact"
          icon={<X size={16} />}
          onClick={onClose}
          onKeyDown={closeOnEscape}
        />
      </div>
    </div>
  );
};

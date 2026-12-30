import { useEffect, useRef, useState, type ReactNode } from "react";
import type { SameEditPlace, SameEditsPayload } from "@purr/api-types";
import { useQueries } from "@tanstack/react-query";
import { X } from "lucide-react";
import { sva } from "styled-system/css";
import { useShallow } from "zustand/react/shallow";

import { Button, IconButton, ListRow, Text } from "@/ui";
import { goToSameEdit, markSameEdits } from "../actions.ts";
import { useDismissible } from "../lib/dismissStack.ts";
import { queryLineElement } from "../lib/panels.ts";
import { usePendingReview } from "../lib/pendingReview.ts";
import {
  chooseOffer,
  isStillShown,
  placesByFile,
  reviewRevisionOf,
  type SameEditOffer as Offer,
} from "../lib/sameEdits.ts";
import { useActing } from "../queries/acting.ts";
import { sameEditsQuery } from "../queries/sameEdits.ts";
import { useCachedSession } from "../queries/session.ts";
import { dropSameEditMarks, noteSameEditOffered, useUi } from "../store.ts";

const offerRecipe = sva({
  slots: ["panel", "head", "words", "names", "actions", "list", "group", "file", "line", "code"],
  base: {
    panel: {
      position: "fixed",
      // oxlint-disable-next-line @pandacss/prefer-token -- viewport centering offset, not a spacing token
      left: "[50%]",
      transform: "[translateX(-50%)]",
      zIndex: "overlay",
      boxSizing: "border-box",
      width: "[560px]",
      maxWidth: "[calc(100vw - 32px)]",
      display: "flex",
      background: "bg.raised",
      borderWidth: "1px",
      borderStyle: "solid",
      borderColor: "hairline",
      borderRadius: "lg",
      boxShadow: "pop",
      color: "text",
      fontSize: "caption",
      overflow: "hidden",
    },
    head: {
      display: "flex",
      flexWrap: "wrap",
      alignItems: "center",
      gap: "2",
      paddingBlock: "4",
      paddingInline: "5",
    },
    // Wide enough to push the buttons under them on a narrow screen, not to break at each word.
    words: { flex: "[1 1 240px]", minWidth: "[0]" },
    names: {
      flex: "[1 0 100%]",
      minWidth: "[0]",
      display: "flex",
      flexWrap: "wrap",
      columnGap: "4",
      maxHeight: "[30vh]",
      overflowY: "auto",
      fontFamily: "mono",
      color: "text.muted",
      // All of a name is read before anything is marked: a long one wraps.
      "& > span": { minWidth: "[0]", overflowWrap: "anywhere" },
    },
    actions: { display: "flex", alignItems: "center", gap: "2", flex: "none" },
    list: {
      maxHeight: "[min(40vh, 360px)]",
      overflowY: "auto",
      paddingBlock: "3",
      paddingInline: "3",
      borderColor: "hairline",
      borderStyle: "solid",
      borderWidth: "0",
    },
    group: {
      paddingBlock: "2",
      paddingInline: "3",
      fontWeight: "semibold",
    },
    file: {
      paddingBlock: "1",
      paddingInline: "3",
      color: "text.muted",
      overflowWrap: "anywhere",
    },
    line: {
      flex: "none",
      minWidth: "[36px]",
      textAlign: "right",
      color: "text.muted",
      fontVariantNumeric: "tabular-nums",
    },
    code: {
      minWidth: "[0]",
      paddingInlineStart: "3",
      fontFamily: "mono",
      overflow: "hidden",
      textOverflow: "ellipsis",
      whiteSpace: "nowrap",
    },
  },
  variants: {
    // The list opens away from the edge: the words and the buttons stay where they are.
    edge: {
      bottom: {
        panel: {
          // oxlint-disable-next-line @pandacss/prefer-token -- clear of the toast, whose Undo stays in reach
          bottom: "[60px]",
          flexDirection: "column-reverse",
        },
        list: { borderBottomWidth: "1px" },
      },
      top: {
        panel: {
          // oxlint-disable-next-line @pandacss/prefer-token -- clear of the window's bar and the file's
          top: "[84px]",
          flexDirection: "column",
        },
        list: { borderTopWidth: "1px" },
      },
    },
  },
});

const classes = offerRecipe();

/** How many places a list shows at first, and more with each press: there can be thousands. */
const PLACES_AT_ONCE = 200;

const Places = ({
  places,
  onGo,
}: {
  places: readonly SameEditPlace[];
  onGo: (place: SameEditPlace) => void;
}): ReactNode => {
  const [count, setCount] = useState(PLACES_AT_ONCE);
  const left = places.length - count;
  return (
    <>
      {[...placesByFile(places.slice(0, count))].map(([path, inFile]) => (
        <div key={path} role="group" aria-label={path}>
          <div className={classes.file}>{path}</div>
          {inFile.map((place) => (
            <ListRow
              key={`${String(place.before?.start)}:${String(place.after?.start)}`}
              compact
              onClick={() => onGo(place)}
            >
              <span className={classes.line}>{place.after?.start ?? place.before?.start}</span>
              <span className={classes.code}>{(place.now ?? place.was ?? "").trim()}</span>
            </ListRow>
          ))}
        </div>
      ))}
      {left > 0 && (
        <Button variant="ghost" size="sm" onClick={() => setCount(count + PLACES_AT_ONCE)}>
          Show {Math.min(left, PLACES_AT_ONCE)} more
        </Button>
      )}
    </>
  );
};

const PlaceList = ({
  className,
  same,
  near,
  hidden,
  onGo,
}: Pick<SameEditsPayload, "same" | "near"> & {
  className: string | undefined;
  hidden: boolean;
  onGo: (place: SameEditPlace) => void;
}): ReactNode => (
  <div className={className} hidden={hidden}>
    <section aria-label="The same change">
      <Places places={same} onGo={onGo} />
    </section>
    {near.length > 0 && (
      <section aria-label="Also changes something else">
        <div className={classes.group}>Also changes something else: {near.length}</div>
        <Places places={near} onGo={onGo} />
      </section>
    )}
  </div>
);

/** Whether `panel` lies over a row of `place`, as the active pane shows it. */
const isOver = (panel: HTMLElement, { path, before, after }: SameEditPlace): boolean => {
  const { panels, dir } = useUi.getState();
  const pane = document.querySelector(`[data-panel-id="${panels.active}"]`) ?? document;
  const { top, bottom } = panel.getBoundingClientRect();
  return [
    ...(before ? [`LEFT:${String(before.start)}`, `LEFT:${String(before.end)}`] : []),
    ...(after ? [`RIGHT:${String(after.start)}`, `RIGHT:${String(after.end)}`] : []),
  ].some((key) => {
    const row = queryLineElement(pane, key, dir === null ? null : path)?.getBoundingClientRect();
    return row !== undefined && row.bottom > top && row.top < bottom;
  });
};

const OfferPanel = ({ offer }: { offer: Offer }): ReactNode => {
  const { swaps, same, near } = offer.answer;
  const [open, setOpen] = useState(false);
  const [wasOpened, setWasOpened] = useState(false);
  const [edge, setEdge] = useState<"bottom" | "top">("bottom");
  const panel = useRef<HTMLElement>(null);
  useDismissible(open, dropSameEditMarks);

  const look = (): void => {
    setOpen(!open);
    setWasOpened(true);
  };
  const go = async (place: SameEditPlace): Promise<void> => {
    // The list lies over the middle of the diff, where the line is about to be.
    setOpen(false);
    setEdge("bottom");
    await goToSameEdit(offer.marked.scope, place);
    // The last lines of a file cannot be scrolled up from under the panel: it goes, not they.
    if (panel.current !== null && isOver(panel.current, place)) setEdge("top");
  };

  const at = offerRecipe({ edge });
  return (
    <section ref={panel} aria-label="The same change in other places" className={at.panel}>
      <div className={classes.head}>
        <div className={classes.words}>
          <Text role="status" size="caption" weight="medium" tabular>
            The same change, and nothing else, is in {same.length} other{" "}
            {same.length === 1 ? "place" : "places"}
          </Text>
        </div>
        <div className={classes.actions}>
          <Button variant="ghost" size="sm" aria-expanded={open} onClick={look}>
            Look
          </Button>
          <Button size="sm" onClick={() => void markSameEdits(offer)}>
            Mark all reviewed
          </Button>
          <IconButton
            variant="ghost"
            size="xs"
            icon={<X size={14} aria-hidden="true" />}
            aria-label="Close"
            onClick={() => dropSameEditMarks()}
          />
        </div>
        <div className={classes.names}>
          {swaps.map(({ from, to }, index) => (
            // One name can become two others.
            <span key={JSON.stringify([from, to])}>
              {from} → {to}
              {index < swaps.length - 1 && ","}
            </span>
          ))}
        </div>
      </div>
      {/* Kept once it was opened: Look comes back to where the reader was in it. */}
      {wasOpened && (
        <PlaceList
          className={at.list}
          same={same}
          near={near}
          hidden={!open}
          onGo={(place) => void go(place)}
        />
      )}
    </section>
  );
};

/** Asks about the marks that still are of what is on screen, at each revision of the review. */
const Offers = (): ReactNode => {
  const pr = useUi((state) => state.pr);
  const marks = useUi((state) => state.sameEditMarks);
  const view = useUi(
    useShallow(({ scope, activeCommit, hideWhitespace }) => ({
      scope,
      activeCommit,
      hideWhitespace,
    })),
  );
  const session = useCachedSession(pr);
  // Read by the binding a mark was made under (`isStillShown`), whenever the PR's moves.
  useActing(pr);
  const revision = reviewRevisionOf(session, usePendingReview(pr), marks);
  const shown = marks.filter((marked) => isStillShown(marked, { pr, ...view }, session));
  const answers = useQueries({ queries: shown.map((marked) => sameEditsQuery(marked, revision)) });
  const { offer, spent } = chooseOffer(shown, answers, revision);

  useEffect(() => {
    const gone = new Set(
      marks.filter((marked) => !shown.includes(marked) || spent.includes(marked)),
    );
    if (gone.size > 0) dropSameEditMarks((marked) => gone.has(marked));
    if (offer !== null && !offer.marked.isOffered) noteSameEditOffered(offer.marked);
  });

  // Another offer is another panel: a press that began on this one's buttons ends on nothing.
  return offer && <OfferPanel key={`${offer.marked.at}:${offer.revision}`} offer={offer} />;
};

/**
 * After a mark on a change that only swaps names: the other places with the same change, to look
 * at or to mark together. It belongs to the view, the versions and the reviewer of the mark.
 */
export const SameEditOffer = (): ReactNode =>
  useUi((state) => state.sameEditMarks.length > 0) && <Offers />;

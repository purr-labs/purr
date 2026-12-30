import { useEffect, useState, type ReactNode } from "react";
import type { PrLocated, SameEditPlace, SameEditsPayload } from "@purr/api-types";
import { useQuery } from "@tanstack/react-query";
import { X } from "lucide-react";
import { sva } from "styled-system/css";

import { Button, IconButton, ListRow, Text } from "@/ui";
import { goToSameEdit, markSameEdits } from "../actions.ts";
import { useDismissible } from "../lib/dismissStack.ts";
import { placesByFile, type MarkedEdit } from "../lib/sameEdits.ts";
import { sameEditsQuery } from "../queries/sameEdits.ts";
import { useSnapshotId } from "../queries/session.ts";
import { closeSameEditOffer, useUi } from "../store.ts";

const offerRecipe = sva({
  slots: ["panel", "head", "words", "names", "actions", "list", "group", "file", "line", "code"],
  base: {
    panel: {
      position: "fixed",
      // oxlint-disable-next-line @pandacss/prefer-token -- clear of the toast, whose Undo stays in reach
      bottom: "[60px]",
      // oxlint-disable-next-line @pandacss/prefer-token -- viewport centering offset, not a spacing token
      left: "[50%]",
      transform: "[translateX(-50%)]",
      zIndex: "overlay",
      boxSizing: "border-box",
      width: "[560px]",
      maxWidth: "[calc(100vw - 32px)]",
      // The list opens above the words and the buttons, which stay where they are.
      display: "flex",
      flexDirection: "column-reverse",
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
      borderBottomWidth: "1px",
      borderBottomStyle: "solid",
      borderBottomColor: "hairline",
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
  same,
  near,
  hidden,
  onGo,
}: Pick<SameEditsPayload, "same" | "near"> & {
  hidden: boolean;
  onGo: (place: SameEditPlace) => void;
}): ReactNode => (
  <div className={classes.list} hidden={hidden}>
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

const Offer = ({ pr, marked }: { pr: PrLocated; marked: MarkedEdit }): ReactNode => {
  const { data } = useQuery(sameEditsQuery(pr, marked));
  const [open, setOpen] = useState(false);
  const [wasOpened, setWasOpened] = useState(false);
  useDismissible(open, closeSameEditOffer);
  const isDone = data?.same.length === 0;
  // The last of them was marked by hand.
  useEffect(() => {
    if (isDone) closeSameEditOffer();
  }, [isDone]);
  if (data === undefined || isDone) return null;

  const { swaps, same, near } = data;
  const look = (): void => {
    setOpen(!open);
    setWasOpened(true);
  };
  const go = (place: SameEditPlace): void => {
    // The list lies over the middle of the diff, where the line is about to be.
    setOpen(false);
    goToSameEdit(marked.scope, place);
  };
  return (
    <section aria-label="The same change in other places" className={classes.panel}>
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
          <Button size="sm" onClick={() => void markSameEdits(marked.scope, data)}>
            Mark all reviewed
          </Button>
          <IconButton
            variant="ghost"
            size="xs"
            icon={<X size={14} aria-hidden="true" />}
            aria-label="Close"
            onClick={closeSameEditOffer}
          />
        </div>
        <div className={classes.names}>
          {swaps.map(({ from, to }, index) => (
            <span key={from}>
              {from} → {to}
              {index < swaps.length - 1 && ","}
            </span>
          ))}
        </div>
      </div>
      {/* Kept once it was opened: Look comes back to where the reader was in it. */}
      {wasOpened && <PlaceList same={same} near={near} hidden={!open} onGo={go} />}
    </section>
  );
};

/**
 * After a mark on a change that only swaps names: the other places with the same change, to look
 * at or to mark together. It belongs to the view and the versions the mark was made in.
 */
export const SameEditOffer = (): ReactNode => {
  const pr = useUi((state) => state.pr);
  const marked = useUi((state) => state.sameEditOffer);
  const scope = useUi((state) => state.scope);
  const isCommitTab = useUi((state) => state.activeCommit !== null);
  const snapshotId = useSnapshotId(pr);
  const isHere =
    !isCommitTab &&
    marked !== null &&
    marked.prKey === pr?.locator &&
    marked.scope === scope &&
    marked.snapshotId === snapshotId;

  useEffect(() => {
    if (marked !== null && !isHere) closeSameEditOffer();
  }, [marked, isHere]);

  return isHere ? <Offer pr={pr} marked={marked} /> : null;
};

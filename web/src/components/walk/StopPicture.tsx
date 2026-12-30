// The picture over the code of a stop. What it takes is taken from the code, so it can be hidden,
// and one that would leave too little of the code starts folded: a line says where the reader is.
import type { WalkPicture } from "@purr/api-types";
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
  type RefObject,
} from "react";
import { flushSync } from "react-dom";
import { css, cva } from "styled-system/css";

import { Button, Segmented, Text } from "@/ui";
import { shiftPane } from "../../lib/paneHolds.ts";
import { PICTURE_ROOM_ATTRIBUTE, revealInPicture } from "../../lib/pictureScroll.ts";
import type { PictureMark } from "../../lib/walkPicture.ts";
import { useConsumerSession } from "../../queries.ts";
import type { DocumentStop } from "../../shownStop.ts";
import { setShowWalkPicture, useUi } from "../../store.ts";
import { choosePicture, type WalkView } from "../../walk.ts";
import {
  openMark,
  picturesOver,
  useMarkStates,
  usePictureOver,
  usePlaceIn,
  usePlaceNow,
  type PlaceInPicture,
} from "../../walkPictures.ts";
import { Picture } from "./pictures/Picture.tsx";

/** The most of the panel that the header may take with a picture in it. */
const MOST = 0.58;
/** A folded picture opens by itself only with this much to spare, in pixels: never back and forth. */
const SPARE = 8;

const ROOM_PROP = { [PICTURE_ROOM_ATTRIBUTE]: "" } as const;

const roomRecipe = cva({
  base: { minHeight: "[0]" },
  variants: {
    isOpen: {
      // It gives way before the words do, and what does not fit scrolls in here.
      true: { flexShrink: "[1000]", overflowY: "auto", overflowX: "hidden" },
      false: { flex: "none", position: "relative" },
    },
    // A cut with no line under it would look like the end of the picture.
    isCut: {
      true: {
        borderBottomWidth: "1px",
        borderBottomStyle: "solid",
        borderBottomColor: "border",
      },
      false: {},
    },
  },
});

/** A folded picture keeps its width and is drawn, unseen: that says when there is room for it. */
const contentRecipe = cva({
  base: {},
  variants: {
    isOpen: {
      true: {},
      false: { visibility: "hidden", position: "absolute", insetInline: "0", top: "0" },
    },
  },
});

const foldClass = css({ height: "[0]", overflow: "hidden", position: "relative" });

const tabsClass = css({
  flex: "none",
  overflowX: "auto",
  scrollbarWidth: "none",
  "& button > span": {
    maxWidth: "[240px]",
    overflow: "hidden",
    textOverflow: "ellipsis",
  },
});

/** What the reader is told in one line where the picture is folded. */
const wordsFor = ({ name, isTest }: PlaceInPicture): ReactNode =>
  name === null ? (
    "Not in the picture"
  ) : (
    <>
      {isTest ? "You are at a test of: " : "You are here: "}
      <b>{name}</b>
    </>
  );

interface PictureOver {
  picture: WalkPicture | null;
  isOpen: boolean;
  /** Whether it is folded for want of room, and not hidden by the reader. */
  isFolded: boolean;
  /** Whether it is open though not all of it can be seen. */
  isCut: boolean;
  room: RefObject<HTMLDivElement | null>;
  content: RefObject<HTMLDivElement | null>;
  show: () => void;
}

/** Whether the header with all of its picture takes too much of the panel around it. */
const isTooHigh = (
  header: HTMLElement,
  words: HTMLElement,
  room: HTMLElement,
  content: HTMLElement,
  wasTooHigh: boolean,
): boolean => {
  const panel = header.parentElement?.clientHeight ?? 0;
  const rest = header.offsetHeight - room.offsetHeight - words.clientHeight + words.scrollHeight;
  return rest + content.offsetHeight > panel * MOST - (wasTooHigh ? SPARE : 0);
};

/** The picture over `stop`, and whether there is room for it. */
export const usePicture = (
  view: WalkView,
  stop: string,
  header: RefObject<HTMLElement | null>,
  words: RefObject<HTMLElement | null>,
): PictureOver => {
  const picture = usePictureOver(view, stop);
  const isWanted = useUi((state) => state.showWalkPicture);
  const room = useRef<HTMLDivElement>(null);
  const content = useRef<HTMLDivElement>(null);
  const [tooHigh, setTooHigh] = useState(false);
  // One the reader opened though it takes much.
  const [asked, setAsked] = useState<string | null>(null);
  const id = picture?.id ?? null;
  const measured = useRef(tooHigh);

  useLayoutEffect(() => {
    if (id === null || !isWanted || typeof ResizeObserver === "undefined") return undefined;
    const measure = (): void => {
      if (!header.current || !words.current || !room.current || !content.current) return;
      const is = isTooHigh(
        header.current,
        words.current,
        room.current,
        content.current,
        measured.current,
      );
      if (is === measured.current) return;
      measured.current = is;
      setTooHigh(is);
    };
    let isGone = false;
    // Once the picture has settled on its own layout, and still before the browser paints.
    queueMicrotask(() => {
      if (!isGone) flushSync(measure);
    });
    const observer = new ResizeObserver(measure);
    for (const box of [header.current?.parentElement, header.current, content.current]) {
      if (box) observer.observe(box);
    }
    return () => {
      isGone = true;
      observer.disconnect();
    };
  }, [id, stop, isWanted, header, words]);

  const isFolded = isWanted && tooHigh && asked !== id;
  const show = useCallback(() => {
    setAsked(id);
    setShowWalkPicture(true);
  }, [id]);
  const isOpen = id !== null && isWanted && !isFolded;
  return { picture, isOpen, isFolded, isCut: isOpen && tooHigh, room, content, show };
};

/** Hides the picture, for every walkthrough, or shows it. */
export const PictureToggle = ({ picture, isOpen, show }: PictureOver): ReactNode =>
  picture === null ? null : (
    <Button size="sm" variant="ghost" onClick={isOpen ? () => setShowWalkPicture(false) : show}>
      {isOpen ? "Hide picture" : "Show picture"}
    </Button>
  );

export const StopPicture = ({
  view,
  stop,
  panelId,
  over: { picture, isOpen, isFolded, isCut, room, content },
}: {
  view: WalkView;
  stop: string;
  panelId: string;
  over: PictureOver;
}): ReactNode => {
  const all = useMemo(() => picturesOver(view.walk, stop), [view.walk, stop]);
  const options = useMemo(
    () => all.map(({ id, name }) => ({ value: id, label: <span>{name}</span>, tooltip: name })),
    [all],
  );
  const place = usePlaceNow(view, picture, stop, panelId);
  if (picture === null) return null;
  const isDrawn = isOpen || isFolded;
  return (
    <>
      {isDrawn && all.length > 1 && (
        <div className={tabsClass}>
          <Segmented
            size="mini"
            aria-label="Pictures"
            value={picture.id}
            options={options}
            onValueChange={(id) => choosePicture(view, id)}
          />
        </div>
      )}
      <div ref={room} className={roomRecipe({ isOpen, isCut })} {...(isOpen ? ROOM_PROP : {})}>
        {isFolded && place !== null && (
          <Text as="p" truncate data-walk-here="" title={place.name ?? undefined}>
            {wordsFor(place)}
          </Text>
        )}
        {isDrawn && (
          <div className={isOpen ? undefined : foldClass} inert={!isOpen}>
            <div ref={content} className={contentRecipe({ isOpen })}>
              <Drawn view={view} picture={picture} stop={stop} panelId={panelId} isOpen={isOpen} />
            </div>
          </div>
        )}
      </div>
    </>
  );
};

const Drawn = ({
  view,
  picture,
  stop,
  panelId,
  isOpen,
}: {
  view: WalkView;
  picture: WalkPicture;
  stop: string;
  panelId: string;
  isOpen: boolean;
}): ReactNode => {
  const states = useMarkStates(view, picture, stop, panelId);
  const stateOf = useCallback((mark: PictureMark) => states.get(mark) ?? "none", [states]);
  const onOpen = useCallback<Parameters<typeof Picture>[0]["onOpen"]>(
    (places, mark) => openMark(view, picture, { stop, panelId }, places, mark),
    [view, picture, stop, panelId],
  );
  const here = useMemo(
    () => [...states].find(([, state]) => state === "here")?.[0] ?? null,
    [states],
  );
  const hereRef = useRef<HTMLButtonElement>(null);
  const root = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!isOpen || here === null) return undefined;
    const reveal = (): void => {
      if (hereRef.current) revealInPicture(hereRef.current);
    };
    reveal();
    // Another layout of the picture has the mark somewhere else.
    if (typeof ResizeObserver === "undefined" || !root.current) return undefined;
    const observer = new ResizeObserver(reveal);
    observer.observe(root.current);
    return () => observer.disconnect();
  }, [here, isOpen]);
  return (
    <div ref={root}>
      <Picture picture={picture} stateOf={stateOf} onOpen={onOpen} hereRef={hereRef} />
    </div>
  );
};

/**
 * Keeps the code where it is on screen while the header over it grows and shrinks: a picture that
 * comes, folds, turns, or gives way to another. Going to another stop is no such change: its page
 * begins at its top.
 */
export const useStillCode = (
  header: RefObject<HTMLElement | null>,
  panelId: string,
  stop: string,
): void => {
  useLayoutEffect(() => {
    if (!header.current || typeof ResizeObserver === "undefined") return undefined;
    let before: number | null = null;
    const observer = new ResizeObserver(([entry]) => {
      const height = entry?.borderBoxSize[0]?.blockSize;
      if (height === undefined) return;
      if (before !== null) shiftPane(panelId, height - before);
      before = height;
    });
    observer.observe(header.current, { box: "border-box" });
    return () => observer.disconnect();
  }, [header, panelId, stop]);
};

const inPictureClass = css({
  // The name of the file goes first, then this.
  flex: "[0 1 auto]",
  minWidth: "[0]",
  maxWidth: "[50%]",
  overflow: "hidden",
  textOverflow: "ellipsis",
  fontSize: "caption",
  color: "text.muted",
  "& b": { color: "text", fontWeight: "semibold" },
});

/** Beside the name of a file: what the picture over it calls it. */
export const InPicture = ({
  at,
  path,
  panelId,
}: {
  at: DocumentStop;
  path: string;
  panelId: string;
}): ReactNode => {
  const scope = useUi((state) => state.scope);
  const isWanted = useUi((state) => state.showWalkPicture);
  const session = useConsumerSession();
  const picture = usePictureOver({ walk: at.walk, scope }, at.stop.id);
  // Where the change went is about all of it, and names no file.
  const own = isWanted && picture !== at.walk.overall ? picture : null;
  const place = usePlaceIn({ walk: at.walk, scope, session }, own, at.stop.id, path, panelId);
  if (place === null) return null;
  const { name, isTest } = place;
  return (
    <span data-in-picture="" className={inPictureClass} title={name ?? undefined}>
      {name === null ? (
        "Not in the picture"
      ) : (
        <>
          {isTest ? "Belongs to: " : "In the picture: "}
          <b>{name}</b>
        </>
      )}
    </span>
  );
};

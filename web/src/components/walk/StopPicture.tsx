// The picture over the code of a stop. What it takes is taken from the code, so it can be hidden,
// and one that would leave too little of the code starts folded: a line says where the reader is.
import type { WalkPicture, Walkthrough } from "@purr/api-types";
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
import { leastOfCode } from "../../lib/panels.ts";
import { PICTURE_ROOM_ATTRIBUTE, revealInPicture } from "../../lib/pictureScroll.ts";
import type { PictureMark } from "../../lib/walkPicture.ts";
import { stopsOf } from "../../lib/walkPath.ts";
import { walkStateIn } from "../../lib/walkState.ts";
import { currentNav } from "../../navTransaction.ts";
import { useConsumerSession } from "../../queries.ts";
import type { DocumentStop } from "../../shownStop.ts";
import { setShowWalkPicture, toast, useUi, type UiState } from "../../store.ts";
import type { WalkView } from "../../walk.ts";
import {
  dropGone,
  isOffered,
  offerAll,
  openMark,
  picturesOver,
  showPicture,
  useMarkStates,
  usePicturesOver,
  usePlaceIn,
  usePlaceNow,
  type PlaceInPicture,
} from "../../walkPictures.ts";
import { Picture } from "./pictures/Picture.tsx";

/** The most of the panel that the header may take with a picture in it, and without. */
const MOST = 0.58;
const MOST_FOLDED = 0.4;
/** What one that the reader opened gets of the panel at least, in pixels, or half where that is less. */
const LEAST = 200;
/** Less than this shows none of its marks: it stays folded then. */
const LEAST_SEEN = 64;
/** What the words over it keep then: one line, which scrolls. */
const WORDS_LEAST = 28;
/** The row with the name of a picture, or all their names, and the gap under it. */
const NAMES = 24;

const ROOM_PROP = { [PICTURE_ROOM_ATTRIBUTE]: "" } as const;

/** All that is of the picture. It gives way before the words of the part do. */
const pictureRecipe = cva({
  base: {
    flexShrink: "[1000]",
    minHeight: "[0]",
    display: "flex",
    flexDirection: "column",
    gap: "2",
  },
  variants: {
    isOpen: {
      true: {},
      // A line that has no room goes into a column that nobody sees, and none is cut in half.
      false: { flexWrap: "wrap", overflow: "hidden", "& > *": { width: "full" } },
    },
  },
});

const roomRecipe = cva({
  base: { minHeight: "[0]" },
  variants: {
    isOpen: {
      // What does not fit scrolls in here.
      true: { overflowY: "auto", overflowX: "hidden" },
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

/** A picture that comes later finds this row there, so that its name moves nothing. */
const namesClass = css({
  flex: "none",
  display: "flex",
  alignItems: "center",
  height: "[20px]",
  minWidth: "[0]",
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
  minWidth: "[0]",
  overflowX: "auto",
  scrollbarWidth: "none",
  "& button > span": {
    maxWidth: "[240px]",
    overflow: "hidden",
    textOverflow: "ellipsis",
  },
});

const FOLDED_WORDS = {
  here: "You are here: ",
  file: "In this file: ",
  test: "You are at a test of: ",
};

/** What the reader is told in one line where the picture is folded. */
const wordsFor = ({ name, how }: PlaceInPicture): ReactNode =>
  how === null ? (
    "This file is not in the picture."
  ) : (
    <>
      {FOLDED_WORDS[how]}
      <b>{name}</b>
    </>
  );

/** What the picture has over the code, in pixels. */
interface PictureRoom {
  /** How high the header was once this was set, and the most that it may be until the next time. */
  kept: number | null;
  /** The most that it may be with the picture open; null for what the page gives it. */
  most: number | null;
  /** The most that it may be without an open picture; null for what the page gives it. */
  folded: number | null;
  /** What the picture keeps of it, before the words over it do. */
  least: number;
  /** Whether all of it fits, only a part, or nothing that would be of use. */
  fits: "all" | "part" | "none";
  /** There is more of it than can be seen at once. */
  isCut: boolean;
}

const ALL: PictureRoom = {
  kept: null,
  most: null,
  folded: null,
  least: 0,
  fits: "all",
  isCut: false,
};

interface PictureOver {
  picture: WalkPicture | null;
  /** One that came while the reader is in this step, and none is shown. */
  waiting: WalkPicture | null;
  isOpen: boolean;
  /** Whether it is folded for want of room, and not hidden by the reader. */
  isFolded: boolean;
  /** The most that the header may take, in pixels; null for what the page gives it. */
  most: number | null;
  space: PictureRoom;
  whole: RefObject<HTMLDivElement | null>;
  room: RefObject<HTMLDivElement | null>;
  content: RefObject<HTMLDivElement | null>;
  show: () => void;
}

const pathIn = ({ panels }: Pick<UiState, "panels">, panelId: string): string | null =>
  panels.panels.find(({ id }) => id === panelId)?.path ?? null;

/** Whether a file of `stop` can have a tick that closes what is still open in it as well. */
const isWithOpen = (walk: Walkthrough, stop: string): boolean =>
  stopsOf(walk).some(({ id, files }) => id === stop && files.some(({ isLineless }) => isLineless));

/** What can be seen of what stands over the files of a stop, such as the names a group swaps. */
const aboveFiles = (pane: HTMLElement): number => {
  const head = pane.querySelector("[data-stop-head]")?.getBoundingClientRect();
  return head === undefined ? 0 : Math.max(0, head.bottom - pane.getBoundingClientRect().top);
};

/** What there is over the code in a panel, for as much of it as the code can spare. */
const roomIn = (
  header: HTMLElement,
  words: HTMLElement | null,
  whole: HTMLElement | null,
  content: HTMLElement | null,
  hasOpen: boolean,
): PictureRoom => {
  const panel = header.parentElement?.clientHeight ?? 0;
  if (panel === 0) return ALL;
  const pane = header.parentElement?.querySelector<HTMLElement>("[data-diff-root]");
  const beside = (header.nextElementSibling?.clientHeight ?? 0) - (pane?.clientHeight ?? 0);
  const most = panel - (pane ? beside + aboveFiles(pane) + leastOfCode(pane, hasOpen) : 0);
  // By all that is in the header: it can be cut itself while this is measured.
  const border = header.offsetHeight - header.clientHeight;
  const around =
    header.scrollHeight + border - (whole?.clientHeight ?? 0) - (words?.clientHeight ?? 0);
  // The title of the stop and the button are there in any case.
  const said = words?.scrollHeight ?? 0;
  const bare = around + Math.min(WORDS_LEAST, said);
  const folded = Math.max(bare, Math.min(Math.floor(panel * MOST_FOLDED), most));
  if (content === null) return { ...ALL, folded };
  const height = content.offsetHeight;
  if (around + said + NAMES + height <= Math.min(panel * MOST, most)) {
    return { ...ALL, folded };
  }
  const others = bare + NAMES;
  const wanted = Math.min(LEAST, Math.floor(panel / 2), height);
  const least = Math.min(wanted, most - others);
  return least < Math.min(LEAST_SEEN, height)
    ? { ...ALL, folded, fits: "none" }
    : {
        kept: null,
        folded,
        most: Math.min(most, Math.max(Math.floor(panel * MOST), others + wanted)),
        least,
        fits: "part",
        isCut: true,
      };
};

/**
 * The picture over `stop` in a panel. How much the header takes is set when the reader comes to a
 * step, asks for a picture or hides it, and when the panel gets another size. In between it only
 * ever gets lower, whatever is drawn in it: nothing comes over the lines they read.
 */
export const usePicture = (
  view: WalkView,
  stop: string,
  panelId: string,
  header: RefObject<HTMLElement | null>,
  words: RefObject<HTMLElement | null>,
): PictureOver => {
  const { walk } = view;
  const { picture, waiting, turn } = usePicturesOver(view, stop, panelId);
  const isWanted = useUi((state) => state.showWalkPicture);
  const path = useUi((state) => pathIn(state, panelId));

  // What there is once a jump leads into a step is for that step. Scrolling into the next file is
  // reading on: nothing comes over the lines then.
  const walkNow = useRef(walk);
  walkNow.current = walk;
  useLayoutEffect(() => {
    const at = { walk: walkNow.current, stop, panelId };
    if (!isOffered(at) || currentNav() !== null) offerAll(at);
  }, [stop, path, panelId]);
  useLayoutEffect(() => dropGone({ walk, stop, panelId }), [walk, stop, panelId]);

  const whole = useRef<HTMLDivElement>(null);
  const room = useRef<HTMLDivElement>(null);
  const content = useRef<HTMLDivElement>(null);
  const [space, setSpace] = useState(ALL);
  const isPressed = useRef(false);

  useLayoutEffect(() => {
    const own = header.current;
    const panel = own?.parentElement;
    if (!own || !panel || typeof ResizeObserver === "undefined") return undefined;
    let isSetting = true;
    let frame = 0;
    let size = "";
    const set = (change: Partial<PictureRoom>): void =>
      setSpace((old) => {
        const next = { ...old, ...change };
        const isSame =
          next.kept === old.kept &&
          next.most === old.most &&
          next.folded === old.folded &&
          next.least === old.least &&
          next.fits === old.fits &&
          next.isCut === old.isCut;
        return isSame ? old : next;
      });
    const measure = (): void => {
      const hasOpen = isWithOpen(walkNow.current, stop);
      const next = roomIn(own, words.current, whole.current, content.current, hasOpen);
      set(next);
      if (!isPressed.current || next.fits !== "none") return;
      isPressed.current = false;
      toast("There is no room for the picture here. Make the window higher to see it.");
    };
    /** From here on the header is no higher than it is now. */
    const keep = (): void => {
      const { height } = own.getBoundingClientRect();
      const isCut = (content.current?.offsetHeight ?? 0) > (room.current?.clientHeight ?? 0) + 1;
      if (height > 0) set({ kept: height, isCut });
    };
    const start = (): void => {
      isSetting = true;
      cancelAnimationFrame(frame);
      // The picture lays itself out in the meantime.
      frame = requestAnimationFrame(() => {
        isSetting = false;
        isPressed.current = false;
        keep();
      });
    };
    start();
    let isGone = false;
    // Once the picture has settled on its own layout, and still before the browser paints.
    queueMicrotask(() => {
      if (!isGone) flushSync(measure);
    });
    const observer = new ResizeObserver(() => {
      const now = `${String(panel.clientWidth)} ${String(panel.clientHeight)}`;
      if (size !== "" && now !== size) start();
      size = now;
      if (isSetting) flushSync(measure);
      else keep();
    });
    for (const box of [panel, own, content.current]) if (box) observer.observe(box);
    return () => {
      isGone = true;
      cancelAnimationFrame(frame);
      observer.disconnect();
    };
  }, [turn, isWanted, header, words, stop]);

  const next = picture ?? waiting;
  const show = useCallback(() => {
    if (next === null) return;
    isPressed.current = true;
    showPicture(view, { stop, panelId }, next.id, true);
    setShowWalkPicture(true);
  }, [view, stop, panelId, next]);
  const isAsked = useUi(
    (state) =>
      picture !== null &&
      (walkStateIn(state, view.scope, walk.conversation)?.tall.includes(picture.id) ?? false),
  );
  const isShown = picture !== null && isWanted;
  const { fits } = space;
  const isOpen = isShown && (fits === "all" || (fits === "part" && isAsked));
  const isFolded = isShown && !isOpen;
  const most = space.kept ?? (isOpen ? space.most : space.folded);
  return { picture, waiting, isOpen, isFolded, most, space, whole, room, content, show };
};

const toggleClass = css({
  flex: "none",
  // As wide as the longest of its words, there or not: they come and go beside words that wrap.
  width: "[104px]",
  display: "flex",
  justifyContent: "flex-end",
});

/** Hides the picture, for every walkthrough, or shows it. */
export const PictureToggle = ({ picture, waiting, isOpen, show }: PictureOver): ReactNode => {
  const isWanted = useUi((state) => state.showWalkPicture);
  const isReady = waiting !== null && isWanted;
  return (
    <div className={toggleClass}>
      {(picture ?? waiting) !== null && (
        <Button size="sm" variant="ghost" onClick={isOpen ? () => setShowWalkPicture(false) : show}>
          {isReady ? "Picture ready" : isOpen ? "Hide picture" : "Show picture"}
        </Button>
      )}
    </div>
  );
};

export const StopPicture = ({
  view,
  stop,
  panelId,
  over: { picture, isOpen, isFolded, space, whole, room, content },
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
  if (!isOpen && !isFolded) return null;
  return (
    <div
      ref={whole}
      className={pictureRecipe({ isOpen })}
      style={{ minHeight: isOpen ? NAMES + space.least : undefined }}
    >
      <div className={namesClass}>
        {all.length > 1 ? (
          <div className={tabsClass}>
            <Segmented
              size="mini"
              aria-label="Pictures"
              value={picture.id}
              options={options}
              onValueChange={(id) => showPicture(view, { stop, panelId }, id)}
            />
          </div>
        ) : (
          <Text tone="muted" truncate>
            {picture.name}
          </Text>
        )}
      </div>
      <div
        ref={room}
        className={roomRecipe({ isOpen, isCut: isOpen && space.isCut })}
        {...(isOpen ? ROOM_PROP : {})}
      >
        {isFolded && place !== null && (
          <Text as="p" truncate data-walk-here="" title={place.name ?? undefined}>
            {wordsFor(place)}
          </Text>
        )}
        <div className={isOpen ? undefined : foldClass} inert={!isOpen}>
          <div ref={content} className={contentRecipe({ isOpen })}>
            <Drawn
              view={view}
              picture={picture}
              stop={stop}
              panelId={panelId}
              room={isOpen ? room : null}
            />
          </div>
        </div>
      </div>
    </div>
  );
};

const Drawn = ({
  view,
  picture,
  stop,
  panelId,
  room,
}: {
  view: WalkView;
  picture: WalkPicture;
  stop: string;
  panelId: string;
  /** What the picture is seen through; null while it is folded. */
  room: RefObject<HTMLElement | null> | null;
}): ReactNode => {
  const states = useMarkStates(view, picture, stop, panelId);
  const stateOf = useCallback((mark: PictureMark) => states.get(mark) ?? "none", [states]);
  const onOpen = useCallback<Parameters<typeof Picture>[0]["onOpen"]>(
    (_, mark) => openMark(view, picture, { stop, panelId }, mark),
    [view, picture, stop, panelId],
  );
  const here = useMemo(
    () => [...states].find(([, state]) => state === "here" || state === "tested")?.[0] ?? null,
    [states],
  );
  const hereRef = useRef<HTMLButtonElement>(null);
  const root = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (room === null || !root.current) return undefined;
    const reveal = (): void => {
      // The keyboard is at one mark, and the next key is for that.
      const mark = root.current?.querySelector(":focus-visible") ?? hereRef.current;
      if (mark) revealInPicture(mark);
    };
    reveal();
    // Another layout of the picture, or less room for it, can leave the mark out of sight.
    if (typeof ResizeObserver === "undefined") return undefined;
    const observer = new ResizeObserver(reveal);
    for (const box of [root.current, room.current]) if (box) observer.observe(box);
    return () => observer.disconnect();
  }, [here, room]);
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
  // Cut before anything else beside the name of the file.
  flex: "[0 99999 auto]",
  minWidth: "[0]",
  maxWidth: "[50%]",
  overflow: "hidden",
  textOverflow: "ellipsis",
  fontSize: "caption",
  color: "text.muted",
  "& b": { color: "text", fontWeight: "semibold" },
});

/** The picture over the stop `at` that says something of each file under it; null for none. */
const useSpeaking = (at: DocumentStop | null, panelId: string): WalkPicture | null => {
  const scope = useUi((state) => state.scope);
  const isWanted = useUi((state) => state.showWalkPicture);
  const over = usePicturesOver(at === null ? null : { walk: at.walk, scope }, at?.stop.id, panelId);
  return isWanted ? over.picture : null;
};

export const useIsSpokenOf = (at: DocumentStop | null, panelId: string): boolean =>
  useSpeaking(at, panelId) !== null;

const HEAD_WORDS = { here: "In the picture: ", file: "In this file: ", test: "Belongs to: " };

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
  const session = useConsumerSession();
  const shown = useSpeaking(at, panelId);
  const place = usePlaceIn({ walk: at.walk, scope, session }, shown, at.stop.id, path, panelId);
  if (place === null) return null;
  const { name, how } = place;
  return (
    <span data-in-picture="" className={inPictureClass} title={name ?? undefined}>
      {how === null ? (
        "Not in the picture"
      ) : (
        <>
          {HEAD_WORDS[how]}
          <b>{name}</b>
        </>
      )}
    </span>
  );
};

/** Whether a picture over the stop `at` can say where its reader is. */
export const useIsPictured = (at: DocumentStop | null): boolean => {
  const isWanted = useUi((state) => state.showWalkPicture);
  return useMemo(
    () => at !== null && isWanted && picturesOver(at.walk, at.stop.id).length > 0,
    [at, isWanted],
  );
};

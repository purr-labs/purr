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
import { cssEscape } from "../../lib/cssEscape.ts";
import { shiftPane } from "../../lib/paneHolds.ts";
import { heightWithRows } from "../../lib/panels.ts";
import { PICTURE_ROOM_ATTRIBUTE, revealInPicture } from "../../lib/pictureScroll.ts";
import type { MarkState, PictureMark } from "../../lib/walkPicture.ts";
import { walkStateIn } from "../../lib/walkState.ts";
import { currentNav } from "../../navTransaction.ts";
import { useConsumerSession } from "../../queries.ts";
import type { DocumentStop } from "../../shownStop.ts";
import { setShowWalkPicture, useUi } from "../../store.ts";
import type { WalkView } from "../../walk.ts";
import {
  isOffered,
  offerAll,
  offerNow,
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

/** The most of the panel that the header may take with a picture in it. */
const MOST = 0.58;
/** A folded picture opens by itself only with this much to spare, in pixels: never back and forth. */
const SPARE = 8;
/** What one that the reader opened gets of the panel at least, in pixels, or half where that is less. */
const LEAST = 200;
/** Less than this shows none of its marks: it stays folded then. */
const LEAST_SEEN = 64;
/** What the words over it keep then: one line, which scrolls. */
const WORDS_LEAST = 28;
/** The rows of code that a reader keeps whatever they open. */
const ROWS_LEAST = 3;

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

/** How high a picture that is cut may be, none where that is 0, and the header with it, in pixels. */
interface CutRoom {
  header: number;
  picture: number;
}

interface PictureOver {
  picture: WalkPicture | null;
  /** One that came, or was drawn anew, while the reader is in this step, and is not shown. */
  waiting: WalkPicture | null;
  /** It is of other versions than the code under it. */
  isOld: boolean;
  isOpen: boolean;
  /** Whether it is folded for want of room, and not hidden by the reader. */
  isFolded: boolean;
  /** Whether the reader can have it open here. */
  hasRoom: boolean;
  /** Set while it is open though not all of it can be seen. */
  cut: CutRoom | null;
  room: RefObject<HTMLDivElement | null>;
  content: RefObject<HTMLDivElement | null>;
  /** What `waiting` is drawn in, unseen, where it is another drawing of `picture`. */
  next: RefObject<HTMLDivElement | null>;
  show: () => void;
}

interface HeaderParts {
  header: HTMLElement;
  words: HTMLElement;
  room: HTMLElement;
  content: HTMLElement;
}

/** Null while the header with all of its picture leaves the code enough of the panel around it. */
const cutRoomOf = (
  { header, words, room, content }: HeaderParts,
  codeLeast: number,
  wasTooHigh: boolean,
): CutRoom | null => {
  const panel = header.parentElement?.clientHeight ?? 0;
  if (panel === 0) return null;
  const most = panel - codeLeast;
  const around = header.offsetHeight - room.offsetHeight - words.clientHeight;
  const whole = around + words.scrollHeight + content.offsetHeight;
  if (whole <= Math.min(panel * MOST, most) - (wasTooHigh ? SPARE : 0)) return null;
  const others = around + Math.min(WORDS_LEAST, words.scrollHeight);
  const least = Math.min(LEAST, Math.floor(panel / 2), content.offsetHeight);
  const picture = Math.min(least, most - others);
  return picture < Math.min(LEAST_SEEN, content.offsetHeight)
    ? { header: 0, picture: 0 }
    : { header: Math.min(most, Math.max(Math.floor(panel * MOST), others + least)), picture };
};

/** What the code under `header` needs, for the file at `path`, with what else is over it. */
const codeLeastOf = (header: HTMLElement, path: string | null): number => {
  const pane = header.parentElement?.querySelector<HTMLElement>("[data-diff-root]");
  if (!pane) return 0;
  const section =
    path === null
      ? null
      : pane.querySelector<HTMLElement>(`[data-section-path="${cssEscape(path)}"]`);
  const over = (header.nextElementSibling?.clientHeight ?? 0) - pane.clientHeight;
  // One more: the first and the last of them are cut at most places of the page.
  return over + heightWithRows(section, pane.getBoundingClientRect(), ROWS_LEAST + 1);
};

/** The picture over `stop` in a panel, and whether there is room for it. */
export const usePicture = (
  view: WalkView,
  stop: string,
  panelId: string,
  header: RefObject<HTMLElement | null>,
  words: RefObject<HTMLElement | null>,
): PictureOver => {
  const { walk } = view;
  const { picture, waiting, isOld } = usePicturesOver(view, stop, panelId);
  const isWanted = useUi((state) => state.showWalkPicture);
  const path = useUi(({ panels }) => panels.panels.find(({ id }) => id === panelId)?.path ?? null);

  // What there is once a jump leads into a step is for that step. Scrolling into the next file is
  // reading on: nothing comes over the lines then.
  const walkNow = useRef(walk);
  walkNow.current = walk;
  useLayoutEffect(() => {
    const at = { walk: walkNow.current, stop, panelId };
    if (!isOffered(at) || currentNav() !== null) offerAll(at);
  }, [stop, path, panelId]);

  const room = useRef<HTMLDivElement>(null);
  const content = useRef<HTMLDivElement>(null);
  const [cut, setCut] = useState<CutRoom | null>(null);
  const id = picture?.id ?? null;
  const isAsked = useUi(
    (state) =>
      id !== null &&
      (walkStateIn(state, view.scope, walk.conversation)?.tall.includes(id) ?? false),
  );
  const measured = useRef(cut);

  useLayoutEffect(() => {
    if (id === null || !isWanted || typeof ResizeObserver === "undefined") return undefined;
    const measure = (): void => {
      if (!header.current || !words.current || !room.current || !content.current) return;
      const parts = {
        header: header.current,
        words: words.current,
        room: room.current,
        content: content.current,
      };
      const { current: old } = measured;
      const is = cutRoomOf(parts, codeLeastOf(parts.header, path), old !== null);
      if (is?.header === old?.header && is?.picture === old?.picture) return;
      measured.current = is;
      setCut(is);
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
  }, [id, stop, path, isWanted, header, words]);

  const toShow = waiting?.id ?? id;
  const show = useCallback(() => {
    if (toShow === null) return;
    showPicture(view, { stop, panelId }, toShow, true);
    setShowWalkPicture(true);
  }, [view, stop, panelId, toShow]);
  const hasRoom = cut === null || cut.picture > 0;
  const isFolded = isWanted && cut !== null && !(isAsked && hasRoom);
  const isOpen = id !== null && isWanted && !isFolded;

  // Another drawing of the same picture is shown at once where that takes nothing from the code.
  const next = useRef<HTMLDivElement>(null);
  const isCut = cut !== null;
  useLayoutEffect(() => {
    if (waiting === null || waiting.id !== id) return undefined;
    const take = (): void => offerNow({ walk, stop, panelId }, waiting.id);
    if (!isWanted) {
      take();
      return undefined;
    }
    if (typeof ResizeObserver === "undefined") return undefined;
    const compare = (): void => {
      if (!next.current || !content.current) return;
      const more = next.current.offsetHeight - content.current.offsetHeight;
      // A folded one that is less high now could open by itself.
      if (isFolded ? more >= 0 : isCut || more <= 0) take();
    };
    let isGone = false;
    queueMicrotask(() => {
      if (!isGone) flushSync(compare);
    });
    const observer = new ResizeObserver(compare);
    if (next.current) observer.observe(next.current);
    return () => {
      isGone = true;
      observer.disconnect();
    };
  }, [walk, waiting, id, stop, panelId, isWanted, isFolded, isCut]);
  return {
    picture,
    waiting,
    isOld,
    isOpen,
    isFolded,
    hasRoom,
    cut: isOpen ? cut : null,
    room,
    content,
    next,
    show,
  };
};

const toggleClass = css({
  flex: "none",
  // As wide as the longest of its words, there or not: they come and go beside words that wrap.
  width: "[104px]",
  display: "flex",
  justifyContent: "flex-end",
});

/** Hides the picture, for every walkthrough, or shows it. */
export const PictureToggle = ({
  picture,
  waiting,
  isOpen,
  hasRoom,
  show,
}: PictureOver): ReactNode => {
  const isWanted = useUi((state) => state.showWalkPicture);
  const isReady = waiting !== null && isWanted;
  const words = isReady ? "Picture ready" : isOpen ? "Hide picture" : "Show picture";
  // One that cannot be opened here has no button that says so.
  const isThere = isReady || isOpen || (picture !== null && (hasRoom || !isWanted));
  return (
    <div className={toggleClass}>
      {isThere && (
        <Button
          size="sm"
          variant="ghost"
          onClick={isOpen && !isReady ? () => setShowWalkPicture(false) : show}
        >
          {words}
        </Button>
      )}
    </div>
  );
};

export const StopPicture = ({
  view,
  stop,
  panelId,
  over: { picture, waiting, isOld, isOpen, isFolded, cut, room, content, next },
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
  const place = usePlaceNow(view, isOld ? null : picture, stop, panelId);
  if (picture === null) return null;
  const isDrawn = isOpen || isFolded;
  return (
    <>
      {isDrawn && (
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
      )}
      <div
        ref={room}
        className={roomRecipe({ isOpen, isCut: cut !== null })}
        style={cut === null ? undefined : { minHeight: cut.picture }}
        {...(isOpen ? ROOM_PROP : {})}
      >
        {isFolded && place !== null && (
          <Text as="p" truncate data-walk-here="" title={place.name ?? undefined}>
            {wordsFor(place)}
          </Text>
        )}
        {isDrawn && (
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
            {waiting?.id === picture.id && (
              <div className={foldClass} inert>
                <div ref={next} className={contentRecipe({ isOpen: false })}>
                  <Picture picture={waiting} stateOf={noState} onOpen={opensNothing} />
                </div>
              </div>
            )}
          </div>
        )}
      </div>
    </>
  );
};

const noState = (): MarkState => "none";
const opensNothing = (): void => {};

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
  flex: "[0 1 auto]",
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
  return isWanted && !over.isOld ? over.picture : null;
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

/**
 * Keeps the lines where they are while the heads over them come to say something of the picture, or
 * no longer do, for which each has a line more on a narrow page.
 */
export const useStillHeads = (
  tail: RefObject<HTMLElement | null>,
  at: DocumentStop | null,
  panelId: string,
): void => {
  const isSpokenOf = useIsSpokenOf(at, panelId);
  const stop = at?.stop.id ?? null;
  const before = useRef({ stop, isSpokenOf });
  useLayoutEffect(() => {
    const { current: old } = before;
    before.current = { stop, isSpokenOf };
    if (old.stop !== stop || old.isSpokenOf === isSpokenOf) return undefined;
    if (!tail.current || typeof ResizeObserver === "undefined") return undefined;
    // Once it is laid out, and before the browser paints.
    const observer = new ResizeObserver(() => {
      observer.disconnect();
      shiftPane(panelId, 0);
    });
    observer.observe(tail.current);
    return () => observer.disconnect();
  }, [tail, stop, isSpokenOf, panelId]);
};

/** Whether a picture over the stop `at` can say where its reader is. */
export const useIsPictured = (at: DocumentStop | null): boolean => {
  const isWanted = useUi((state) => state.showWalkPicture);
  return useMemo(
    () => at !== null && isWanted && picturesOver(at.walk, at.stop.id).length > 0,
    [at, isWanted],
  );
};

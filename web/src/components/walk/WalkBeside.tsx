// What a click in a picture shows over the page of a panel. The page stays as it was under it, so
// closing it is all it takes to be back at the same line.
import { useEffect, useMemo, useRef, type ReactNode } from "react";
import { css } from "styled-system/css";

import { useDismissible } from "../../lib/dismissStack.ts";
import type { WalkBeside } from "../../lib/walkState.ts";
import { onNavStart } from "../../navTransaction.ts";
import { toast, useUi } from "../../store.ts";
import { useWalkView, type WalkView } from "../../walk.ts";
import { besideIn, closeBeside, useBeside, type BesideNow } from "../../walkPictures.ts";
import { WalkPair } from "./WalkPair.tsx";
import { WalkPeek } from "./WalkPeek.tsx";

const areaClass = css({
  position: "relative",
  flex: "[1 1 0]",
  minHeight: "[0]",
  display: "flex",
  flexDirection: "column",
});

const pageClass = css({
  flex: "[1 1 0]",
  minHeight: "[0]",
  display: "flex",
  flexDirection: "column",
  "& > .diff": { flex: "[1 1 0]", minHeight: "[0]" },
});

const besideClass = css({
  position: "absolute",
  inset: "0",
  zIndex: "overlay",
  background: "bg",
  display: "flex",
  flexDirection: "column",
  outline: "none",
  // Where two do not fit even with their least, the rest of them is reached here.
  overflowY: "auto",
});

/** The page of a panel, `children`, and what is shown over it for now. */
export const BesideArea = ({
  panelId,
  children,
}: {
  panelId: string;
  children: ReactNode;
}): ReactNode => {
  const beside = useBeside(panelId);
  return (
    <div className={areaClass}>
      <div className={pageClass} inert={beside !== null}>
        {children}
      </div>
      {beside !== null && <Beside beside={beside} />}
    </div>
  );
};

const Beside = ({ beside }: { beside: WalkBeside }): ReactNode => {
  const walk = useWalkView();
  const stop = useUi(
    ({ panels }) => panels.panels.find(({ id }) => id === beside.panelId)?.stop?.id,
  );
  const view = walk?.view;
  // Its lines have the numbers of the versions it was opened in, and of no others.
  const now = useMemo(
    () => (view === undefined ? null : besideIn(view.walk, beside)),
    [view, beside],
  );
  const isGone = view === undefined || stop === undefined;
  const isLost = !isGone && now === null;
  useEffect(() => {
    if (isGone || isLost) closeBeside();
    if (isLost) toast("The code changed, so this place is not known any more.");
  }, [isGone, isLost]);
  if (walk === null || stop === undefined || now === null) return null;
  // Another one starts at its own first line, wherever the one before was scrolled to.
  const { id, revs } = now;
  return (
    <Over
      key={`${String(id)}:${revs.left}:${revs.right}`}
      beside={now}
      view={walk.view}
      isCurrent={walk.isCurrent}
      stop={stop}
    />
  );
};

const Over = ({
  beside: { title, ends },
  ...shared
}: {
  beside: BesideNow;
  view: WalkView;
  /** Whether `view` is of the versions there are now; else nothing here can go to its lines. */
  isCurrent: boolean;
  stop: string;
}): ReactNode => {
  const root = useRef<HTMLDivElement>(null);
  useDismissible(true, closeBeside);
  // Wherever the reader goes from here, they see that and not this.
  useEffect(() => onNavStart(closeBeside), []);
  // The keys that scroll are for these lines, and then go back to where they were.
  useEffect(() => {
    const before = document.activeElement;
    const own = root.current;
    own?.focus({ preventScroll: true });
    return () => {
      const isLost =
        document.activeElement === document.body || own?.contains(document.activeElement);
      if (isLost && before instanceof HTMLElement) before.focus({ preventScroll: true });
    };
  }, []);
  const [end, other] = ends;
  return (
    <div
      ref={root}
      role="region"
      aria-label={title}
      tabIndex={-1}
      data-walk-beside=""
      className={besideClass}
    >
      {end !== undefined && other === undefined ? (
        <WalkPeek end={end} {...shared} />
      ) : (
        <WalkPair ends={ends} {...shared} />
      )}
    </div>
  );
};

// What a click in a picture shows over the page of a panel. The page stays as it was under it, so
// closing it is all it takes to be back at the same line.
import { useEffect, useRef, type ReactNode } from "react";
import { css } from "styled-system/css";

import { useDismissible } from "../../lib/dismissStack.ts";
import type { WalkBeside as Beside } from "../../lib/walkState.ts";
import { onNavStart } from "../../navTransaction.ts";
import { useUi } from "../../store.ts";
import { useWalkView } from "../../walk.ts";
import { closeBeside, useBeside } from "../../walkPictures.ts";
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
      {beside !== null && <Over beside={beside} />}
    </div>
  );
};

const Over = ({ beside }: { beside: Beside }): ReactNode => {
  const { panelId, title, ends } = beside;
  const walk = useWalkView();
  const stop = useUi(({ panels }) => panels.panels.find(({ id }) => id === panelId)?.stop);
  const root = useRef<HTMLDivElement>(null);
  useDismissible(true, closeBeside);
  // Wherever the reader goes from here, they see that and not this.
  useEffect(() => onNavStart(closeBeside), []);
  const isGone = walk === null || stop === undefined;
  useEffect(() => {
    if (isGone) closeBeside();
  }, [isGone]);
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
  if (isGone) return null;
  const shared = { view: walk.view, isCurrent: walk.isCurrent, stop };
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

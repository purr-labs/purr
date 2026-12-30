// The one read of the walkthrough on screen, and of what is said about it, for all of the page.
import type { ReactNode } from "react";

import { ShownWalkContext, useReadShownWalk } from "../../queries/walkthrough.ts";
import { useReadWalkView, WalkViewContext } from "../../walk.ts";
import { TellingContext, useReadTelling } from "../../walkWriting.ts";

interface Props {
  children: ReactNode;
}

const ViewProvider = ({ children }: Props): ReactNode => (
  <WalkViewContext value={useReadWalkView()}>{children}</WalkViewContext>
);

const TellingProvider = ({ children }: Props): ReactNode => (
  <TellingContext value={useReadTelling()}>{children}</TellingContext>
);

export const WalkProvider = ({ children }: Props): ReactNode => (
  <ShownWalkContext value={useReadShownWalk()}>
    <ViewProvider>
      <TellingProvider>{children}</TellingProvider>
    </ViewProvider>
  </ShownWalkContext>
);

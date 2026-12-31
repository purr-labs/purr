import type { ReactNode } from "react";

import type { WalkEnd } from "../../lib/walkState.ts";
import type { WalkView } from "../../walk.ts";
import { WalkPeek } from "./WalkPeek.tsx";

/** The two ends of something, one above the other: an arrow's, or a change and its test. */
export const WalkPair = ({
  ends,
  ...shared
}: {
  ends: readonly WalkEnd[];
  view: WalkView;
  isCurrent: boolean;
  stop: string;
}): ReactNode =>
  ends.map((end, index) => <WalkPeek key={index} end={end} isOne={false} {...shared} />);

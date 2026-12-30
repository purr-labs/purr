import { Fragment, type ReactNode } from "react";
import { breaksIn } from "../../lib/walkPicture.ts";

/** Text that may wrap wherever the room for it was worked out to. */
export const Words = ({ children }: { children: string }): ReactNode =>
  breaksIn(children).map((part, index) => (
    // oxlint-disable-next-line react/no-array-index-key -- parts of one text, never moved
    <Fragment key={index}>
      {index > 0 && <wbr />}
      {part}
    </Fragment>
  ));

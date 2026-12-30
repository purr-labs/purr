// Test-only (Picture.browser.test.tsx builds it as the `purrPictureTest` script): one picture on a
// page of its own, below something to focus and above something to scroll to.

import { flushSync } from "react-dom";
import { createRoot } from "react-dom/client";
import type { WalkPicture } from "@purr/api-types";
import type { MarkState } from "../../../lib/walkPicture.ts";
import { Picture } from "./Picture.tsx";

const root = createRoot(document.body.appendChild(document.createElement("main")));
const noop = (): void => {};

/** Draws `picture` anew, with all its marks in one state. */
export const show = async (picture: WalkPicture, state: MarkState): Promise<void> => {
  flushSync(() => root.render(null));
  flushSync(() =>
    root.render(
      <>
        <button type="button">before</button>
        <Picture picture={picture} stateOf={() => state} onOpen={noop} />
        <button type="button">after</button>
        <div style={{ height: 2000 }} />
      </>,
    ),
  );
  await frames(3);
};

export const frames = async (count: number): Promise<void> => {
  for (let frame = 0; frame < count; frame += 1)
    await new Promise((resolve) => requestAnimationFrame(resolve));
};

// What React is asked while a pane is dragged. It draws nothing anew for a state that is the same,
// so only a count of the setter's own calls can tell that it is not called with every frame.
import { act, render } from "@testing-library/react";
import { expect, it, vi } from "vitest";
import { stubResizeObserver } from "../../../test/fixtures.tsx";
import { walkPictures } from "../../../test/walkPictures.ts";
import { FlowPicture } from "./FlowPicture.tsx";

const sets = vi.hoisted(() => vi.fn());

vi.mock("react", async (importOriginal) => {
  const actual = await importOriginal<typeof import("react")>();
  return {
    ...actual,
    useState: <T,>(initial: T | (() => T)) => {
      const [state, setState] = actual.useState(initial);
      const counted = actual.useCallback((next: T | ((state: T) => T)) => {
        sets(next);
        setState(next);
      }, []);
      return [state, counted];
    },
  };
});

it("sets no state for a resize that keeps the size of a flow", () => {
  const { resize } = stubResizeObserver();
  const { drawing } = walkPictures.find(({ id }) => id === "swapped")!;
  if (drawing.kind !== "flow") throw new Error("expected a flow");
  render(
    <div>
      <FlowPicture drawing={drawing} stateOf={() => "none"} onOpen={vi.fn()} />
    </div>,
  );
  sets.mockClear();
  act(() => resize(4000));
  expect(sets).toHaveBeenCalledTimes(1);
  for (const width of [3900, 3800, 3700]) act(() => resize(width));
  expect(sets).toHaveBeenCalledTimes(1);
});

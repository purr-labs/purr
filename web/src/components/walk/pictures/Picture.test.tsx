import { createRef } from "react";
import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { WalkPicture } from "@purr/api-types";
import { savedIn } from "../../../../../src/walkthrough/saved.ts";
import { marksOf, type MarkState, type PictureMark } from "../../../lib/walkPicture.ts";
import { stubResizeObserver } from "../../../test/fixtures.tsx";
import { walkPictures } from "../../../test/walkPictures.ts";
import { Picture } from "./Picture.tsx";

const pictureOf = (id: string): WalkPicture => walkPictures.find((one) => one.id === id)!;
const none = (): MarkState => "none";
/** `state` for the mark with these words. */
const only =
  (text: string, state: MarkState) =>
  (mark: PictureMark): MarkState =>
    mark.text === text ? state : "none";

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe("Picture", () => {
  it.each(walkPictures)(
    "opens the lines of each mark of $id, in the order they are read",
    (picture) => {
      const onOpen = vi.fn();
      render(<Picture picture={picture} stateOf={none} onOpen={onOpen} />);
      const buttons = within(screen.getByRole("group", { name: picture.name })).getAllByRole(
        "button",
      );
      for (const button of buttons) fireEvent.click(button);
      const open = marksOf(picture).flatMap(({ mark }) => (mark.at ? [[mark.at, mark]] : []));
      expect(onOpen.mock.calls).toEqual(open);
    },
  );

  it("draws what no code shows without a button, its words all the same", () => {
    render(<Picture picture={pictureOf("race")} stateOf={none} onOpen={vi.fn()} />);
    expect(screen.queryByRole("button", { name: /two own one job/ })).toBeNull();
    const item = screen
      .getAllByRole("listitem")
      .find(({ textContent }) => textContent.includes("own one job"))!;
    expect(item.textContent.replace(/\s+/g, " ")).toBe(
      "Second worker, before, time 6 to 7: two own one job, bad",
    );
  });

  it("says in words what is only to be seen", () => {
    const { rerender } = render(
      <Picture picture={pictureOf("swapped")} stateOf={none} onOpen={vi.fn()} />,
    );
    screen.getByRole("button", { name: "Sender, before: Checks only the length, bad" });
    screen.getByRole("button", { name: "Rule, now: The payment goes back, good, changed since" });
    screen.getByRole("button", { name: "The payment goes back to Takes the payment: returns it" });
    rerender(<Picture picture={pictureOf("path")} stateOf={none} onOpen={vi.fn()} />);
    screen.getByRole("button", { name: "Keeps the last list to New page: gets the kept list" });
    screen.getByRole("button", {
      name: "Browser: Underlines each line, outside the repository, opens the line that uses it",
    });
    rerender(<Picture picture={pictureOf("race")} stateOf={none} onOpen={vi.fn()} />);
    screen.getByRole("button", {
      name: "First worker, before and now, time 1 to 2: takes the lock",
    });
    rerender(<Picture picture={pictureOf("bytes")} stateOf={none} onOpen={vi.fn()} />);
    const kind = screen.getByRole("button", { name: "Header, now, 1 byte: kind" });
    // Its size is to be read as well: it is drawn wider than it is, for its words.
    within(kind).getByText("1 byte");
  });

  it("names each cell of a table that opens code by its row and column, even one without words", () => {
    const at = [{ path: "a.ts", side: "after" as const, from: 1, to: 2 }];
    const onOpen = vi.fn();
    const picture: WalkPicture = {
      id: "x",
      name: "Case by case",
      drawing: {
        kind: "table",
        columns: ["Who", "Then", "Now"],
        rows: [
          [{ text: "Reader" }, { text: "", at }, { text: "OK", at }],
          [{ text: "Writer" }, { text: "" }, { text: "OK", at }],
        ],
      },
    };
    render(<Picture picture={picture} stateOf={none} onOpen={onOpen} />);
    const names = screen.getAllByRole("button").map((button) => button.getAttribute("aria-label"));
    expect(names).toEqual(["Reader, Then: Open code", "Reader, Now: OK", "Writer, Now: OK"]);
    expect(screen.getAllByRole("button")[0]!.textContent).toBe("Open code");
    expect(screen.getAllByRole("cell")[2]!.textContent).toBe("");
  });

  it("promises to open code only while there is code to open, and says each thing once", () => {
    const picture: WalkPicture = {
      id: "x",
      name: "Where it goes",
      drawing: {
        kind: "flow",
        lanes: ["Browser"],
        boxes: [
          {
            id: "a",
            text: "draws",
            lane: 0,
            column: 0,
            when: "before",
            isOutside: true,
            isOld: true,
          },
        ],
        arrows: [],
      },
    };
    render(<Picture picture={picture} stateOf={none} onOpen={vi.fn()} />);
    const [item] = screen
      .getAllByRole("listitem")
      .filter(({ textContent }) => textContent.includes("draws"));
    for (const hidden of item!.querySelectorAll("[aria-hidden=true]")) hidden.remove();
    expect(item!.textContent).toBe("Browser, before: draws, outside the repository, changed since");
  });

  it("draws what is left of the pictures that were saved, once those that cannot be are out", () => {
    const span = (lane: number) => ({
      text: `in lane ${String(lane)}`,
      lane,
      start: lane * 2,
      end: lane * 2 + 2,
      when: "both",
    });
    const saved = (nth: number, name: string, spans: object[]) => ({
      kind: "result" as const,
      seq: nth,
      id: `add_picture-${String(nth)}`,
      type: "add_picture",
      version: 1,
      data: { part: 1, name, drawing: { kind: "timeline", lanes: ["One", "Two"], spans } },
    });
    const { parts } = savedIn([
      saved(1, "What happens when", [span(0), span(1)]),
      saved(2, "What happened then", [span(0), span(1), span(2)]),
    ]);
    for (const picture of parts.flatMap(({ pictures }) => pictures))
      render(<Picture picture={picture} stateOf={none} onOpen={vi.fn()} />);
    expect(screen.getAllByRole("group").map((group) => group.getAttribute("aria-label"))).toEqual([
      "What happens when",
    ]);
  });

  it("marks the place of the reader, and gives its button to the caller", () => {
    const here = createRef<HTMLButtonElement>();
    const at = (text: string) => (
      <Picture
        picture={pictureOf("race")}
        stateOf={only(text, "here")}
        onOpen={vi.fn()}
        hereRef={here}
      />
    );
    const { rerender } = render(at("takes the lock"));
    const first = screen.getByRole("button", { current: true });
    expect(first.textContent).toContain("you are here");
    expect(here.current).toBe(first);
    rerender(at("is refused"));
    expect(here.current).toBe(screen.getByRole("button", { current: true }));
    expect(here.current).not.toBe(first);
    rerender(at("nothing"));
    expect(here.current).toBeNull();
  });

  it("says which marks are reviewed, or in the same file", () => {
    const { rerender } = render(
      <Picture picture={pictureOf("cases")} stateOf={() => "done"} onOpen={vi.fn()} />,
    );
    for (const button of screen.getAllByRole("button"))
      expect(button.getAttribute("aria-label")).toMatch(/, reviewed$/);
    rerender(<Picture picture={pictureOf("cases")} stateOf={() => "inFile"} onOpen={vi.fn()} />);
    for (const button of screen.getAllByRole("button"))
      expect(button.getAttribute("aria-label")).toMatch(/, in this file$/);
  });

  it("draws a flow again only when another size of it fits", () => {
    const { resize } = stubResizeObserver();
    const stateOf = vi.fn(none);
    render(<Picture picture={pictureOf("swapped")} stateOf={stateOf} onOpen={vi.fn()} />);
    const widthOf = () =>
      screen
        .getAllByRole("listitem")
        .find(({ textContent }) => textContent.endsWith("Takes the payment"))!.style.width;
    const narrow = widthOf();
    act(() => resize(4000));
    const wide = widthOf();
    expect(Number.parseFloat(wide)).toBeGreaterThan(Number.parseFloat(narrow));
    stateOf.mockClear();
    for (const width of [3900, 3800, 3700]) act(() => resize(width));
    expect(widthOf()).toBe(wide);
    expect(stateOf).not.toHaveBeenCalled();
    act(() => resize(380));
    expect(widthOf()).toBe(narrow);
  });

  it("shows words as they are, whatever is in them", () => {
    const picture: WalkPicture = {
      id: "x",
      name: "Case by case",
      drawing: {
        kind: "table",
        columns: ["What", "Now"],
        rows: [[{ text: "<b>[a](b)</b>" }, { text: "1" }]],
      },
    };
    render(<Picture picture={picture} stateOf={none} onOpen={vi.fn()} />);
    expect(screen.getByRole("rowheader").textContent).toBe("<b>[a](b)</b>");
  });
});

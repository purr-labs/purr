import { afterEach, describe, expect, it, vi } from "vitest";
import { fireEvent, screen } from "@testing-library/react";
import { renderWithData, resetUi } from "../test/fixtures.tsx";
import { followCommentLinkTarget, RenderedMarkdown } from "./RenderedMarkdown.tsx";
import { useUi } from "../store.ts";

const FOOTNOTE_TEXT = "see[^1]\n\n[^1]: the note";

const block = (testId: string, text: string) => (
  <RenderedMarkdown
    source="published"
    text={text}
    incarnation={null}
    containerRef={() => {}}
    data-testid={testId}
  />
);

afterEach(() => {
  vi.restoreAllMocks();
  window.location.hash = "";
});

describe("RenderedMarkdown", () => {
  it("renders outside DiffPane, with alerts and footnotes", () => {
    resetUi({ scope: "head", path: null, booted: true });
    renderWithData(block("rendered", `> [!NOTE]\n> heads up\n\n${FOOTNOTE_TEXT}`));
    const root = screen.getByTestId("rendered");
    expect(screen.getByText("heads up")).toBeTruthy();
    expect(root.querySelector(".markdown-alert-note")).not.toBeNull();
    expect(root.querySelector("li[id^='user-content-fn-']")).not.toBeNull();
  });

  it("inline code with somewhere to go is a link, and no other code is", () => {
    resetUi({ scope: "head", path: null, booted: true });
    const follow = vi.fn();
    const text = "At `a.ts:1`, not `b.ts:2`.\n\n```\na.ts:1\n```\n\n[`a.ts:1`](https://x.test)";
    renderWithData(
      <RenderedMarkdown
        source="unpublished"
        text={text}
        incarnation={null}
        codeLinks={new Map([["a.ts:1", follow]])}
      />,
    );
    const links = [...document.querySelectorAll<HTMLElement>("code[role=link]")];
    expect(links.map((link) => link.textContent)).toEqual(["a.ts:1"]);
    expect(links[0]?.tabIndex).toBe(0);
    fireEvent.click(links[0]!);
    fireEvent.keyDown(links[0]!, { key: "Enter" });
    fireEvent.click(screen.getByText("b.ts:2"));
    expect(follow).toHaveBeenCalledTimes(2);
  });

  it("exports followCommentLinkTarget, a no-op for a conversation target", () => {
    expect(() => followCommentLinkTarget({ kind: "conversation" })).not.toThrow();
  });

  it("two blocks with [^1] each target their own footnote and backlink", () => {
    resetUi({ scope: "head", path: null, booted: true });
    renderWithData(
      <>
        {block("a", FOOTNOTE_TEXT)}
        {block("b", FOOTNOTE_TEXT)}
      </>,
    );
    const a = screen.getByTestId("a");
    const b = screen.getByTestId("b");
    const ids = [a, b].map((root) => {
      const ref = root.querySelector("sup a");
      const refTarget = ref?.getAttribute("href")?.slice(1) ?? "";
      const back = root.querySelector("li a[href^='#user-content-fnref-']");
      const backTarget = back?.getAttribute("href")?.slice(1) ?? "";
      expect(root.querySelector(`[id="${refTarget}"]`)).not.toBeNull();
      expect(root.querySelector(`[id="${backTarget}"]`)).toBe(ref);
      return [refTarget, backTarget];
    });
    expect(ids[0]![0]).not.toBe(ids[1]![0]);
    expect(ids[0]![1]).not.toBe(ids[1]![1]);
    const every = [...document.querySelectorAll("[id]")].map((n) => n.id);
    expect(new Set(every).size).toBe(every.length);
  });

  it("a footnote click scrolls within its block and leaves the hash and the PR alone", () => {
    resetUi({ scope: "head", path: null, booted: true });
    const scrolled: Element[] = [];
    Element.prototype.scrollIntoView = function (this: Element) {
      scrolled.push(this);
    };
    const before = useUi.getState();
    renderWithData(
      <>
        {block("a", FOOTNOTE_TEXT)}
        {block("b", FOOTNOTE_TEXT)}
      </>,
    );
    window.location.hash = "";
    const b = screen.getByTestId("b");
    const ref = b.querySelector("sup a")!;
    expect(fireEvent.click(ref)).toBe(false); // preventDefault was called
    expect(window.location.hash).toBe("");
    expect(useUi.getState()).toBe(before);
    expect(scrolled).toHaveLength(1);
    expect(scrolled[0]).toBe(b.querySelector("li[id^='user-content-fn-']"));
    const back = b.querySelector("li a[href^='#user-content-fnref-']")!;
    fireEvent.click(back);
    expect(scrolled[1]).toBe(ref.closest("sup")?.querySelector("a"));
    expect(window.location.hash).toBe("");
  });
});

describe("RenderedMarkdown re-render", () => {
  it("keeps the same footnote ids when the same body re-renders", () => {
    resetUi({ scope: "head", path: null, booted: true });
    const ui = (extra: string) => (
      <RenderedMarkdown
        source="published"
        text={FOOTNOTE_TEXT}
        incarnation={null}
        containerRef={() => {}}
        data-testid="r"
        data-extra={extra}
      />
    );
    const { rerender } = renderWithData(ui("1"));
    const root = screen.getByTestId("r");
    const note = root.querySelector("li[id^='user-content-fn-']");
    const id = note?.id;
    rerender(ui("2"));
    expect(screen.getByTestId("r").querySelector("li[id^='user-content-fn-']")).toBe(note);
    expect(note?.id).toBe(id);
  });
});

import { describe, expect, it } from "vitest";
import { screen } from "@testing-library/react";
import { renderWithData, resetUi } from "../test/fixtures.tsx";
import { followCommentLinkTarget, RenderedMarkdown } from "./RenderedMarkdown.tsx";

describe("RenderedMarkdown", () => {
  it("renders outside DiffPane, with alerts and footnotes", () => {
    resetUi({ scope: "head", path: null, booted: true });
    renderWithData(
      <RenderedMarkdown
        text={"> [!NOTE]\n> heads up\n\nsee[^1]\n\n[^1]: the note"}
        incarnation={null}
        containerRef={() => {}}
        data-testid="rendered"
      />,
    );
    const root = screen.getByTestId("rendered");
    expect(screen.getByText("heads up")).toBeTruthy();
    expect(root.querySelector(".markdown-alert-note")).not.toBeNull();
    expect(root.querySelector("#user-content-fn1")).not.toBeNull();
  });

  it("exports followCommentLinkTarget, a no-op for a conversation target", () => {
    expect(() => followCommentLinkTarget({ kind: "conversation" })).not.toThrow();
  });
});

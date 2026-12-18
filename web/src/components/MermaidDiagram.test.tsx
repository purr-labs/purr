import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { clearMermaidCache } from "../lib/mermaid.ts";
import { closeLightbox, useUi } from "../store.ts";
import { renderWithData } from "../test/fixtures.tsx";
import { useTheme } from "../theme.ts";
import { CommentBody } from "./DiffPane.tsx";
import { ImageLightbox } from "./ImageLightbox.tsx";
import { MarkdownEditor } from "./MarkdownEditor.tsx";
import { MermaidDiagram } from "./MermaidDiagram.tsx";

const initializeMock = vi.fn();
const renderMock = vi.fn();

vi.mock("mermaid", () => ({
  default: {
    initialize: (...args: unknown[]) => initializeMock(...args),
    render: (...args: unknown[]) => renderMock(...args),
  },
}));

describe("MermaidDiagram & prose fence integration", () => {
  beforeEach(() => {
    clearMermaidCache();
    initializeMock.mockReset();
    renderMock.mockReset();
    closeLightbox();
    useTheme.setState({
      pref: "light",
      effective: "light",
      lightFamily: "github-light",
      darkFamily: "github-dark",
    });
  });

  afterEach(() => {
    cleanup();
    closeLightbox();
  });

  it("renders a mermaid fence inside CommentBody, hides the raw pre, and toggles back to Source", async () => {
    renderMock.mockResolvedValue({
      svg: '<svg role="img" aria-label="flow"><text>Start -> End</text></svg>',
    });

    const body = "Intro\n\n```mermaid\ngraph TD\n  A[Start] --> B[End]\n```\n\nOutro";
    const { container } = renderWithData(
      <CommentBody source="published" incarnation={null} text={body} />,
    );

    await waitFor(() => {
      const svgWrap = container.querySelector("[data-mermaid-svg]");
      expect(svgWrap?.textContent).toContain("Start -> End");
    });

    const pre = container.querySelector("pre");
    expect(pre).not.toBeNull();
    expect(pre?.hidden).toBe(true);

    // Toggle to Source reveals the original <pre> without losing text.
    fireEvent.click(screen.getByRole("radio", { name: "Source" }));
    expect(pre?.hidden).toBe(false);
    expect(pre?.textContent).toContain("A[Start] --> B[End]");
    expect(container.querySelector("[data-mermaid-svg]")).toBeNull();

    // Toggle back to Diagram re-hides <pre> and shows the SVG immediately from cache.
    fireEvent.click(screen.getByRole("radio", { name: "Diagram" }));
    expect(pre?.hidden).toBe(true);
    expect(container.querySelector("[data-mermaid-svg]")?.textContent).toContain("Start -> End");
  });

  it("shows an error alert and reveals the raw source when Mermaid fails to parse", async () => {
    renderMock.mockRejectedValue(new Error("Parse error on line 1"));

    const { container } = renderWithData(
      <CommentBody
        source="published"
        incarnation={null}
        text={"```mermaid\nnot valid mermaid\n```"}
      />,
    );

    await waitFor(() => {
      expect(screen.getByRole("alert").textContent).toContain("Parse error on line 1");
    });

    const pre = container.querySelector("pre");
    expect(pre?.hidden).toBe(false);
    expect(pre?.textContent).toContain("not valid mermaid");
  });

  it("opens the sanitized SVG in ImageLightbox when clicking Expand", async () => {
    renderMock.mockResolvedValue({
      svg: "<svg><text>Diagram Zoom</text></svg>",
    });

    render(
      <>
        <MermaidDiagram source="graph LR\n  A --> B" title="Architecture" />
        <ImageLightbox />
      </>,
    );

    await waitFor(() => {
      expect(screen.getByRole("button", { name: "Expand Mermaid diagram" })).toBeTruthy();
    });

    fireEvent.click(screen.getByRole("button", { name: "Expand Mermaid diagram" }));

    const dialog = screen.getByRole("dialog", { name: "Enlarged image: Architecture" });
    expect(dialog.querySelector("[data-lightbox-svg]")?.textContent).toContain("Diagram Zoom");
    // No broken "Open external" link for inline SVG previews.
    expect(screen.queryByRole("link", { name: "Open original image in new tab" })).toBeNull();
    expect(useUi.getState().lightboxImage?.svgHtml).toContain("Diagram Zoom");
  });

  it("renders mermaid diagrams inside MarkdownEditor Preview tab", async () => {
    renderMock.mockResolvedValue({
      svg: "<svg><text>Preview Diagram</text></svg>",
    });

    const { container } = renderWithData(
      <MarkdownEditor defaultValue={"```mermaid\ngraph TD\n  X --> Y\n```"} />,
    );

    fireEvent.click(screen.getByRole("button", { name: "Preview" }));

    await waitFor(() => {
      expect(container.querySelector("[data-mermaid-svg]")?.textContent).toContain(
        "Preview Diagram",
      );
    });
  });

  it("re-renders with updated theme when app theme switches", async () => {
    renderMock
      .mockResolvedValueOnce({ svg: "<svg><text>Light Render</text></svg>" })
      .mockResolvedValueOnce({ svg: "<svg><text>Dark Render</text></svg>" });

    const { container } = render(<MermaidDiagram source="graph TD\n  A --> B" />);

    await waitFor(() => {
      expect(container.querySelector("[data-mermaid-svg]")?.textContent).toContain("Light Render");
    });

    useTheme.setState({ effective: "dark" });

    await waitFor(() => {
      expect(container.querySelector("[data-mermaid-svg]")?.textContent).toContain("Dark Render");
    });
    expect(renderMock).toHaveBeenCalledTimes(2);
  });

  it("assigns distinct SVG IDs when identical cached diagrams and lightbox are mounted simultaneously", async () => {
    renderMock.mockResolvedValue({
      svg: '<svg id="graph-1"><defs><marker id="arrow" /></defs><text>Same</text></svg>',
    });

    const { container } = render(
      <>
        <MermaidDiagram source="graph TD\n  A --> B" title="One" />
        <MermaidDiagram source="graph TD\n  A --> B" title="Two" />
        <ImageLightbox />
      </>,
    );

    await waitFor(() => {
      expect(container.querySelectorAll("[data-mermaid-svg] svg")).toHaveLength(2);
    });

    const expandButtons = screen.getAllByRole("button", { name: "Expand Mermaid diagram" });
    fireEvent.click(expandButtons[0]!);

    await waitFor(() => {
      expect(screen.getByRole("dialog")).toBeTruthy();
    });

    const ids = [...document.querySelectorAll("svg[id], marker[id]")].map((el) => el.id);
    expect(ids.length).toBe(6);
    expect(new Set(ids).size).toBe(6);
  });

  it("maps clicks on rendered SVG nodes to their 1-based defining source line while keeping Copy source canonical", async () => {
    renderMock.mockResolvedValue({
      svg: '<svg id="g1"><g id="flowchart-Auth-2" class="node"><text>Valid Lease?</text></g><a href="https://example.com"><text>Docs</text></a></svg>',
    });

    const onSelectSourceLine = vi.fn();
    const canonicalSource = "flowchart LR\n  Client --> API\n  API --> Auth{Valid Lease?}";
    const annotatedSource = `${canonicalSource}\nclassDef purrDiffAdded fill:#dafbe1\nclass Auth purrDiffAdded`;

    const { container } = render(
      <MermaidDiagram
        source={canonicalSource}
        renderSource={annotatedSource}
        onSelectSourceLine={onSelectSourceLine}
      />,
    );

    await waitFor(() => {
      expect(container.querySelector("[data-mermaid-svg] svg")).not.toBeNull();
    });

    // Clicking the node resolves to line 3 in canonicalSource.
    const nodeText = screen.getByText("Valid Lease?");
    fireEvent.click(nodeText);
    expect(onSelectSourceLine).toHaveBeenCalledWith(3);

    // Clicking an anchor link does not hijack navigation.
    onSelectSourceLine.mockClear();
    fireEvent.click(screen.getByText("Docs"));
    expect(onSelectSourceLine).not.toHaveBeenCalled();

    // Switching to Source shows canonicalSource (without injected classDef lines).
    fireEvent.click(screen.getByRole("radio", { name: "Source" }));
    const sourceEl = container.querySelector("[data-mermaid-source]");
    expect(sourceEl?.textContent).toBe(canonicalSource);
    expect(sourceEl?.textContent).not.toContain("purrDiffAdded");
  });
});

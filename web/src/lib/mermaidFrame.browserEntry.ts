// Test-only (mermaidFrame.browser.test.ts builds it as the `purrMermaidTest` script): purr's own
// diagram path in a page of its own. A diagram renders through the frame, is sanitized, and is
// mounted twice, as the inline view and as the lightbox's copy.

import {
  buildThemeVariables,
  renderMermaidDiagram,
  sanitizeMermaidSvg,
  scopeSvgIds,
} from "./mermaid.ts";
import { renderInFrame } from "./mermaidFrame.ts";

let shown = 0;

const mount = (html: string): void => {
  const host = document.createElement("div");
  host.innerHTML = html;
  document.body.append(host);
};

/** Shows `source` as purr does: inline (`MermaidDiagram`), then in the lightbox (`ImageLightbox`). */
export const show = async (source: string): Promise<void> => {
  const svg = await renderMermaidDiagram(source, { effective: "light", family: "github-light" });
  shown += 1;
  mount(scopeSvgIds(svg, `mmd-${shown}`));
  mount(scopeSvgIds(sanitizeMermaidSvg(svg), `lb-${shown}`));
};

/** The frame's SVG for `source`, unsanitized: a control's input. */
export const raw = (source: string): Promise<string> =>
  renderInFrame(source, buildThemeVariables("light"));

/** Mounts `svg` as it is: a control showing what the sanitizer stands between. */
export const mountUnsanitized = (svg: string): void => mount(svg);

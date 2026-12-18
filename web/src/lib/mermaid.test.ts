import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { sanitizeHtml } from "./sanitizeHtml.ts";
import {
  clearMermaidCache,
  formatMermaidError,
  getCachedMermaidSvg,
  isMermaidFenceInfo,
  renderMermaidDiagram,
  sanitizeMermaidSvg,
  sanitizeSvgStyleText,
  scopeSvgIds,
} from "./mermaid.ts";
import { renderInFrame } from "./mermaidFrame.ts";

// Mermaid renders in its frame, mocked for every test in `test/setup.ts`.
const renderMock = vi.mocked(renderInFrame);

describe("isMermaidFenceInfo", () => {
  it("recognizes mermaid fence info strings case-insensitively", () => {
    expect(isMermaidFenceInfo("mermaid")).toBe(true);
    expect(isMermaidFenceInfo("MERMAID")).toBe(true);
    expect(isMermaidFenceInfo("  Mermaid  ")).toBe(true);
    expect(isMermaidFenceInfo("mermaid theme=dark")).toBe(true);
  });

  it("rejects other languages and empty strings", () => {
    expect(isMermaidFenceInfo("mmd")).toBe(false);
    expect(isMermaidFenceInfo("ts")).toBe(false);
    expect(isMermaidFenceInfo("mermaidjs")).toBe(false);
    expect(isMermaidFenceInfo("")).toBe(false);
    expect(isMermaidFenceInfo(null)).toBe(false);
    expect(isMermaidFenceInfo(undefined)).toBe(false);
  });
});

describe("sanitizeMermaidSvg", () => {
  it("preserves safe Mermaid SVG structure, foreignObject labels, and internal fragment refs", () => {
    const svg = `<svg viewBox="0 0 100 50" style="max-width: 100px"><defs><marker id="arrow"><path d="M0,0 L10,5 L0,10 Z" /></marker></defs><g><path d="M0,0 L50,50" style="stroke: #333; marker-end: url(#arrow)" /><foreignObject width="60" height="20"><div><span>Hello</span></div></foreignObject></g></svg>`;
    const clean = sanitizeMermaidSvg(svg);
    expect(clean).toContain("<svg");
    expect(clean).toContain("<foreignObject");
    expect(clean).toContain("Hello");
    expect(clean).toContain("max-width: 100px");
    expect(clean).toContain("url(#arrow)");
  });

  it("strips scripts, active embeds, event handlers, and dangerous URIs", () => {
    const hostile = [
      `<svg onload="alert(1)">`,
      `<script>alert('xss')</script>`,
      `<iframe src="https://evil.example"></iframe>`,
      `<g onclick="alert(2)"><rect onerror="alert(3)" width="10" height="10" /></g>`,
      `<a href="javascript:alert(4)">bad</a>`,
      `<a xlink:href="data:text/html,<script>alert(5)</script>">bad2</a>`,
      `<image href="data:image/svg+xml,<svg onload=alert(6)>" />`,
      `<rect style="background: url(https://evil.example/leak.png)" />`,
      `<a href="https://example.com/docs" target="_self" rel="opener">ok</a>`,
      `</svg>`,
    ].join("");
    const clean = sanitizeMermaidSvg(hostile);
    expect(clean).not.toContain("<script");
    expect(clean).not.toContain("<iframe");
    expect(clean).not.toContain("onload");
    expect(clean).not.toContain("onclick");
    expect(clean).not.toContain("onerror");
    expect(clean).not.toContain("javascript:");
    expect(clean).not.toContain("data:");
    expect(clean).not.toContain("evil.example");
    expect(clean).toContain('target="_blank"');
    expect(clean).toContain('rel="nofollow noreferrer"');
  });

  it("does not interfere with sanitizeHtml's strict prose style stripping", () => {
    sanitizeMermaidSvg('<svg style="max-width: 120px"><rect width="10" height="10" /></svg>');
    expect(sanitizeHtml('<div style="color: red">hello</div>')).toBe("<div>hello</div>");
  });

  it("blocks external resource loads on <use>, <image>, <img>, and CSS-escaped style attributes", () => {
    const dirty = [
      '<svg id="m1">',
      '<use href="https://evil.example/sprite.svg#icon"></use>',
      '<linearGradient id="g2" href="#local-grad"></linearGradient>',
      '<image href="https://evil.example/pixel.png" width="10" height="10"></image>',
      '<foreignObject><img src="https://evil.example/track.png" alt="" /></foreignObject>',
      '<rect style="background:\\75 rl(https://evil.example/a.png)" />',
      '<rect style="fill:/*comment*/url(https://evil.example/b.png)" />',
      '<a xlink:href="https://example.com/docs"><text>Docs</text></a>',
      '<a xlink:href="javascript:alert(1)"><text>Bad</text></a>',
      "</svg>",
    ].join("");

    const clean = sanitizeMermaidSvg(dirty);
    expect(clean).not.toContain("evil.example");
    expect(clean).not.toContain("<img");
    expect(clean).not.toContain("<use");
    expect(clean).not.toContain("javascript:");
    expect(clean).toContain('href="#local-grad"');
    expect(clean).toContain('href="https://example.com/docs"');
    expect(clean).toContain('rel="nofollow noreferrer"');
    expect(clean).toContain('target="_blank"');
  });

  it("sanitizes <style> blocks and confines unscoped selectors to the diagram root ID", () => {
    const dirty = [
      '<svg id="diag-1">',
      "<style>",
      '@import url("https://evil.example/steal.css");',
      "@font-face { font-family: leak; src: url(https://evil.example/font.woff2); }",
      "body { display: none; }",
      ".node rect { fill: #eee; background-image: url(https://evil.example/leak.png); }",
      "#diag-1 .edge { marker-end: url(#arrow); }",
      "@media (prefers-color-scheme: dark) { :root { color: red; } .label { color: #fff; } }",
      "</style>",
      '<g class="node"><rect /></g>',
      "</svg>",
    ].join("");

    const clean = sanitizeMermaidSvg(dirty);
    expect(clean).not.toContain("@import");
    expect(clean).not.toContain("@font-face");
    expect(clean).not.toContain("evil.example");
    expect(clean).not.toMatch(/(^|[\s{])body\s*\{/);
    expect(clean).toContain("#diag-1{display: none}");
    expect(clean).toContain("#diag-1 .node rect{fill: #eee}");
    expect(clean).toContain("#diag-1 .edge{marker-end: url(#arrow)}");
    expect(clean).toContain("#diag-1 .label{color: #fff}");
  });

  it("strips CSS backslash-escaped exfiltration inside <style> elements", () => {
    const sanitized = sanitizeSvgStyleText(
      '.a { background: \\75rl("https://evil.example/p"); color: red; }',
      "root-1",
    );
    expect(sanitized).not.toContain("evil.example");
    expect(sanitized).toBe("#root-1 .a{color: red}");
  });

  // CSS can fetch through more than `url()`: any function not on the allowlist is refused, so a
  // way to name an image that this list never thought of is refused too.
  it.each([
    ["image-set", 'background-image: image-set("https://t.example/a.png" 1x)'],
    ["-webkit-image-set", 'background-image: -webkit-image-set("https://t.example/a.png" 1x)'],
    ["image()", 'background-image: image("https://t.example/a.png")'],
    ["cross-fade", 'background-image: cross-fade(url(#a), "https://t.example/a.png", 50%)'],
    ["src()", 'background-image: src("https://t.example/a.png")'],
    ["an escaped image-set", 'background-image: \\69 mage-set("https://t.example/a.png" 1x)'],
    ["a commented url", "cursor: url/**/(https://t.example/a.cur), auto"],
    ["a cursor url", "cursor: url(https://t.example/a.cur), auto"],
    [
      "a nested image-set",
      'background: color-mix(in srgb, red, image-set("https://t.example/a.png"))',
    ],
  ])("drops a declaration fetching through %s, in <style> and in style=", (_name, declaration) => {
    const css = sanitizeSvgStyleText(`.a { ${declaration}; color: red; }`, "r");
    expect(css).toBe("#r .a{color: red}");
    const clean = sanitizeMermaidSvg(`<svg id="r"><rect style='${declaration}' /></svg>`);
    expect(clean).not.toContain("t.example");
    expect(clean).not.toContain("style=");
  });

  it("keeps the CSS Mermaid writes: colours, variables, maths, transforms, filters and #fragment urls", () => {
    const kept = [
      "fill: rgb(1, 2, 3)",
      "stroke: hsl(120 50% 50% / 0.5)",
      "fill: var(--x)",
      "width: calc((100% - 2px) / 2)",
      "marker-end: url(#arrow)",
      'marker-start: url("#arrow-start")',
      "transform: translate(1px, 2px) rotate(3deg) scale(1.5)",
      "filter: drop-shadow(1px 1px 2px rgba(0, 0, 0, 0.3)) brightness(120%)",
      "transition-timing-function: cubic-bezier(0.1, 0.7, 1, 0.1)",
    ];
    const css = sanitizeSvgStyleText(`.a { ${kept.join("; ")} }`, "r");
    expect(css).toBe(`#r .a{${kept.join(";")}}`);
    expect(
      sanitizeSvgStyleText("@media (prefers-color-scheme: dark) { .a { color: #fff } }", "r"),
    ).toBe("@media (prefers-color-scheme: dark){#r .a{color: #fff}}");
  });

  it("removes a presentation attribute that points outside, and keeps one pointing at a #fragment", () => {
    const clean = sanitizeMermaidSvg(
      [
        '<svg id="r">',
        '<rect id="fill" fill="url(https://t.example/a.svg#x)" />',
        '<rect id="filter" filter="url(https://t.example/f.svg#x)" />',
        '<rect id="mask" mask="url(&quot;https://t.example/m.svg#x&quot;)" />',
        '<rect id="clip" clip-path="url(https://t.example/c.svg#x)" />',
        '<path id="marker" marker-end="url(https://t.example/k.svg#x)" />',
        '<rect id="set" fill="image-set(&quot;https://t.example/s.png&quot; 1x)" />',
        '<rect id="pair" fill="url(https://t.example/p1.svg#x)" stroke="url(https://t.example/p2.svg#x)" />',
        '<path id="local" marker-end="url(#arrow)" fill="rgb(1, 2, 3)" transform="translate(1, 2) rotate(3)" />',
        '<a href="https://example.com"><text>Docs</text></a>',
        "</svg>",
      ].join(""),
    );
    expect(clean).not.toContain("t.example");
    expect(clean).toContain('marker-end="url(#arrow)"');
    expect(clean).toContain('fill="rgb(1, 2, 3)"');
    expect(clean).toContain('transform="translate(1, 2) rotate(3)"');
    expect(clean).toContain('href="https://example.com"');
  });

  it.each([
    ["no svg at all", "<p>Hello</p>"],
    ["an svg after other markup", '<p>Hello</p><svg id="r"></svg>'],
    ["an svg after text", 'Hello<svg id="r"></svg>'],
    ["two svgs", '<svg id="a"></svg><svg id="b"></svg>'],
    ["an svg inside HTML", '<div><svg id="r"></svg></div>'],
  ])("returns nothing for markup that is not one svg: %s", (_name, markup) => {
    expect(sanitizeMermaidSvg(markup)).toBe("");
  });

  it("keeps one svg with whitespace around it", () => {
    expect(sanitizeMermaidSvg('\n <svg id="r"><g></g></svg>\n')).toContain('<svg id="r">');
  });

  it("removes the HTML attributes that fetch, inside foreignObject labels", () => {
    const clean = sanitizeMermaidSvg(
      [
        '<svg id="r"><foreignObject><div xmlns="http://www.w3.org/1999/xhtml">',
        '<table background="https://t.example/b.png"><tbody><tr><td background="https://t.example/td.png">x</td></tr></tbody></table>',
        '<div style="background:image-set(&quot;https://t.example/s.png&quot; 1x)">y</div>',
        '<span lowsrc="https://t.example/l.png" dynsrc="https://t.example/d.png" srcset="https://t.example/s.png 1x" poster="https://t.example/p.png" ping="https://t.example/ping" data="https://t.example/o" action="https://t.example/a">z</span>',
        "</div></foreignObject></svg>",
      ].join(""),
    );
    expect(clean).not.toContain("t.example");
    expect(clean).toContain(">x<");
    expect(clean).toContain(">y<");
    expect(clean).toContain(">z<");
  });
});

describe("renderMermaidDiagram", () => {
  beforeEach(() => {
    clearMermaidCache();
    renderMock.mockReset();
  });

  afterEach(() => {
    document.body.innerHTML = "";
  });

  it("renders through the frame with this theme's variables, sanitizes, and caches by theme + source", async () => {
    renderMock.mockResolvedValue('<svg><g onclick="alert(1)"><text>A -> B</text></g></svg>');

    const light = { effective: "light" as const, family: "github-light" };
    const first = await renderMermaidDiagram("graph TD\n  A --> B", light);
    expect(first).toContain("<svg>");
    expect(first).toContain("A -&gt; B");
    expect(first).not.toContain("onclick");
    expect(renderMock).toHaveBeenCalledTimes(1);
    expect(renderMock).toHaveBeenCalledWith(
      "graph TD\n  A --> B",
      expect.objectContaining({ darkMode: false, fontSize: "13px" }),
    );

    // Cache hit avoids re-rendering.
    expect(getCachedMermaidSvg("graph TD\n  A --> B", light)).toBe(first);
    const second = await renderMermaidDiagram("graph TD\n  A --> B", light);
    expect(second).toBe(first);
    expect(renderMock).toHaveBeenCalledTimes(1);

    // Another theme renders again, with its own variables.
    const dark = { effective: "dark" as const, family: "github-dark" };
    await renderMermaidDiagram("graph TD\n  A --> B", dark);
    expect(renderMock).toHaveBeenCalledTimes(2);
    expect(renderMock).toHaveBeenLastCalledWith(
      "graph TD\n  A --> B",
      expect.objectContaining({ darkMode: true }),
    );
  });

  it("sanitizes the frame's SVG: an outside image reference never comes back", async () => {
    renderMock.mockResolvedValue(
      '<svg><image href="https://tracker.example/a.png" width="10" height="10"></image></svg>',
    );
    const svg = await renderMermaidDiagram("flowchart LR\n  A", {
      effective: "light",
      family: "github-light",
    });
    expect(svg).not.toContain("tracker.example");
  });

  it("rejects with the frame's error, and the next render still runs", async () => {
    renderMock.mockRejectedValueOnce(new Error("Syntax error in text"));
    renderMock.mockResolvedValueOnce("<svg><text>Fine</text></svg>");
    const light = { effective: "light" as const, family: "github-light" };
    await expect(renderMermaidDiagram("graph BROKEN", light)).rejects.toThrow(
      "Syntax error in text",
    );
    await expect(renderMermaidDiagram("graph TD\n  A", light)).resolves.toContain("Fine");
  });

  it("captures theme CSS variables synchronously at schedule time so rapid theme switches do not poison the cache", async () => {
    let releaseFirst!: () => void;
    const firstGate = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });
    const observedTextColors: string[] = [];

    renderMock.mockImplementation(
      async (_source: string, themeVariables: { textColor?: string }) => {
        observedTextColors.push(themeVariables.textColor ?? "");
        if (observedTextColors.length === 1) await firstGate;
        return "<svg><text>Rendered</text></svg>";
      },
    );

    document.documentElement.style.setProperty("--text", "#111111");
    const light = { effective: "light" as const, family: "github-light" };
    const p1 = renderMermaidDiagram("graph TD\n  A --> B", light);

    // Flip live CSS variable before the first queued render finishes.
    document.documentElement.style.setProperty("--text", "#eeeeee");
    const dark = { effective: "dark" as const, family: "github-dark" };
    const p2 = renderMermaidDiagram("graph TD\n  A --> B", dark);

    releaseFirst();
    await Promise.all([p1, p2]);

    expect(observedTextColors).toEqual(["#111111", "#eeeeee"]);
    document.documentElement.style.removeProperty("--text");
  });
});

describe("scopeSvgIds", () => {
  it("scopes SVG ids, style selectors, url() refs, hrefs, and aria references while preserving text verbatim", () => {
    const raw =
      '<svg id="m1" aria-labelledby="t1"><style>#m1 .edge { stroke: red; }</style><defs><marker id="arr"><path d="M0,0"/></marker></defs><path style="marker-end:url(#arr)" /><use href="#arr" /><title id="t1">Example id="m1" #m1</title><text>Literal #arr id="arr"</text></svg>';
    const scoped = scopeSvgIds(raw, "inst-a");
    expect(scoped).toContain('id="inst-a-m1"');
    expect(scoped).toContain("#inst-a-m1 .edge");
    expect(scoped).toContain('id="inst-a-arr"');
    expect(scoped).toContain("url(#inst-a-arr)");
    expect(scoped).toContain('href="#inst-a-arr"');
    expect(scoped).toContain('aria-labelledby="inst-a-t1"');
    expect(scoped).toContain('id="inst-a-t1"');
    // Text nodes and accessibility titles must never be rewritten.
    const host = document.createElement("div");
    host.innerHTML = scoped;
    expect(host.querySelector("title")?.textContent).toBe('Example id="m1" #m1');
    expect(host.querySelector("text")?.textContent).toBe('Literal #arr id="arr"');
  });
});

describe("formatMermaidError", () => {
  it("extracts the first non-empty line and truncates overly long messages", () => {
    expect(formatMermaidError(new Error("\n  Parse error on line 2\n  at stack"))).toBe(
      "Parse error on line 2",
    );
    const long = "x".repeat(250);
    expect(formatMermaidError(long).length).toBe(198);
    expect(formatMermaidError(long).endsWith("…")).toBe(true);
  });
});

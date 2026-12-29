import { resetAccountRevisionForTests, TEST_HOST } from "../test/hosts.ts";
import { useMemo, useRef, type ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  MAX_HIGHLIGHT_SNIPPET_CHARS,
  type CheckAnnotationsPayload,
  type ChecksRollupPayload,
  type HighlightSnippetsBody,
  type HighlightSnippetsPayload,
} from "@purr/api-types";

import { ChecksIndicator } from "../components/ChecksIndicator.tsx";
import { CommentBody } from "../components/DiffPane.tsx";
import { markdown, type MarkdownFence } from "../markdown.ts";
import { queryClient } from "../queryClient.ts";
import { nextEpoch } from "../queries.ts";
import { highlightSnippetKey } from "../queries/keys.ts";
import { fixtureRef, makeCheckStatus, renderWithData, resetUi } from "../test/fixtures.tsx";
import * as sanitizeHtmlMod from "./sanitizeHtml.ts";
import { useFenceHighlight, type UseFenceHighlightOptions } from "./useFenceHighlight.ts";

const PR_SNIPPETS_PATH = "/api/pr/L1/highlight/snippets";

const parseSnippetsBody = (init?: RequestInit): HighlightSnippetsBody =>
  typeof init?.body === "string" ? JSON.parse(init.body) : { snippets: [] };

const jsonResponse = (payload: HighlightSnippetsPayload, status = 200): Response =>
  new Response(JSON.stringify(payload), {
    status,
    headers: { "content-type": "application/json" },
  });

const TestMarkdownHost = ({
  text,
  options,
  memoize = true,
  tick = 0,
}: {
  text: string;
  options?: UseFenceHighlightOptions;
  memoize?: boolean;
  tick?: number;
}): ReactNode => {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const rendered = useMemo(
    () => markdown(text),
    // oxlint-disable-next-line react-hooks/exhaustive-deps -- memoize=false recomputes on tick to simulate a host HTML reset
    memoize ? [text] : [text, tick],
  );
  const html = useMemo(
    () => ({ __html: rendered.html }),
    // oxlint-disable-next-line react-hooks/exhaustive-deps -- memoize=false creates a fresh { __html } on tick to reset container.innerHTML
    memoize ? [rendered.html] : [rendered.html, tick],
  );
  const fenceHighlighters = useFenceHighlight(containerRef, rendered.fences, html, options);
  return (
    <>
      <div ref={containerRef} data-tick={tick} dangerouslySetInnerHTML={html} />
      {fenceHighlighters}
    </>
  );
};

const CustomFenceHost = ({
  rawHtml,
  fences,
}: {
  rawHtml: string;
  fences: readonly MarkdownFence[];
}): ReactNode => {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const html = useMemo(() => ({ __html: rawHtml }), [rawHtml]);
  const fenceHighlighters = useFenceHighlight(containerRef, fences, html);
  return (
    <>
      <div ref={containerRef} dangerouslySetInnerHTML={html} />
      {fenceHighlighters}
    </>
  );
};

describe("useFenceHighlight", () => {
  beforeEach(() => {
    nextEpoch(TEST_HOST);
    queryClient.clear();
    resetAccountRevisionForTests();
    resetUi({ pr: fixtureRef, routeSettled: true, booted: true });
  });

  afterEach(() => {
    cleanup();
    queryClient.clear();
    vi.useRealTimers();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it("renders escaped fence text initially, requests the PR snippets route, sanitizes, and fills in", async () => {
    const gate = Promise.withResolvers<Response>();
    const calls: { url: string; body: HighlightSnippetsBody }[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn((url: string, init?: RequestInit) => {
        if (url.includes("/highlight/snippets")) {
          calls.push({ url, body: parseSnippetsBody(init) });
          return gate.promise;
        }
        return Promise.resolve(new Response("{}"));
      }),
    );

    const { container } = render(
      <QueryClientProvider client={queryClient}>
        <CommentBody
          source="published"
          incarnation={null}
          text={"Before\n\n```ts\nconst x = 1 < 2;\n```\n\nAfter"}
        />
      </QueryClientProvider>,
    );

    const code = container.querySelector("pre > code.hl-fence")!;
    expect(code).not.toBeNull();
    expect(code.innerHTML).toBe("const x = 1 &lt; 2;\n");
    expect(code.textContent).toBe("const x = 1 < 2;\n");

    expect(calls).toEqual([
      {
        url: PR_SNIPPETS_PATH,
        body: { snippets: [{ language: "typescript", text: "const x = 1 < 2;\n" }] },
      },
    ]);

    await act(async () => {
      gate.resolve(
        jsonResponse({
          snippets: [
            {
              status: "ok",
              lines: [
                '<span class="hl-keyword">const</span> x = <span class="hl-attr">1</span> &lt; <span class="hl-attr">2</span>;',
              ],
            },
          ],
        }),
      );
      await gate.promise;
    });

    await waitFor(() => {
      expect(code.querySelector(".hl-keyword")?.textContent).toBe("const");
    });
    expect(code.innerHTML).toBe(
      '<span class="hl-keyword">const</span> x = <span class="hl-attr">1</span> &lt; <span class="hl-attr">2</span>;\n',
    );
    expect(code.textContent).toBe("const x = 1 < 2;\n");
  });

  it("uses the repo-scoped snippets route when outside a PR context", async () => {
    resetUi({
      pr: null,
      activeCommit: { repoPath: "octo/purr", oid: "a".repeat(40), tab: "commit-1" },
    });
    const urls: string[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string) => {
        urls.push(url);
        return jsonResponse({
          snippets: [{ status: "ok", lines: ['<span class="hl-keyword">let</span> y = 2;'] }],
        });
      }),
    );

    const { container } = render(
      <QueryClientProvider client={queryClient}>
        <TestMarkdownHost text={"```js\nlet y = 2;\n```"} />
      </QueryClientProvider>,
    );

    await waitFor(() => {
      expect(container.querySelector(".hl-keyword")?.textContent).toBe("let");
    });
    expect(urls).toEqual(["/api/hosts/github.com/repos/octo/purr/highlight/snippets"]);
  });

  it("sanitizes server HTML before writing into code.hl-fence", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () =>
        jsonResponse({
          snippets: [
            {
              status: "ok",
              lines: [
                '<span class="hl-keyword toolbar-btn" onclick="alert(1)">const</span> a = 1;<script>alert(1)</script>',
              ],
            },
          ],
        }),
      ),
    );

    const { container } = render(
      <QueryClientProvider client={queryClient}>
        <TestMarkdownHost text={"```ts\nconst a = 1;\n```"} />
      </QueryClientProvider>,
    );

    await waitFor(() => {
      expect(container.querySelector(".hl-keyword")?.textContent).toBe("const");
    });
    const code = container.querySelector("pre > code.hl-fence")!;
    expect(code.querySelector("script")).toBeNull();
    expect(code.querySelector("[onclick]")).toBeNull();
    expect(code.querySelector(".toolbar-btn")).toBeNull();
    expect(code.textContent).toBe("const a = 1;\n");
  });

  describe("canonical language resolution and unsupported languages", () => {
    it("never exposes a hostile info string in HTML and never requests an unsupported info string", () => {
      const fetchSpy = vi.fn();
      vi.stubGlobal("fetch", fetchSpy);

      const source = '```ts"onload="alert(1) <script>evil()</script>\nconst z = 1;\n```';
      const { container } = render(
        <QueryClientProvider client={queryClient}>
          <TestMarkdownHost text={source} />
        </QueryClientProvider>,
      );

      const code = container.querySelector("pre > code.hl-fence")!;
      expect(code.getAttributeNames()).toEqual(["class"]);
      expect(container.querySelector("script")).toBeNull();
      expect(container.querySelector("[onload]")).toBeNull();
      expect(fetchSpy).not.toHaveBeenCalled();
    });

    it("does not request fences with an unsupported language or over 64 KB and keeps them plain", () => {
      const fetchSpy = vi.fn();
      vi.stubGlobal("fetch", fetchSpy);

      const over64k = `const huge = "${"a".repeat(MAX_HIGHLIGHT_SNIPPET_CHARS + 10)}";\n`;
      const { container } = render(
        <QueryClientProvider client={queryClient}>
          <TestMarkdownHost
            text={`\`\`\`unknownlang\nsome <plain> text\n\`\`\`\n\n\`\`\`ts\n${over64k}\`\`\``}
          />
        </QueryClientProvider>,
      );

      const codes = [...container.querySelectorAll("pre > code.hl-fence")];
      expect(codes).toHaveLength(2);
      expect(codes[0]?.innerHTML).toBe("some &lt;plain&gt; text\n");
      expect(codes[1]?.children).toHaveLength(0);
      expect(fetchSpy).not.toHaveBeenCalled();
    });

    it("resolves alias-equivalent fences (ts, TS, typescript) to one canonical query and one request", async () => {
      const requestedBodies: HighlightSnippetsBody[] = [];
      vi.stubGlobal(
        "fetch",
        vi.fn(async (_url: string, init?: RequestInit) => {
          requestedBodies.push(parseSnippetsBody(init));
          return jsonResponse({
            snippets: [
              { status: "ok", lines: ['<span class="hl-keyword">const</span> same = 1;'] },
            ],
          });
        }),
      );

      const md = [
        "```ts\nconst same = 1;\n```",
        "```TS\nconst same = 1;\n```",
        "```typescript\nconst same = 1;\n```",
      ].join("\n\n");

      const { container, rerender } = render(
        <QueryClientProvider client={queryClient}>
          <TestMarkdownHost text={md} />
        </QueryClientProvider>,
      );

      await waitFor(() => {
        expect(container.querySelectorAll(".hl-keyword")).toHaveLength(3);
      });
      // All three share the canonical "typescript" query key and trigger a single request
      expect(requestedBodies).toEqual([
        { snippets: [{ language: "typescript", text: "const same = 1;\n" }] },
      ]);

      // Rendering another alias variant later hits the same cache entry synchronously with no request
      rerender(
        <QueryClientProvider client={queryClient}>
          <TestMarkdownHost text={"```mts\nconst same = 1;\n```"} />
        </QueryClientProvider>,
      );
      expect(container.querySelector(".hl-keyword")?.textContent).toBe("const");
      expect(requestedBodies).toHaveLength(1);
    });
  });

  describe("DOM identity check against raw HTML imitating fences", () => {
    it('does not fill or request raw HTML <pre><code class="hl-fence"> when there are no markdown fences', () => {
      const fetchSpy = vi.fn();
      vi.stubGlobal("fetch", fetchSpy);

      const { container } = render(
        <QueryClientProvider client={queryClient}>
          <TestMarkdownHost text={'<pre><code class="hl-fence">const fake = 1;\n</code></pre>'} />
        </QueryClientProvider>,
      );

      const code = container.querySelector("pre > code.hl-fence")!;
      expect(code).not.toBeNull();
      expect(code.innerHTML).toBe("const fake = 1;\n");
      expect(fetchSpy).not.toHaveBeenCalled();
    });

    it("fills nothing in when raw HTML adds an extra pre > code.hl-fence alongside a real fence", () => {
      queryClient.setQueryData(
        highlightSnippetKey(PR_SNIPPETS_PATH, "typescript", "const real = 1;\n"),
        {
          status: "ok",
          lines: ['<span class="hl-keyword">const</span> real = 1;'],
        },
      );
      const fetchSpy = vi.fn();
      vi.stubGlobal("fetch", fetchSpy);

      const { container } = render(
        <QueryClientProvider client={queryClient}>
          <TestMarkdownHost
            text={
              '<pre><code class="hl-fence">const real = 1;\n</code></pre>\n\n```ts\nconst real = 1;\n```'
            }
          />
        </QueryClientProvider>,
      );

      const codes = [...container.querySelectorAll("pre > code.hl-fence")];
      expect(codes).toHaveLength(2);
      expect(codes[0]?.querySelector(".hl-keyword")).toBeNull();
      expect(codes[1]?.querySelector(".hl-keyword")).toBeNull();
      expect(fetchSpy).not.toHaveBeenCalled();
    });

    it("drops an arriving answer if the DOM element textContent was mutated while in flight", async () => {
      const gate = Promise.withResolvers<Response>();
      vi.stubGlobal(
        "fetch",
        vi.fn(() => gate.promise),
      );

      const { container } = render(
        <QueryClientProvider client={queryClient}>
          <TestMarkdownHost text={"```ts\nconst x = 1;\n```"} />
        </QueryClientProvider>,
      );

      const code = container.querySelector("pre > code.hl-fence")!;
      code.textContent = "const x = 999;\n";

      await act(async () => {
        gate.resolve(
          jsonResponse({
            snippets: [{ status: "ok", lines: ['<span class="hl-keyword">const</span> x = 1;'] }],
          }),
        );
        await gate.promise;
      });

      expect(code.querySelector(".hl-keyword")).toBeNull();
      expect(code.textContent).toBe("const x = 999;\n");
    });

    it("recovers and highlights when DOM identity transitions from invalid to valid without canonical fences changing", async () => {
      let requests = 0;
      vi.stubGlobal(
        "fetch",
        vi.fn(async (url: string) => {
          if (url.includes("/highlight/snippets")) {
            requests++;
            return jsonResponse({
              snippets: [
                { status: "ok", lines: ['<span class="hl-keyword">const</span> real = 1;'] },
              ],
            });
          }
          return new Response("{}");
        }),
      );

      const { container, rerender } = render(
        <QueryClientProvider client={queryClient}>
          <TestMarkdownHost
            text={
              '<pre><code class="hl-fence">const fake = 0;\n</code></pre>\n\n```ts\nconst real = 1;\n```'
            }
          />
        </QueryClientProvider>,
      );

      expect(container.querySelectorAll("pre > code.hl-fence")).toHaveLength(2);
      expect(requests).toBe(0);

      rerender(
        <QueryClientProvider client={queryClient}>
          <TestMarkdownHost text={"```ts\nconst real = 1;\n```"} />
        </QueryClientProvider>,
      );

      await waitFor(() => {
        expect(container.querySelector("pre > code.hl-fence .hl-keyword")?.textContent).toBe(
          "const",
        );
      });
      expect(requests).toBe(1);
    });
  });

  describe("shared queries across hosts and cache retention", () => {
    it("two hosts with the same fence share one request, and unmounting or editing one keeps the other highlighted", async () => {
      vi.useFakeTimers();
      const sharedGate = Promise.withResolvers<Response>();
      const editedGate = Promise.withResolvers<Response>();
      const signals: AbortSignal[] = [];
      let sharedRequests = 0;

      vi.stubGlobal(
        "fetch",
        vi.fn((url: string, init?: RequestInit) => {
          if (url.includes("/highlight/snippets")) {
            if (init?.signal) signals.push(init.signal);
            const body = parseSnippetsBody(init);
            if (body.snippets[0]?.text.includes("shared")) {
              sharedRequests++;
              return sharedGate.promise;
            }
            return editedGate.promise;
          }
          return Promise.resolve(new Response("{}"));
        }),
      );

      const sharedMd = "```ts\nconst shared = 1;\n```";
      const editedMd = "```ts\nconst edited = 2;\n```";
      const { container, rerender } = render(
        <QueryClientProvider client={queryClient}>
          <div>
            <div data-testid="comment">
              <TestMarkdownHost text={sharedMd} />
            </div>
            <div data-testid="preview-a">
              <TestMarkdownHost text={sharedMd} options={{ delayMs: 500 }} />
            </div>
            <div data-testid="preview-b">
              <TestMarkdownHost text={sharedMd} options={{ delayMs: 500 }} />
            </div>
          </div>
        </QueryClientProvider>,
      );

      // Advance 500ms so both preview hosts enable and join the same query
      await act(async () => {
        await vi.advanceTimersByTimeAsync(500);
      });
      expect(sharedRequests).toBe(1);
      expect(signals[0]?.aborted).toBe(false);

      // Unmount preview-a and edit preview-b while comment stays mounted
      rerender(
        <QueryClientProvider client={queryClient}>
          <div>
            <div data-testid="comment">
              <TestMarkdownHost text={sharedMd} />
            </div>
            <div data-testid="preview-b">
              <TestMarkdownHost text={editedMd} options={{ delayMs: 500 }} />
            </div>
          </div>
        </QueryClientProvider>,
      );

      expect(sharedRequests).toBe(1);
      expect(signals[0]?.aborted).toBe(false);

      await act(async () => {
        sharedGate.resolve(
          jsonResponse({
            snippets: [
              { status: "ok", lines: ['<span class="hl-keyword">const</span> shared = 1;'] },
            ],
          }),
        );
        await sharedGate.promise;
        await vi.advanceTimersByTimeAsync(0);
      });

      const commentCode = container.querySelector('[data-testid="comment"] pre > code.hl-fence')!;
      expect(commentCode.querySelector(".hl-keyword")?.textContent).toBe("const");
    });

    it("does not garbage-collect a fence's query entry while the fence is displayed", async () => {
      vi.useFakeTimers();
      const shortGcClient = new QueryClient({
        defaultOptions: {
          queries: {
            gcTime: 25,
            staleTime: 0,
            retry: false,
          },
        },
      });

      let requests = 0;
      vi.stubGlobal(
        "fetch",
        vi.fn(async (url: string) => {
          if (url.includes("/highlight/snippets")) {
            requests++;
            return jsonResponse({
              snippets: [
                { status: "ok", lines: ['<span class="hl-keyword">const</span> gc = 1;'] },
              ],
            });
          }
          return new Response("{}");
        }),
      );

      const mdText = "```ts\nconst gc = 1;\n```";
      const { container, rerender } = render(
        <QueryClientProvider client={shortGcClient}>
          <TestMarkdownHost text={mdText} tick={1} />
        </QueryClientProvider>,
      );

      await act(async () => {
        await vi.advanceTimersByTimeAsync(5);
      });
      expect(container.querySelector(".hl-keyword")?.textContent).toBe("const");
      expect(requests).toBe(1);

      // Advance well past gcTime (25ms): the mounted FenceHighlighter observer keeps the entry alive
      await act(async () => {
        await vi.advanceTimersByTimeAsync(100);
      });

      rerender(
        <QueryClientProvider client={shortGcClient}>
          <TestMarkdownHost text={mdText} tick={2} />
        </QueryClientProvider>,
      );
      expect(container.querySelector(".hl-keyword")?.textContent).toBe("const");
      expect(
        shortGcClient.getQueryData(
          highlightSnippetKey(PR_SNIPPETS_PATH, "typescript", "const gc = 1;\n"),
        ),
      ).toBeDefined();
      expect(requests).toBe(1);

      shortGcClient.clear();
    });
  });

  describe("render cost and synchronous cache re-application", () => {
    it("makes no new request and does no extra sanitize/parse on an unrelated rerender, and re-applies synchronously on host HTML reset", async () => {
      let requests = 0;
      vi.stubGlobal(
        "fetch",
        vi.fn(async () => {
          requests++;
          return jsonResponse({
            snippets: [
              { status: "ok", lines: ['<span class="hl-keyword">const</span> fast = 1;'] },
            ],
          });
        }),
      );

      const mdText = "```ts\nconst fast = 1;\n```";
      const { container, rerender } = render(
        <QueryClientProvider client={queryClient}>
          <TestMarkdownHost text={mdText} tick={1} />
        </QueryClientProvider>,
      );

      await waitFor(() => {
        expect(container.querySelector(".hl-keyword")?.textContent).toBe("const");
      });
      expect(requests).toBe(1);

      const sanitizeSpy = vi.spyOn(sanitizeHtmlMod, "sanitizeHtml");
      const origCreateElement = document.createElement.bind(document);
      let codeProbeCount = 0;
      const createElementSpy = vi
        .spyOn(document, "createElement")
        .mockImplementation((tagName: string, options?: ElementCreationOptions) => {
          if (tagName.toLowerCase() === "code") codeProbeCount++;
          return origCreateElement(tagName, options);
        });

      try {
        const codeNode = container.querySelector<HTMLElement>("pre > code.hl-fence")!;
        let innerHtmlWrites = 0;
        const innerHtmlDesc = Object.getOwnPropertyDescriptor(Element.prototype, "innerHTML")!;
        Object.defineProperty(codeNode, "innerHTML", {
          configurable: true,
          get() {
            return innerHtmlDesc.get!.call(this);
          },
          set(val: string) {
            innerHtmlWrites++;
            innerHtmlDesc.set!.call(this, val);
          },
        });

        // Unrelated rerenders do zero requests, zero sanitize, zero probe, and zero innerHTML writes
        rerender(
          <QueryClientProvider client={queryClient}>
            <TestMarkdownHost text={mdText} tick={2} />
          </QueryClientProvider>,
        );
        rerender(
          <QueryClientProvider client={queryClient}>
            <TestMarkdownHost text={mdText} tick={3} />
          </QueryClientProvider>,
        );
        expect(requests).toBe(1);
        expect(sanitizeSpy).not.toHaveBeenCalled();
        expect(codeProbeCount).toBe(0);
        expect(innerHtmlWrites).toBe(0);
      } finally {
        createElementSpy.mockRestore();
        sanitizeSpy.mockRestore();
      }

      // Reset the host's HTML (memoize={false} creates a fresh { __html } object, replacing child nodes):
      // synchronously re-applies from cache in the same commit with no new request
      rerender(
        <QueryClientProvider client={queryClient}>
          <TestMarkdownHost text={mdText} memoize={false} tick={4} />
        </QueryClientProvider>,
      );
      expect(container.querySelector(".hl-keyword")?.textContent).toBe("const");
      expect(requests).toBe(1);
    });

    it("does not cancel or re-request an in-flight fence across unrelated rerenders or host HTML resets", async () => {
      const gate = Promise.withResolvers<Response>();
      const signals: AbortSignal[] = [];
      let requests = 0;

      vi.stubGlobal(
        "fetch",
        vi.fn((url: string, init?: RequestInit) => {
          if (url.includes("/highlight/snippets")) {
            requests++;
            if (init?.signal) signals.push(init.signal);
            return gate.promise;
          }
          return Promise.resolve(new Response("{}"));
        }),
      );

      const mdText = "```ts\nconst inflight = 1;\n```";
      const { container, rerender } = render(
        <QueryClientProvider client={queryClient}>
          <TestMarkdownHost text={mdText} tick={1} />
        </QueryClientProvider>,
      );

      expect(requests).toBe(1);
      expect(signals[0]?.aborted).toBe(false);

      // Unrelated rerenders (memoized and unmemoized HTML resets) while in flight
      rerender(
        <QueryClientProvider client={queryClient}>
          <TestMarkdownHost text={mdText} tick={2} />
        </QueryClientProvider>,
      );
      rerender(
        <QueryClientProvider client={queryClient}>
          <TestMarkdownHost text={mdText} memoize={false} tick={3} />
        </QueryClientProvider>,
      );

      expect(requests).toBe(1);
      expect(signals[0]?.aborted).toBe(false);

      await act(async () => {
        gate.resolve(
          jsonResponse({
            snippets: [
              { status: "ok", lines: ['<span class="hl-keyword">const</span> inflight = 1;'] },
            ],
          }),
        );
        await gate.promise;
      });

      await waitFor(() => {
        expect(container.querySelector(".hl-keyword")?.textContent).toBe("const");
      });
      expect(requests).toBe(1);
    });
  });

  describe("editing fences and info string changes", () => {
    it("keeps unchanged fences coloured synchronously and requests only the edited fence", async () => {
      const requestedSnippets: HighlightSnippetsBody["snippets"] = [];
      const editGate = Promise.withResolvers<Response>();

      vi.stubGlobal(
        "fetch",
        vi.fn((_url: string, init?: RequestInit) => {
          const { snippets } = parseSnippetsBody(init);
          requestedSnippets.push(...snippets);
          const snippet = snippets[0]!;
          if (snippet.text.includes("twoEdited")) {
            return editGate.promise;
          }
          return Promise.resolve(
            jsonResponse({
              snippets: [
                {
                  status: "ok",
                  lines: [
                    snippet.text
                      .trimEnd()
                      .replace(/^(const|def|fn)\b/, '<span class="hl-keyword">$1</span>'),
                  ],
                },
              ],
            }),
          );
        }),
      );

      const initialMd = [
        "```ts\nconst one = 1;\n```",
        "```py\ndef two(): pass\n```",
        "```rs\nfn three() {}\n```",
      ].join("\n\n");

      const { container, rerender } = render(
        <QueryClientProvider client={queryClient}>
          <TestMarkdownHost text={initialMd} />
        </QueryClientProvider>,
      );

      await waitFor(() => {
        expect(container.querySelectorAll(".hl-keyword")).toHaveLength(3);
      });
      expect(requestedSnippets).toHaveLength(3);

      // Edit only the middle fence
      const editedMd = [
        "```ts\nconst one = 1;\n```",
        "```py\ndef twoEdited(): pass\n```",
        "```rs\nfn three() {}\n```",
      ].join("\n\n");

      rerender(
        <QueryClientProvider client={queryClient}>
          <TestMarkdownHost text={editedMd} />
        </QueryClientProvider>,
      );

      const codes = [...container.querySelectorAll("pre > code.hl-fence")];
      expect(codes).toHaveLength(3);
      // Fences 0 and 2 keep their colour synchronously while fence 1 is pending
      expect(codes[0]?.querySelector(".hl-keyword")?.textContent).toBe("const");
      expect(codes[1]?.querySelector(".hl-keyword")).toBeNull();
      expect(codes[1]?.textContent).toBe("def twoEdited(): pass\n");
      expect(codes[2]?.querySelector(".hl-keyword")?.textContent).toBe("fn");

      // Only the edited fence was requested
      expect(requestedSnippets).toHaveLength(4);
      expect(requestedSnippets[3]).toEqual({
        language: "python",
        text: "def twoEdited(): pass\n",
      });

      await act(async () => {
        editGate.resolve(
          jsonResponse({
            snippets: [
              { status: "ok", lines: ['<span class="hl-keyword">def</span> twoEdited(): pass'] },
            ],
          }),
        );
        await editGate.promise;
      });

      await waitFor(() => {
        expect(codes[1]?.querySelector(".hl-keyword")?.textContent).toBe("def");
      });
    });

    it("drops a delayed answer when only the fence info string changed and clears spans when info string is removed", async () => {
      const tsGate = Promise.withResolvers<Response>();
      const pyGate = Promise.withResolvers<Response>();

      vi.stubGlobal(
        "fetch",
        vi.fn((_url: string, init?: RequestInit) => {
          const { snippets } = parseSnippetsBody(init);
          if (snippets[0]?.language === "typescript") return tsGate.promise;
          return pyGate.promise;
        }),
      );

      const { container, rerender } = render(
        <QueryClientProvider client={queryClient}>
          <div>
            <div data-testid="changing">
              <TestMarkdownHost text={"```ts\nx = 1\n```"} />
            </div>
            <div data-testid="keeper">
              <TestMarkdownHost text={"```ts\nx = 1\n```"} />
            </div>
          </div>
        </QueryClientProvider>,
      );

      // Change ONLY the info string from ts to py (the HTML and textContent are identical)
      rerender(
        <QueryClientProvider client={queryClient}>
          <div>
            <div data-testid="changing">
              <TestMarkdownHost text={"```py\nx = 1\n```"} />
            </div>
            <div data-testid="keeper">
              <TestMarkdownHost text={"```ts\nx = 1\n```"} />
            </div>
          </div>
        </QueryClientProvider>,
      );

      // Resolve the old ts request: keeper gets highlighted, changing (now py) must not
      await act(async () => {
        tsGate.resolve(
          jsonResponse({
            snippets: [{ status: "ok", lines: ['<span class="hl-attr">x</span> = 1'] }],
          }),
        );
        await tsGate.promise;
      });

      const code = container.querySelector('[data-testid="changing"] pre > code.hl-fence')!;
      expect(code.querySelector(".hl-attr")).toBeNull();
      expect(code.innerHTML).toBe("x = 1\n");

      // Resolve the py request: now writes into the py fence
      await act(async () => {
        pyGate.resolve(
          jsonResponse({
            snippets: [{ status: "ok", lines: ['x = <span class="hl-attr">1</span>'] }],
          }),
        );
        await pyGate.promise;
      });

      await waitFor(() => {
        expect(code.querySelector(".hl-attr")?.textContent).toBe("1");
      });

      // Clearing the info string unmounts FenceHighlighter and resets the DOM back to plain escaped text
      rerender(
        <QueryClientProvider client={queryClient}>
          <div>
            <div data-testid="changing">
              <TestMarkdownHost text={"```\nx = 1\n```"} />
            </div>
          </div>
        </QueryClientProvider>,
      );
      expect(code.children).toHaveLength(0);
      expect(code.innerHTML).toBe("x = 1\n");
    });
  });

  describe("busy retry without amplification and plain caching", () => {
    it("retries persistent busy for exactly 3 attempts per fence with no amplification and leaves plain escaped text", async () => {
      vi.useFakeTimers();
      const callsByText = new Map<string, number>();
      let totalRequests = 0;

      vi.stubGlobal(
        "fetch",
        vi.fn(async (url: string, init?: RequestInit) => {
          if (url.includes("/highlight/snippets")) {
            totalRequests++;
            const { snippets } = parseSnippetsBody(init);
            expect(snippets).toHaveLength(1);
            const text = snippets[0]!.text;
            callsByText.set(text, (callsByText.get(text) ?? 0) + 1);
            return jsonResponse({ snippets: [{ status: "busy" }] });
          }
          return new Response("{}");
        }),
      );

      const { container } = render(
        <QueryClientProvider client={queryClient}>
          <TestMarkdownHost text={"```ts\nconst a = 1 < 2;\n```\n\n```ts\nconst b = 3 > 1;\n```"} />
        </QueryClientProvider>,
      );

      // Attempt 1 (t = 0), Attempt 2 (t = 250ms), Attempt 3 (t = 750ms), then stops
      await act(async () => {
        await vi.advanceTimersByTimeAsync(10_000);
      });

      expect(callsByText.get("const a = 1 < 2;\n")).toBe(3);
      expect(callsByText.get("const b = 3 > 1;\n")).toBe(3);
      expect(totalRequests).toBe(6);

      // Neither fence is cached (busy is never cached) and both stay plain escaped text
      expect(
        queryClient.getQueryData(
          highlightSnippetKey(PR_SNIPPETS_PATH, "typescript", "const a = 1 < 2;\n"),
        ),
      ).toBeUndefined();
      const codes = [...container.querySelectorAll("pre > code.hl-fence")];
      expect(codes[0]?.innerHTML).toBe("const a = 1 &lt; 2;\n");
      expect(codes[1]?.innerHTML).toBe("const b = 3 &gt; 1;\n");
    });

    it("recovers and highlights when a busy fence succeeds on retry", async () => {
      vi.useFakeTimers();
      let attempts = 0;

      vi.stubGlobal(
        "fetch",
        vi.fn(async () => {
          attempts++;
          if (attempts < 3) {
            return jsonResponse({ snippets: [{ status: "busy" }] });
          }
          return jsonResponse({
            snippets: [{ status: "ok", lines: ['<span class="hl-keyword">const</span> ok = 1;'] }],
          });
        }),
      );

      const { container } = render(
        <QueryClientProvider client={queryClient}>
          <TestMarkdownHost text={"```ts\nconst ok = 1;\n```"} />
        </QueryClientProvider>,
      );

      await act(async () => {
        await vi.advanceTimersByTimeAsync(250 + 500 + 50);
      });

      expect(attempts).toBe(3);
      expect(container.querySelector(".hl-keyword")?.textContent).toBe("const");
    });

    it("caches plain results and leaves the fence escaped without re-requesting", async () => {
      let calls = 0;
      vi.stubGlobal(
        "fetch",
        vi.fn(async () => {
          calls++;
          return jsonResponse({ snippets: [{ status: "plain" }] });
        }),
      );

      const md = "```ts\nsome <plain> text\n```";
      const { container, rerender } = render(
        <QueryClientProvider client={queryClient}>
          <TestMarkdownHost text={md} tick={1} />
        </QueryClientProvider>,
      );

      await waitFor(() => {
        expect(
          queryClient.getQueryData(
            highlightSnippetKey(PR_SNIPPETS_PATH, "typescript", "some <plain> text\n"),
          ),
        ).toEqual({
          status: "plain",
        });
      });
      expect(calls).toBe(1);
      const code = container.querySelector("pre > code.hl-fence")!;
      expect(code.innerHTML).toBe("some &lt;plain&gt; text\n");

      rerender(
        <QueryClientProvider client={queryClient}>
          <TestMarkdownHost text={md} memoize={false} tick={2} />
        </QueryClientProvider>,
      );
      expect(calls).toBe(1);
      expect(code.innerHTML).toBe("some &lt;plain&gt; text\n");
    });
  });

  describe("text and trailing-newline preservation", () => {
    it("preserves trailing newline when fence text ends with one, and omits it when fence text does not", async () => {
      vi.stubGlobal(
        "fetch",
        vi.fn(async (_url: string, init?: RequestInit) => {
          const { snippets } = parseSnippetsBody(init);
          if (snippets[0]?.text.includes("const a")) {
            return jsonResponse({
              snippets: [
                {
                  status: "ok",
                  lines: [
                    '<span class="hl-keyword">const</span> a = 1;',
                    '<span class="hl-keyword">const</span> b = 2;',
                  ],
                },
              ],
            });
          }
          return jsonResponse({
            snippets: [
              {
                status: "ok",
                lines: ['<span class="hl-keyword">const</span> c = 3;'],
              },
            ],
          });
        }),
      );

      const rawHtml =
        '<pre><code class="hl-fence">const a = 1;\nconst b = 2;\n</code></pre>' +
        '<pre><code class="hl-fence">const c = 3;</code></pre>';
      const fences: MarkdownFence[] = [
        { language: "typescript", text: "const a = 1;\nconst b = 2;\n" },
        { language: "typescript", text: "const c = 3;" },
      ];

      const { container } = render(
        <QueryClientProvider client={queryClient}>
          <CustomFenceHost rawHtml={rawHtml} fences={fences} />
        </QueryClientProvider>,
      );

      await waitFor(() => {
        expect(container.querySelectorAll(".hl-keyword")).toHaveLength(3);
      });
      const codes = [...container.querySelectorAll("pre > code.hl-fence")];
      expect(codes[0]?.innerHTML).toBe(
        '<span class="hl-keyword">const</span> a = 1;\n<span class="hl-keyword">const</span> b = 2;\n',
      );
      expect(codes[0]?.textContent).toBe("const a = 1;\nconst b = 2;\n");
      expect(codes[1]?.innerHTML).toBe('<span class="hl-keyword">const</span> c = 3;');
      expect(codes[1]?.textContent).toBe("const c = 3;");
    });

    it("leaves the fence escaped if the server lines do not rebuild to the exact fence text", async () => {
      vi.stubGlobal(
        "fetch",
        vi.fn(async () =>
          jsonResponse({
            snippets: [
              {
                status: "ok",
                lines: ['<span class="hl-keyword">const</span> altered = 999;'],
              },
            ],
          }),
        ),
      );

      const { container } = render(
        <QueryClientProvider client={queryClient}>
          <TestMarkdownHost text={"```ts\nconst original = 1 < 2;\n```"} />
        </QueryClientProvider>,
      );

      await waitFor(() => {
        expect(
          queryClient.getQueryData(
            highlightSnippetKey(PR_SNIPPETS_PATH, "typescript", "const original = 1 < 2;\n"),
          ),
        ).toBeDefined();
      });

      const code = container.querySelector("pre > code.hl-fence")!;
      expect(code.querySelector(".hl-keyword")).toBeNull();
      expect(code.innerHTML).toBe("const original = 1 &lt; 2;\n");
      expect(code.textContent).toBe("const original = 1 < 2;\n");
    });
  });

  describe("ChecksIndicator host integration", () => {
    it("highlights code fences inside CheckRunDetails summary and text", async () => {
      vi.stubGlobal(
        "fetch",
        vi.fn(async (url: string) => {
          if (url.includes("/highlight/snippets")) {
            return jsonResponse({
              snippets: [
                { status: "ok", lines: ['<span class="hl-keyword">const</span> ci = 1;'] },
              ],
            });
          }
          return new Response("{}");
        }),
      );

      const rollup: ChecksRollupPayload = {
        overall: "failure",
        checks: [makeCheckStatus({ name: "build", checkKey: "build", conclusion: "FAILURE" })],
      };
      const annotationsData: CheckAnnotationsPayload = {
        scope: "head",
        view: "head0000",
        head: "head0000",
        items: [],
        runs: [
          {
            checkKey: "build",
            checkName: "build",
            workflowName: null,
            checkUrl: null,
            conclusion: "FAILURE",
            title: "Failed",
            summary: "```ts\nconst ci = 1;\n```",
            text: null,
            annotationCount: 0,
          },
        ],
        truncated: [],
        loading: false,
      };

      const { container } = renderWithData(
        <ChecksIndicator rollup={rollup} annotationsData={annotationsData} />,
        { client: queryClient },
      );

      fireEvent.mouseEnter(container.querySelector("[data-checks-chip]")!);
      await waitFor(() => {
        const popover = screen.getByRole("tooltip");
        expect(popover.querySelector("pre > code.hl-fence .hl-keyword")?.textContent).toBe("const");
      });
    });
  });
});

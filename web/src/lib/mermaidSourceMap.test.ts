import { describe, expect, it } from "vitest";
import { buildMarkdownDiff } from "./markdownDiff.ts";
import {
  annotateMermaidDiff,
  detectMermaidKind,
  indexMermaidSource,
  resolveMermaidClickLine,
} from "./mermaidSourceMap.ts";

describe("mermaidSourceMap", () => {
  it("detects flowchart, state, sequence, and other diagram kinds", () => {
    expect(detectMermaidKind("%% comment\nflowchart LR\n  A --> B")).toBe("flowchart");
    expect(detectMermaidKind("graph TD\n  A --> B")).toBe("flowchart");
    expect(detectMermaidKind("stateDiagram-v2\n  [*] --> Idle")).toBe("state");
    expect(detectMermaidKind("sequenceDiagram\n  A->>B: Hi")).toBe("sequence");
    expect(detectMermaidKind("erDiagram\n  A ||--o{ B : has")).toBe("other");
  });

  it("resolves clicked flowchart and state SVG nodes back to 1-based source lines", () => {
    const flowSource = [
      "flowchart LR",
      "  Client[Browser Client] --> API[API Gateway]",
      "  API --> Auth{Valid Token?}",
      "  Auth -->|Yes| DB[(Primary DB)]",
    ].join("\n");

    const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
    const nodeG = document.createElementNS("http://www.w3.org/2000/svg", "g");
    nodeG.setAttribute("id", "mmd-_r_1_-flowchart-Auth-2");
    nodeG.setAttribute("class", "node");
    const label = document.createElementNS("http://www.w3.org/2000/svg", "text");
    label.textContent = "Valid Token?";
    nodeG.append(label);
    svg.append(nodeG);

    expect(resolveMermaidClickLine(label, flowSource)).toEqual({
      line: 3,
      nodeId: "Auth",
      label: "Valid Token?",
    });

    const stateSource = [
      "stateDiagram-v2",
      "  [*] --> SignedOut",
      "  SignedOut --> SignedIn: signIn()",
    ].join("\n");

    const stateG = document.createElementNS("http://www.w3.org/2000/svg", "g");
    stateG.setAttribute("id", "mmd-_r_2_-state-SignedIn-1");
    stateG.setAttribute("class", "statediagram-state");
    const stateText = document.createElementNS("http://www.w3.org/2000/svg", "text");
    stateText.textContent = "SignedIn";
    stateG.append(stateText);
    svg.append(stateG);

    expect(resolveMermaidClickLine(stateText, stateSource)).toEqual({
      line: 3,
      nodeId: "SignedIn",
      label: "SignedIn",
    });
  });

  it("annotates added, removed, and modified nodes while preserving explicit author styles", () => {
    const before = [
      "flowchart LR",
      "  Client[Browser] --> API[Gateway]",
      "  API --> Old[Legacy]",
      "  style Old fill:#fde2e2",
    ].join("\n");

    const after = [
      "flowchart LR",
      "  Client[Browser] --> API[API Gateway]",
      "  API --> Cache[Edge Cache]",
    ].join("\n");

    const ann = annotateMermaidDiff(before, after, "light");
    expect(ann.supported).toBe(true);
    expect(ann.hasChanges).toBe(true);
    expect(ann.counts).toEqual({ added: 1, removed: 1, modified: 1 });
    // Explicit `style Old` is preserved (not overridden by purrDiffRemoved).
    expect(ann.beforeAnnotated).not.toContain("class Old purrDiffRemoved");
    expect(ann.beforeAnnotated).toContain("class API purrDiffModified");
    expect(ann.afterAnnotated).toContain("class Cache purrDiffAdded");
    expect(ann.afterAnnotated).toContain("class API purrDiffModified");
  });

  it("marks non-flowchart/state diagrams as unsupported for semantic diffing", () => {
    const idx = indexMermaidSource("sequenceDiagram\n  participant Web\n  Web->>API: GET");
    expect(idx.nodes.get("Web")?.line).toBe(2);

    const ann = annotateMermaidDiff(
      "sequenceDiagram\n  A->>B: 1",
      "sequenceDiagram\n  A->>B: 2",
      "dark",
    );
    expect(ann.supported).toBe(false);
    expect(ann.hasChanges).toBe(false);
  });

  it("handles & inside labels, hyphenated node IDs, and duplicate labels without guessing (M6)", () => {
    const withAmp = indexMermaidSource("flowchart LR\n  A[Paid & delivered] --> B[Done]");
    expect([...withAmp.nodes.keys()]).toEqual(["A", "B"]);
    expect(withAmp.nodes.get("A")?.label).toBe("Paid & delivered");

    const hyphenDiff = annotateMermaidDiff(
      "flowchart LR\n  api-gateway[Foo] --> B",
      "flowchart LR\n  api-gateway[Bar] --> B",
      "light",
    );
    expect(hyphenDiff.hasChanges).toBe(true);
    expect(hyphenDiff.counts).toEqual({ added: 0, removed: 0, modified: 1 });
    expect(hyphenDiff.afterAnnotated).toContain("class api-gateway purrDiffModified");

    const dupSource = ["flowchart LR", "  api-one[Gateway] --> B", "  api-two[Gateway] --> C"].join(
      "\n",
    );

    const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
    const secondG = document.createElementNS("http://www.w3.org/2000/svg", "g");
    secondG.setAttribute("id", "mmd-_r_-flowchart-api-two-1");
    secondG.setAttribute("class", "node");
    const secondText = document.createElementNS("http://www.w3.org/2000/svg", "text");
    secondText.textContent = "Gateway";
    secondG.append(secondText);
    svg.append(secondG);
    expect(resolveMermaidClickLine(secondText, dupSource)).toEqual({
      line: 3,
      nodeId: "api-two",
      label: "Gateway",
    });

    // Without an exact node ID, ambiguous duplicate label returns null instead of guessing line 2.
    const anonG = document.createElementNS("http://www.w3.org/2000/svg", "g");
    anonG.setAttribute("class", "node");
    const anonText = document.createElementNS("http://www.w3.org/2000/svg", "text");
    anonText.textContent = "Gateway";
    anonG.append(anonText);
    svg.append(anonG);
    expect(resolveMermaidClickLine(anonText, dupSource)).toBeNull();
  });

  it("detects edge label changes, parallel & edges, and state [*] start transitions (M7)", () => {
    const labelChange = annotateMermaidDiff(
      "flowchart LR\n  A -->|yes| B",
      "flowchart LR\n  A -->|no| B",
      "light",
    );
    expect(labelChange.hasChanges).toBe(true);
    expect(labelChange.counts).toEqual({ added: 0, removed: 0, modified: 1 });

    const parallel = indexMermaidSource("flowchart LR\n  A & B --> C");
    expect(parallel.nodes.get("A")?.edges).toEqual(["A-->C|"]);
    expect(parallel.nodes.get("B")?.edges).toEqual(["B-->C|"]);

    const stateStart = annotateMermaidDiff(
      "stateDiagram-v2\n  [*] --> Idle\n  Idle --> Active",
      "stateDiagram-v2\n  [*] --> Active\n  Idle --> Active",
      "dark",
    );
    expect(stateStart.hasChanges).toBe(true);
    expect(stateStart.counts).toEqual({ added: 0, removed: 0, modified: 2 });
  });

  it("records exact bodyStartLine on nested Markdown list fences so click-to-line avoids list-marker offset (m3)", () => {
    const md = ["-", "  ```mermaid", "  graph TD", "  A --> B", "  ```"].join("\n");
    const model = buildMarkdownDiff({
      file: {
        path: "doc.md",
        oldPath: "doc.md",
        displayPath: "doc.md",
        status: "modified",
        oldBlob: null,
        newBlob: null,
        binary: false,
        additions: 0,
        deletions: 0,
        hunks: [],
      },
      baseText: md,
      headText: md,
    });
    const fenceLine = model.lines.find((l) => l.fenceMeta?.isMermaid);
    expect(fenceLine?.fenceMeta?.bodyStartLine).toBe(3);
    // Diagram line 2 (`A --> B`) maps to bodyStartLine + (2 - 1) = document line 4.
    expect((fenceLine?.fenceMeta?.bodyStartLine ?? 0) + 2 - 1).toBe(4);
  });

  it("handles compact flowchart arrows (A-->B, A-->|yes|B, api-gateway-->B) without breaking hyphenated IDs (M1)", () => {
    const compact = indexMermaidSource("flowchart LR\n  A-->|yes|B\n  api-gateway-->C");
    expect([...compact.nodes.keys()]).toEqual(["A", "B", "api-gateway", "C"]);
    expect(compact.nodes.get("A")?.edges).toEqual(["A-->B|yes"]);
    expect(compact.nodes.get("api-gateway")?.edges).toEqual(["api-gateway-->C|"]);

    const compactDiff = annotateMermaidDiff(
      "flowchart LR\n  A-->B",
      "flowchart LR\n  A-->C",
      "light",
    );
    expect(compactDiff.hasChanges).toBe(true);
    expect(compactDiff.counts).toEqual({ added: 1, removed: 1, modified: 1 });
  });

  it("preserves semicolons inside quoted labels while splitting top-level multi-statement lines (M2)", () => {
    const quoted = indexMermaidSource('flowchart LR\n  A["hello; friend"] --> B');
    expect([...quoted.nodes.keys()]).toEqual(["A", "B"]);
    expect(quoted.nodes.get("A")?.label).toBe("hello; friend");

    const quotedDiff = annotateMermaidDiff(
      'flowchart LR\n  A["hello; world"] --> B',
      'flowchart LR\n  A["hello; friend"] --> B',
      "light",
    );
    expect(quotedDiff.hasChanges).toBe(true);
    expect(quotedDiff.counts).toEqual({ added: 0, removed: 0, modified: 1 });

    const multi = indexMermaidSource("flowchart LR\n  A --> B; B --> C");
    expect([...multi.nodes.keys()]).toEqual(["A", "B", "C"]);
    expect(multi.nodes.get("A")?.edges).toEqual(["A-->B|"]);
    expect(multi.nodes.get("B")?.edges).toEqual(["B-->C|"]);
  });

  it("indexes statements sharing the flowchart header line and inline author styles", () => {
    const oneLine = indexMermaidSource("graph TD; A-->B");
    expect([...oneLine.nodes.keys()]).toEqual(["A", "B"]);
    expect(oneLine.nodes.get("A")?.line).toBe(1);
    expect(oneLine.nodes.get("B")?.line).toBe(1);

    const diff = annotateMermaidDiff("graph TD; A-->B", "graph TD; A-->C", "light");
    expect(diff.hasChanges).toBe(true);
    expect(diff.counts).toEqual({ added: 1, removed: 1, modified: 1 });

    const inlineStyle = annotateMermaidDiff(
      "flowchart LR; A-->B; style B fill:#fde2e2",
      "flowchart LR; A-->C",
      "light",
    );
    expect(inlineStyle.beforeAnnotated).not.toContain("class B purrDiffRemoved");
    expect(inlineStyle.afterAnnotated).toContain("class C purrDiffAdded");
  });

  it("resolves clicks on shape boxes (not just text) in flowcharts and sequence diagrams", () => {
    const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");

    // Sequence diagram: <rect class="actor actor-top"> is a sibling of <text> inside <g>.
    const seqSource =
      "sequenceDiagram\n  participant Web\n  participant Server\n  Web->>Server: GET";
    const actorG = document.createElementNS("http://www.w3.org/2000/svg", "g");
    const actorRect = document.createElementNS("http://www.w3.org/2000/svg", "rect");
    actorRect.setAttribute("class", "actor actor-top");
    const actorText = document.createElementNS("http://www.w3.org/2000/svg", "text");
    actorText.setAttribute("class", "actor actor-box");
    actorText.textContent = "Server";
    actorG.append(actorRect, actorText);
    svg.append(actorG);

    expect(resolveMermaidClickLine(actorRect, seqSource)).toEqual({
      line: 3,
      nodeId: "Server",
      label: "Server",
    });

    // Flowchart: clicking <rect class="basic label-container"> inside <g class="node">.
    const flowSource = "flowchart LR\n  Client[Browser] --> Edge[Rate Limiter]";
    const nodeG = document.createElementNS("http://www.w3.org/2000/svg", "g");
    nodeG.setAttribute("id", "mmd-_r_-purr-mermaid-1-flowchart-Edge-1");
    nodeG.setAttribute("class", "node default");
    const nodeRect = document.createElementNS("http://www.w3.org/2000/svg", "rect");
    nodeRect.setAttribute("class", "basic label-container");
    nodeG.append(nodeRect);
    svg.append(nodeG);

    expect(resolveMermaidClickLine(nodeRect, flowSource)).toEqual({
      line: 2,
      nodeId: "Edge",
      label: "Rate Limiter",
    });
  });
});

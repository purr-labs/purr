// Fixed corpus performance test for HighlightService worker pool.
// Measures total wall time and process RSS across deterministic
// TS, TSX, JS, Markdown, and JSON files of various sizes.
// See docs/superpowers/specs/2026-11-03-tree-sitter-highlighting-design.md §9.

import assert from "node:assert/strict";
import { test } from "node:test";

import { createDisposerScope } from "../src/cache.ts";
import { HighlightService } from "../src/highlightService.ts";
import { tmpDir } from "./helpers/tmp.ts";

// Bounds from spec §9, measured on one machine on 2026-11-04 (medians of five
// runs). highlight.js, the baseline, ran this corpus in ~800 ms and kept
// 176 MB settled RSS; tree-sitter runs it in ~900 ms and keeps ~257 MB.
const WALL_TIME_BOUND_MS = 1_500;

// Settled RSS at most 150 MB above highlight.js's median (176 MB).
const RSS_BOUND_BYTES = 326 * 1024 * 1024;

const WORDS = [
  "widget",
  "purr",
  "render",
  "chunk",
  "anchor",
  "scroll",
  "layout",
  "commit",
  "effect",
  "signal",
  "buffer",
  "stream",
  "parser",
  "token",
  "cache",
  "window",
  "state",
  "scope",
];

const seeded = (seed: number) => () => {
  seed = (Math.imul(seed, 1103515245) + 12345) >>> 0;
  return seed / 2 ** 32;
};

const generateTs = (lines: number, seed: number): string => {
  const rand = seeded(seed);
  const w = () => WORDS[Math.floor(rand() * WORDS.length)]!;
  const out: string[] = [];
  for (let i = 0; i < lines; i++) {
    switch (i % 5) {
      case 0:
        out.push(`export interface ${w().toUpperCase()}${i} { ${w()}: number; ${w()}?: string; }`);
        break;
      case 1:
        out.push(`export const ${w()}${i} = (a: number, b: string): boolean => a > ${i % 100};`);
        break;
      case 2:
        out.push(`// Helper comment describing ${w()} and ${w()} for line ${i}`);
        break;
      case 3:
        out.push(
          `const ${w()}${i}Val = [${Array.from({ length: 3 }, () => `"${w()}"`).join(", ")}];`,
        );
        break;
      default:
        out.push(
          `function process${w().toUpperCase()}${i}(item: ${w().toUpperCase()}${Math.max(0, i - 4)}): void { console.log(item); }`,
        );
        break;
    }
  }
  return out.join("\n") + "\n";
};

const generateJs = (lines: number, seed: number): string => {
  const rand = seeded(seed);
  const w = () => WORDS[Math.floor(rand() * WORDS.length)]!;
  const out: string[] = [];
  for (let i = 0; i < lines; i++) {
    switch (i % 4) {
      case 0:
        out.push(`export const ${w()}${i} = (${w()}, ${w()}) => \`${w()}-\${${w()}}\`;`);
        break;
      case 1:
        out.push(`if (${w()}.${w()} > ${i % 50}) { ${w()}("${w()}"); }`);
        break;
      case 2:
        out.push(`// JS comment for step ${i}: verify ${w()}`);
        break;
      default:
        out.push(`const config${i} = { ${w()}: ${i}, ${w()}: true, ${w()}: "${w()}" };`);
        break;
    }
  }
  return out.join("\n") + "\n";
};

const generateTsx = (lines: number, seed: number): string => {
  const rand = seeded(seed);
  const w = () => WORDS[Math.floor(rand() * WORDS.length)]!;
  const out: string[] = [];
  for (let i = 0; i < lines; i++) {
    switch (i % 4) {
      case 0:
        out.push(`export const Comp${i} = (props: { ${w()}: string }): JSX.Element => (`);
        break;
      case 1:
        out.push(`  <div className="${w()}-container" data-id="${i}">`);
        break;
      case 2:
        out.push(`    <span>{props.${w()}}</span>`);
        break;
      default:
        out.push(`  </div>\n);`);
        break;
    }
  }
  return out.join("\n") + "\n";
};

const generateJson = (items: number, seed: number): string => {
  const rand = seeded(seed);
  const w = () => WORDS[Math.floor(rand() * WORDS.length)]!;
  const obj: Record<string, unknown> = {};
  for (let i = 0; i < items; i++) {
    obj[`${w()}_${i}`] = {
      id: i,
      name: `${w()}-${i}`,
      enabled: i % 2 === 0,
      tags: [w(), w()],
      value: i * 1.5,
    };
  }
  return JSON.stringify(obj, null, 2) + "\n";
};

const generateMarkdown = (sections: number, seed: number): string => {
  const rand = seeded(seed);
  const w = () => WORDS[Math.floor(rand() * WORDS.length)]!;
  const out: string[] = [];
  for (let i = 0; i < sections; i++) {
    out.push(`# Section ${i}: ${w()}`);
    out.push(
      `This is a paragraph discussing **${w()}** and *${w()}*. It provides important context.`,
    );
    out.push(`- Item 1: ${w()}`);
    out.push(`- Item 2: ${w()}`);
    out.push("```typescript");
    out.push(`export const code${i} = (): string => "${w()}";`);
    out.push("```\n");
  }
  return out.join("\n");
};

interface CorpusItem {
  blob: string;
  language: string;
  content: string;
}

const buildCorpus = (): CorpusItem[] => [
  // Small
  { blob: "ts-s", language: "typescript", content: generateTs(60, 1) },
  { blob: "tsx-s", language: "tsx", content: generateTsx(60, 2) },
  { blob: "js-s", language: "javascript", content: generateJs(60, 3) },
  { blob: "json-s", language: "json", content: generateJson(30, 4) },
  { blob: "md-s", language: "markdown", content: generateMarkdown(10, 5) },
  // Medium
  { blob: "ts-m", language: "typescript", content: generateTs(500, 6) },
  { blob: "tsx-m", language: "tsx", content: generateTsx(500, 7) },
  { blob: "js-m", language: "javascript", content: generateJs(500, 8) },
  { blob: "json-m", language: "json", content: generateJson(300, 9) },
  { blob: "md-m", language: "markdown", content: generateMarkdown(80, 10) },
  // Large
  { blob: "ts-l", language: "typescript", content: generateTs(2500, 11) },
  { blob: "tsx-l", language: "tsx", content: generateTsx(2500, 12) },
  { blob: "js-l", language: "javascript", content: generateJs(2500, 13) },
  { blob: "json-l", language: "json", content: generateJson(1500, 14) },
  { blob: "md-l", language: "markdown", content: generateMarkdown(400, 15) },
  // > 512 KB
  { blob: "ts-huge", language: "typescript", content: generateTs(9000, 16) },
];

const mb = (bytes: number): string => (bytes / (1024 * 1024)).toFixed(1);

const median = (values: number[]): number => {
  const sorted = values.toSorted((a, b) => a - b);
  return sorted[Math.floor(sorted.length / 2)]!;
};

/** Settles the process and returns what it keeps: the lowest RSS over a few full-GC rounds. */
const settledRss = async (): Promise<number> => {
  let rssBytes = Number.POSITIVE_INFINITY;
  for (let round = 0; round < 3; round++) {
    // @ts-expect-error Bun test runner
    Bun.gc(true);
    await new Promise((resolve) => setTimeout(resolve, 300));
    rssBytes = Math.min(rssBytes, process.memoryUsage().rss);
  }
  return rssBytes;
};

/** RSS settles noisily (about ±50 MB per run on one machine), so bounds apply to medians. */
const RUNS = 3;

void test("highlight pool processes fixed corpus within time and memory bounds", async (t) => {
  const corpus = buildCorpus();
  const hasOver512Kb = corpus.some((item) => Buffer.byteLength(item.content, "utf8") > 512 * 1024);
  assert.ok(hasOver512Kb, "corpus must include at least one file > 512 KB");

  const wallTimes: number[] = [];
  const peaks: number[] = [];
  const settled: number[] = [];
  for (let run = 0; run < RUNS; run++) {
    // A fresh pool and cache per run, so every run highlights cold.
    const scope = createDisposerScope();
    const service = new HighlightService({
      cacheDir: tmpDir(t, "purr-highlight-pool-perf-"),
      scope,
    });
    try {
      // Peak RSS while the pool works (sampled); the settled figure is what it keeps.
      let peakRssBytes = process.memoryUsage().rss;
      const sampler = setInterval(() => {
        peakRssBytes = Math.max(peakRssBytes, process.memoryUsage().rss);
      }, 10);
      const t0 = performance.now();
      const results = await Promise.all(
        corpus.map((item) => service.highlight(item.blob, item.language, async () => item.content)),
      );
      wallTimes.push(performance.now() - t0);
      clearInterval(sampler);
      peaks.push(peakRssBytes);

      for (let i = 0; i < corpus.length; i++) {
        const lines = results[i];
        const item = corpus[i]!;
        assert.ok(
          lines !== undefined && lines !== null,
          `expected highlighted lines for ${item.blob}`,
        );
        assert.ok(lines.length > 0, `expected non-empty lines for ${item.blob}`);
      }
      results.length = 0;
      settled.push(await settledRss());
    } finally {
      await service.stop();
      scope.dispose();
    }
  }

  const wallTimeMs = median(wallTimes);
  const rssBytes = median(settled);
  t.diagnostic(
    `corpus=${corpus.length} files runs=${RUNS} medians: wallTime=${wallTimeMs.toFixed(0)}ms peakRss=${mb(median(peaks))}MB settledRss=${mb(rssBytes)}MB`,
  );

  assert.ok(
    wallTimeMs < WALL_TIME_BOUND_MS,
    `median wall time ${wallTimeMs.toFixed(0)}ms exceeded bound ${WALL_TIME_BOUND_MS}ms`,
  );
  assert.ok(
    rssBytes < RSS_BOUND_BYTES,
    `median settled process RSS ${mb(rssBytes)}MB exceeded bound ${mb(RSS_BOUND_BYTES)}MB`,
  );
});

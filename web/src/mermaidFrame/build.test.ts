// The frame bundle is one self-contained script (the frame may load nothing), safe to inline in
// the frame document, and Mermaid lives only there: the app's own build carries none of it.

import type { Rollup } from "vite";
import { build } from "vite";
import { describe, expect, it } from "vitest";

/** The chunks a build emits, unwritten. */
const chunksOf = async (configFile: string): Promise<Rollup.OutputChunk[]> => {
  const res = await build({ configFile, logLevel: "silent", build: { write: false } });
  const result = Array.isArray(res) ? res[0] : res;
  if (!result || !("output" in result)) throw new Error("Expected RollupOutput with output array");
  return result.output.filter((item): item is Rollup.OutputChunk => item.type === "chunk");
};

const fromMermaid = (id: string): boolean => /[\\/]node_modules[\\/]mermaid[\\/]/.test(id);

describe("the Mermaid frame build", () => {
  it("is one script, with Mermaid in it, loading nothing and never closing a script element", async () => {
    const chunks = await chunksOf("./web/mermaid-frame.vite.config.ts");
    expect(chunks.map((chunk) => chunk.fileName)).toEqual(["mermaid-frame/runtime.js"]);
    const [frame] = chunks;
    expect(frame!.dynamicImports).toEqual([]);
    expect(frame!.imports).toEqual([]);
    expect(frame!.code).not.toMatch(/\bimport\(/);
    expect(frame!.code).not.toMatch(/<\/script/i);
    expect(Object.keys(frame!.modules).some(fromMermaid)).toBe(true);
  }, 120_000);

  it("is the only build with Mermaid: the app's chunks carry none of it", async () => {
    const chunks = await chunksOf("./web/vite.config.ts");
    const carrying = chunks.filter((chunk) => Object.keys(chunk.modules).some(fromMermaid));
    expect(carrying.map((chunk) => chunk.fileName)).toEqual([]);
  }, 180_000);
});

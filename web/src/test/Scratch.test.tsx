import { render, screen } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { build } from "vite";
import { generateScopedName } from "../../vite.config.ts";
import { Scratch } from "./Scratch.tsx";
import styles from "./Scratch.module.css";

describe("CSS Modules configuration round-trip", () => {
  it("uses original class name in tests with classNameStrategy: non-scoped", () => {
    render(<Scratch>hello</Scratch>);
    const el = screen.getByTestId("scratch-box");
    // Under vitest with classNameStrategy: "non-scoped", the class in DOM equals the original kebab-case name
    expect(styles["scratch-box"]).toBe("scratch-box");
    expect(el.className).toBe("scratch-box");
  });

  it("generates scoped name matching RFC spec (Basename__class)", () => {
    expect(generateScopedName("scratch-box", "/path/to/Scratch.module.css")).toBe(
      "Scratch__scratch-box",
    );
  });

  it("builds scoped class in Vite production transform", async () => {
    const res = await build({
      configFile: "./web/vite.config.ts",
      build: {
        write: false,
        lib: {
          entry: "./src/test/Scratch.tsx",
          formats: ["es"],
        },
      },
    });

    const buildResult = Array.isArray(res) ? res[0] : res;
    if (!buildResult || !("output" in buildResult)) {
      throw new Error("Expected build output with chunks");
    }

    const jsChunk = buildResult.output.find(
      (f): f is typeof f & { code: string } => f.fileName.endsWith(".js") && "code" in f,
    );
    const cssChunk = buildResult.output.find(
      (f): f is typeof f & { source: string | Uint8Array } =>
        f.fileName.endsWith(".css") && "source" in f,
    );

    expect(jsChunk).toBeDefined();
    if (jsChunk && "code" in jsChunk) {
      expect(jsChunk.code).toContain('"Scratch__scratch-box"');
    }

    expect(cssChunk).toBeDefined();
    if (cssChunk && "source" in cssChunk) {
      expect(String(cssChunk.source)).toContain(".Scratch__scratch-box");
    }
  });
});

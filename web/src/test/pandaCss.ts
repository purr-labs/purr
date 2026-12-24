import { createRequire } from "node:module";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "../../..");

/**
 * The CSS Panda's own native compiler generates from the real config and sources, and the config
 * as it resolved it. The compiler can't run in a VM context: a test that calls this belongs in
 * `NEEDS_FULL_WORKER` (web/vite.config.ts).
 */
export const generatePandaCss = async (): Promise<{ css: string; config: unknown }> => {
  const req = createRequire(import.meta.url);
  const reqVite = createRequire(req.resolve("@pandacss/vite"));
  const compilerMod: unknown = reqVite("@pandacss/compiler");
  if (
    typeof compilerMod !== "object" ||
    compilerMod === null ||
    !("createNodeDriver" in compilerMod) ||
    typeof compilerMod.createNodeDriver !== "function"
  ) {
    throw new Error("Expected @pandacss/compiler's createNodeDriver");
  }
  const driver: unknown = await Reflect.apply(compilerMod.createNodeDriver, undefined, [
    { cwd: repoRoot, configPath: resolve(repoRoot, "panda.config.ts") },
  ]);
  if (
    typeof driver !== "object" ||
    driver === null ||
    !("parseFiles" in driver) ||
    typeof driver.parseFiles !== "function" ||
    !("cssgen" in driver) ||
    typeof driver.cssgen !== "function" ||
    !("config" in driver)
  ) {
    throw new Error("Expected a Panda NodeDriver");
  }
  Reflect.apply(driver.parseFiles, driver, []);
  const output: unknown = Reflect.apply(driver.cssgen, driver, []);
  if (typeof output !== "object" || output === null || !("css" in output)) {
    throw new Error("Expected cssgen output");
  }
  return { css: String(output.css), config: driver.config };
};

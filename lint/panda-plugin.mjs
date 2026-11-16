import { existsSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { createPandaPlugin } from "@pandacss/eslint-plugin";

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const cwd = existsSync(resolve(process.cwd(), "panda.config.ts")) ? process.cwd() : repoRoot;
const configPath = process.env.PANDA_CONFIG_PATH ?? resolve(cwd, "panda.config.ts");

const { rules } = await createPandaPlugin({ cwd, configPath });

export default {
  meta: { name: "@pandacss" },
  rules,
};

import { readdirSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { beforeAll, describe, expect, it } from "vitest";

// The class names a recipe puts on an element say nothing about whether Panda generated a
// rule for them: Panda emits a variant's CSS only when it sees that variant used on a
// component it tracks (the recipe's `jsx`). jsdom has the class either way, so these tests
// read the CSS that Panda's own native compiler generates from the real config and sources.

const testDir = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(testDir, "../../../..");
const webSrcRoot = resolve(testDir, "../..");

const BUTTON_COMPONENTS = ["Button", "IconButton"] as const;
const VARIANT_PROPS = ["size", "shape", "variant"] as const;

function walkNonTestSourceFiles(dir: string): string[] {
  const out: string[] = [];
  for (const ent of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, ent.name);
    if (ent.isDirectory()) out.push(...walkNonTestSourceFiles(full));
    else if (ent.name.endsWith(".tsx") && !ent.name.includes(".test.")) out.push(full);
  }
  return out.toSorted();
}

/**
 * The text of the opening tag that starts at `start` (just past `<Name`), with everything
 * inside `{...}` blanked out: a nested element in a prop (`render={<Button size="sm" />}`) is
 * found on its own, and an arrow's `>` does not end the tag.
 */
function openingTagTopLevel(source: string, start: number): string {
  let depth = 0;
  let quote: string | null = null;
  let out = "";
  for (let i = start; i < source.length; i++) {
    const ch = source[i]!;
    if (quote) {
      if (ch === quote) quote = null;
      if (depth === 0) out += ch;
      continue;
    }
    if (ch === "{") depth++;
    else if (ch === "}") depth--;
    else if (ch === '"' || ch === "'") quote = ch;
    else if (depth === 0 && ch === ">") return out;
    out += depth === 0 && ch !== "}" ? ch : " ";
  }
  return out;
}

/** Every `size`/`shape`/`variant` written as a string literal on a `<Button>` or `<IconButton>`. */
function literalButtonVariants(): { prop: string; value: string; where: string }[] {
  const found: { prop: string; value: string; where: string }[] = [];
  const tagPattern = new RegExp(`<(${BUTTON_COMPONENTS.join("|")})(?=[\\s/>])`, "g");
  const attrPattern = new RegExp(`(?:^|\\s)(${VARIANT_PROPS.join("|")})="([^"]*)"`, "g");
  for (const file of walkNonTestSourceFiles(webSrcRoot)) {
    const source = readFileSync(file, "utf8");
    for (const tag of source.matchAll(tagPattern)) {
      const attrs = openingTagTopLevel(source, tag.index + tag[0].length);
      for (const attr of attrs.matchAll(attrPattern)) {
        found.push({ prop: attr[1]!, value: attr[2]!, where: relative(repoRoot, file) });
      }
    }
  }
  return found;
}

/** `value[key]` when `value` is an object that has it. */
function field(value: unknown, key: string): unknown {
  if (typeof value !== "object" || value === null || !(key in value)) return undefined;
  const found: unknown = Reflect.get(value, key);
  return found;
}

let css = "";
/** The button recipe's `variants`, from the config as Panda resolved it. */
let buttonVariants: unknown;

beforeAll(async () => {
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
  css = String(output.css);
  // The config as Panda resolved it, not a second import of panda.config.ts.
  buttonVariants = field(
    field(field(field(driver.config, "theme"), "recipes"), "button"),
    "variants",
  );
  if (buttonVariants === undefined) throw new Error("Expected the button recipe's variants");
}, 30_000);

/** The declarations of the rule for exactly this selector, or undefined if Panda emitted none. */
function ruleBody(selector: string): string | undefined {
  const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return new RegExp(`(?:^|[\\s,}])${escaped}\\s*\\{([^}]*)\\}`).exec(css)?.[1];
}

describe("button recipe CSS that Panda generates", () => {
  it("has a rule for every size, shape and variant written literally on a Button or IconButton", () => {
    const uses = literalButtonVariants();
    // The scan itself works: these are known uses (SearchPanel's `?` pill, the xs icon buttons).
    expect(uses).toContainEqual(expect.objectContaining({ prop: "shape", value: "pill" }));
    expect(uses).toContainEqual(expect.objectContaining({ prop: "size", value: "xs" }));

    const missing: string[] = [];
    for (const { prop, value, where } of uses) {
      const style = field(field(buttonVariants, prop), value);
      if (typeof style !== "object" || style === null) {
        missing.push(`${where}: ${prop}="${value}" is not a button recipe value`);
        continue;
      }
      // A value with no styles of its own (`md`, `default`) has no rule to generate.
      if (Object.keys(style).length === 0) continue;
      if (ruleBody(`.ui-btn--${prop}_${value}`) === undefined) {
        missing.push(
          `${where}: ${prop}="${value}" has no generated .ui-btn--${prop}_${value} rule`,
        );
      }
    }
    expect([...new Set(missing)]).toEqual([]);
  });

  it("gives the pill shape a fully round border radius", () => {
    expect(ruleBody(".ui-btn--shape_pill")).toMatch(/border-radius:\s*var\(--radii-full\)/);
  });

  it("takes the padding off an xs icon button, so it is exactly the iconXs square", () => {
    // `icon_true` pads every icon button; xs is the fixed 22px square, so the compound zeroes it.
    const body = ruleBody(".ui-btn--compound__icon_true__size_xs");
    expect(body).toMatch(/padding-block:\s*var\(--spacing-0\)/);
    expect(body).toMatch(/padding-inline:\s*var\(--spacing-0\)/);
  });
});

describe("an aria-disabled button looks exactly like a disabled one", () => {
  // A control that must keep focus while inert (the artifact switcher's end steppers) is
  // `aria-disabled="true"` rather than `disabled`; the recipe styles the two alike.
  const ARIA = '[aria-disabled="true"]';

  /** Every selector group of the button recipe's rules that mentions `:disabled`. */
  function disabledGroups(): string[][] {
    const groups: string[][] = [];
    for (const match of css.matchAll(/(?:^|[{}])\s*([^{}@]+?)\s*\{/g)) {
      const selectors = match[1]!.split(",").map((selector) => selector.trim());
      if (selectors.some((s) => /^\.ui-btn[\s\-:[.]|^\.ui-btn$/.test(s) && s.includes(":disabled")))
        groups.push(selectors);
    }
    return groups;
  }

  it("finds the recipe's disabled rules", () => {
    // The scan works: the base's dimmed state, a variant's hover guard, the compound's.
    const all = disabledGroups().flat();
    expect(all).toContain('.ui-btn:disabled:not([aria-busy="true"])');
    expect(all).toContain(
      '.ui-btn--variant_ghost:hover:not(:disabled):not([aria-disabled="true"])',
    );
    expect(all.some((s) => s.startsWith(".ui-btn--compound__shape_joinEnd"))).toBe(true);
  });

  it("pairs every :disabled selector with its aria-disabled twin, and guards hovers against both", () => {
    const missing: string[] = [];
    for (const group of disabledGroups()) {
      for (const selector of group) {
        if (selector.includes(":not(:disabled)")) {
          if (!selector.includes(`:not(${ARIA})`)) missing.push(`${selector} (hover guard)`);
        } else if (selector.includes(":disabled")) {
          const twin = selector.replaceAll(":disabled", ARIA);
          if (!group.includes(twin)) missing.push(`${selector} (no ${twin})`);
        }
      }
    }
    expect(missing).toEqual([]);
  });
});

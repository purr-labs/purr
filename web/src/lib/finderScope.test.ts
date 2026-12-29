import { describe, expect, it } from "vitest";
import { ALL_SCOPE, type PrScopesPayload } from "@purr/api-types";

import {
  initialScope,
  inScope,
  loadRememberedScope,
  menuRepos,
  rememberScope,
  scopeLabel,
  scopeMenuChoices,
  widen,
} from "./finderScope.ts";
import { persistSession, readSession } from "./uiState.ts";
import { OTHER_HOST } from "../test/hosts.ts";
import { ownerScope, repoScope } from "../test/scopes.ts";

const DEMO = repoScope("faux-org/demo");
const OWNER = ownerScope("faux-org");

const pr = (
  nameWithOwner: string,
  on: { host?: string; several?: boolean } = {},
): { scopes: PrScopesPayload } => ({
  scopes: {
    repo: repoScope(nameWithOwner, on),
    owner: ownerScope(nameWithOwner.slice(0, nameWithOwner.indexOf("/")), on),
  },
});

describe("what the chip says", () => {
  it("labels only a narrowed scope — everything shows no chip at all", () => {
    expect(scopeLabel(DEMO)).toBe("faux-org/demo");
    expect(scopeLabel(OWNER)).toBe("faux-org");
    expect(scopeLabel(ALL_SCOPE)).toBeNull();
  });

  it("names the server once purr has several", () => {
    const named = repoScope("octo/smoke", { host: OTHER_HOST, several: true });
    expect(scopeLabel(named)).toBe("octo/smoke · ghe.example.com");
  });
});

describe("the widen state machine", () => {
  it("Backspace widens to the owner on the same server, then to everything", () => {
    for (const on of [{}, { host: OTHER_HOST, several: true }]) {
      const repo = repoScope("faux-org/demo", on);
      const owner = widen(repo);
      expect(owner).toEqual(ownerScope("faux-org", on));
      expect(widen(owner)).toEqual(ALL_SCOPE);
    }
    expect(widen(ALL_SCOPE)).toEqual(ALL_SCOPE);
  });
});

describe("inScope, the hard filter", () => {
  it("keeps only the chip's repo under a repo scope", () => {
    expect(inScope(DEMO, pr("faux-org/demo"))).toBe(true);
    expect(inScope(DEMO, pr("faux-org/other"))).toBe(false);
    expect(inScope(DEMO, pr("someone/demo"))).toBe(false);
    // However the provider spells the name.
    expect(inScope(DEMO, pr("Faux-org/Demo"))).toBe(true);
  });

  it("keeps every repo of the owner under an owner scope", () => {
    expect(inScope(OWNER, pr("faux-org/demo"))).toBe(true);
    expect(inScope(OWNER, pr("faux-org/anything"))).toBe(true);
    expect(inScope(OWNER, pr("someone/demo"))).toBe(false);
  });

  it("keeps nothing of another server's repo or owner of the same name", () => {
    const elsewhere = pr("faux-org/demo", { host: OTHER_HOST });
    expect(inScope(DEMO, elsewhere)).toBe(false);
    expect(inScope(OWNER, elsewhere)).toBe(false);
    expect(inScope(ALL_SCOPE, elsewhere)).toBe(true);
  });

  it("keeps a change on no server under everything alone", () => {
    expect(inScope(ALL_SCOPE, {})).toBe(true);
    expect(inScope(OWNER, {})).toBe(false);
    expect(inScope(DEMO, {})).toBe(false);
  });
});

describe("initialScope precedence", () => {
  const recent = pr("other/tools");

  it("prefers the PR the selector opened over, even to an explicit choice", () => {
    const over = { currentPr: pr("cli/cli"), startedIn: DEMO, recent };
    expect(initialScope({ ...over, remembered: DEMO })).toEqual(repoScope("cli/cli"));
    // It needs no remembered choice, so it doesn't wait for one.
    expect(initialScope({ ...over, remembered: undefined })).toEqual(repoScope("cli/cli"));
  });

  it("opens over a change on no server under everything, the one scope that has it", () => {
    expect(initialScope({ currentPr: {}, remembered: DEMO })).toEqual(ALL_SCOPE);
  });

  it("then the remembered choice, which beats the derived defaults", () => {
    expect(initialScope({ remembered: OWNER, startedIn: DEMO, recent })).toEqual(OWNER);
  });

  it("is not known while the remembered choice is still being read", () => {
    expect(initialScope({ remembered: undefined, startedIn: DEMO, recent })).toBeNull();
  });

  it("then the repo purr was started in, then the last active repo, then everything", () => {
    expect(initialScope({ remembered: null, startedIn: DEMO, recent })).toEqual(DEMO);
    expect(initialScope({ remembered: null, startedIn: null, recent })).toEqual(recent.scopes.repo);
    expect(initialScope({ remembered: null, recent: {} })).toEqual(ALL_SCOPE);
    expect(initialScope({ remembered: null })).toEqual(ALL_SCOPE);
  });
});

describe("remembering an explicit choice", () => {
  // Persisted through the durable UI store, NOT localStorage: purr binds a
  // random port and localStorage is keyed by origin, so a relaunch would land
  // on a new origin and silently forget. The vitest setup resets that store
  // between cases (see src/test/setup.ts).

  it("remembers per variant, so ⌘K and the landing do not fight", () => {
    rememberScope("dialog", DEMO);
    rememberScope("inline", OWNER);
    expect(loadRememberedScope("dialog")).toBe(DEMO.scope);
    expect(loadRememberedScope("inline")).toBe(OWNER.scope);
  });

  it("stores the server's own name of it, whatever the label says", () => {
    rememberScope("inline", DEMO);
    expect(readSession().finderScope).toEqual({ inline: "repo:github.com/faux-org/demo" });
    // A second variant patches the same key rather than replacing it.
    rememberScope("dialog", OWNER);
    expect(readSession().finderScope).toEqual({
      inline: "repo:github.com/faux-org/demo",
      dialog: "owner:github.com/faux-org",
    });
  });

  it("starts with nothing remembered", () => {
    expect(loadRememberedScope("inline")).toBeNull();
    expect(loadRememberedScope("dialog")).toBeNull();
  });

  it("treats everything as nothing to remember — it is the fallback, not a choice", () => {
    rememberScope("inline", DEMO);
    rememberScope("inline", ALL_SCOPE);
    expect(loadRememberedScope("inline")).toBeNull();
  });

  it("hands on what an older purr stored as it is, for the server to read", () => {
    persistSession({ finderScope: { inline: "repo:faux-org/demo" } });
    expect(loadRememberedScope("inline")).toBe("repo:faux-org/demo");
  });
});

describe("the chip menu", () => {
  it("puts open tabs first, then recents, MRU, deduped and capped", () => {
    const tabs = [pr("faux-org/demo"), pr("faux-org/demo")];
    const recents = [pr("Faux-org/Demo"), {}, pr("other/tools")];
    expect(menuRepos(tabs, recents)).toEqual([DEMO, repoScope("other/tools")]);

    const many = Array.from({ length: 20 }, (_unused, index) => pr(`o/r${index}`));
    expect(menuRepos([], many)).toHaveLength(8);
  });

  it("offers one name on two servers as two repos", () => {
    const here = pr("octo/smoke", { several: true });
    const there = pr("octo/smoke", { host: OTHER_HOST, several: true });
    expect(menuRepos([here], [there]).map(({ label }) => label)).toEqual([
      "octo/smoke · github.com",
      "octo/smoke · ghe.example.com",
    ]);
  });

  it("offers the chip's owner after the repos, and everything last", () => {
    const chosen: string[] = [];
    const choose = ({ scope }: { scope: string }): void => void chosen.push(scope);
    const choices = scopeMenuChoices(DEMO, [pr("other/tools")], [], choose);
    expect(choices.map(({ label }) => label)).toEqual([
      "other/tools",
      "faux-org (all repos)",
      "Everywhere",
    ]);
    for (const choice of choices) choice.run();
    expect(chosen).toEqual([repoScope("other/tools").scope, OWNER.scope, "all"]);
    expect(scopeMenuChoices(OWNER, [], [], choose).map(({ label }) => label)).toEqual([
      "Everywhere",
    ]);
  });
});

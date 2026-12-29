import { describe, expect, it } from "vitest";
import type { FinderScope } from "@purr/api-types";

import {
  initialScope,
  inScope,
  loadRememberedScope,
  menuRepos,
  parseScopeParam,
  rememberScope,
  repoScopeOf,
  repoScopeOfRef,
  scopeLabel,
  scopeParam,
  scopeRepo,
  widen,
} from "./finderScope.ts";
import { persistSession, readSession } from "./uiState.ts";

const PURR: FinderScope = { kind: "repo", owner: "faux-org", repo: "demo" };
const OWNER: FinderScope = { kind: "owner", owner: "faux-org" };
const ALL: FinderScope = { kind: "global" };

describe("scope params and labels", () => {
  it("round-trips through the wire form the server parses", () => {
    for (const scope of [PURR, OWNER, ALL]) {
      expect(parseScopeParam(scopeParam(scope))).toEqual(scope);
    }
    expect(scopeParam(PURR)).toBe("repo:faux-org/demo");
    expect(scopeParam(OWNER)).toBe("user:faux-org");
    expect(scopeParam(ALL)).toBe("all");
  });

  it("refuses a scope purr could never turn into a gh argument", () => {
    expect(parseScopeParam("repo:../x")).toEqual(ALL);
    expect(parseScopeParam("repo:-flag/repo")).toEqual(ALL);
    expect(parseScopeParam("user:..")).toEqual(ALL);
    expect(parseScopeParam("")).toEqual(ALL);
    expect(parseScopeParam(null)).toEqual(ALL);
    expect(repoScopeOf("a/b/c")).toBeNull();
    expect(repoScopeOf("just-a-name")).toBeNull();
    expect(repoScopeOf(null)).toBeNull();
  });

  it("labels only a narrowed scope — global shows no chip at all", () => {
    expect(scopeLabel(PURR)).toBe("faux-org/demo");
    expect(scopeLabel(OWNER)).toBe("faux-org");
    expect(scopeLabel(ALL)).toBeNull();
  });

  it("only a repo scope names a repo a bare number can scope to", () => {
    expect(scopeRepo(PURR)).toBe("faux-org/demo");
    expect(scopeRepo(OWNER)).toBeNull();
    expect(scopeRepo(ALL)).toBeNull();
  });

  it("canonicalizes case, since GitHub names are case-insensitive", () => {
    expect(repoScopeOf("Faux-org/Demo")).toEqual(PURR);
    expect(repoScopeOf("FAUX-ORG/DEMO")).toEqual(PURR);
    expect(parseScopeParam("REPO:Faux-org/Demo")).toEqual(PURR);
  });
});

describe("the widen state machine", () => {
  it("walks repo → owner → global and stops", () => {
    expect(widen(PURR)).toEqual(OWNER);
    expect(widen(OWNER)).toEqual(ALL);
    expect(widen(ALL)).toEqual(ALL);
  });
});

const pr = (owner: string, repo: string): { repoOwner: string; repoName: string } => ({
  repoOwner: owner,
  repoName: repo,
});

describe("inScope, the hard filter", () => {
  it("keeps only the chip's repo under a repo scope", () => {
    expect(inScope(PURR, pr("faux-org", "demo"))).toBe(true);
    expect(inScope(PURR, pr("faux-org", "other"))).toBe(false);
    expect(inScope(PURR, pr("someone", "purr"))).toBe(false);
    // A candidate that arrived un-canonicalized still matches.
    expect(inScope(PURR, pr("Faux-org", "Demo"))).toBe(true);
  });

  it("keeps every repo of the owner under an owner scope", () => {
    expect(inScope(OWNER, pr("faux-org", "demo"))).toBe(true);
    expect(inScope(OWNER, pr("faux-org", "anything"))).toBe(true);
    expect(inScope(OWNER, pr("someone", "purr"))).toBe(false);
  });

  it("keeps everything globally", () => {
    expect(inScope(ALL, pr("anyone", "anything"))).toBe(true);
  });
});

describe("initialScope precedence", () => {
  it("prefers the PR the selector opened over, even to an explicit choice", () => {
    expect(
      initialScope({
        currentPr: pr("cli", "cli"),
        remembered: PURR,
        startedInRepo: "faux-org/demo",
        recent: pr("other", "tools"),
      }),
    ).toEqual({ kind: "repo", owner: "cli", repo: "cli" });
  });

  it("then the remembered choice, which beats the derived defaults", () => {
    expect(
      initialScope({
        remembered: OWNER,
        startedInRepo: "faux-org/demo",
        recent: pr("other", "tools"),
      }),
    ).toEqual(OWNER);
  });

  it("then gh's resolved base repo, then the last active repo, then global", () => {
    expect(initialScope({ startedInRepo: "faux-org/demo", recent: pr("other", "tools") })).toEqual(
      PURR,
    );
    expect(initialScope({ recent: pr("Other", "Tools") })).toEqual({
      kind: "repo",
      owner: "other",
      repo: "tools",
    });
    expect(initialScope({})).toEqual(ALL);
  });

  it("skips a source it cannot use rather than falling all the way through", () => {
    // An unusable starting repo must not shadow the next candidate.
    expect(initialScope({ currentPr: null, startedInRepo: "faux-org/demo" })).toEqual(PURR);
    expect(initialScope({ startedInRepo: "nonsense", recent: pr("other", "tools") })).toEqual({
      kind: "repo",
      owner: "other",
      repo: "tools",
    });
  });
});

describe("remembering an explicit choice", () => {
  // Persisted through the durable UI store, NOT localStorage: purr binds a
  // random port and localStorage is keyed by origin, so a relaunch would land
  // on a new origin and silently forget. The vitest setup resets that store
  // between cases (see src/test/setup.ts).

  it("remembers per variant, so ⌘K and the landing do not fight", () => {
    rememberScope("dialog", PURR);
    rememberScope("inline", OWNER);
    expect(loadRememberedScope("dialog")).toEqual(PURR);
    expect(loadRememberedScope("inline")).toEqual(OWNER);
  });

  it("writes through the global uiState schema, in the scope= wire form", () => {
    rememberScope("inline", PURR);
    // The stored value is what the server's own `scope=` parser accepts, so
    // there is exactly one spelling of a scope across client and server.
    expect(readSession().finderScope).toEqual({ inline: "repo:faux-org/demo" });
    // A second variant patches the same key rather than replacing it.
    rememberScope("dialog", OWNER);
    expect(readSession().finderScope).toEqual({
      inline: "repo:faux-org/demo",
      dialog: "user:faux-org",
    });
  });

  it("starts with nothing remembered", () => {
    expect(loadRememberedScope("inline")).toBeNull();
    expect(loadRememberedScope("dialog")).toBeNull();
  });

  it("treats global as nothing to remember — it is the fallback, not a choice", () => {
    rememberScope("inline", PURR);
    rememberScope("inline", ALL);
    expect(loadRememberedScope("inline")).toBeNull();
  });

  it("ignores a stored scope it cannot use, falling back to the derived default", () => {
    // The state file is hand-editable, so a garbage value has to degrade rather
    // than propagate: `null` here means "nothing remembered", and
    // `initialScope` then applies the repo purr was started in exactly as if nothing was stored.
    persistSession({ finderScope: { inline: "repo:../etc/passwd" } });
    expect(loadRememberedScope("inline")).toBeNull();
    expect(
      initialScope({ remembered: loadRememberedScope("inline"), startedInRepo: "o/r" }),
    ).toEqual({
      kind: "repo",
      owner: "o",
      repo: "r",
    });
  });
});

describe("the chip menu's repo list", () => {
  it("puts open tabs first, then recents, MRU, deduped and capped", () => {
    const tabs = [
      {
        locator: "L1",
        repoPath: "faux-org/demo",
        repoName: "demo",
        repoOwner: "faux-org",
        number: 1,
      },
      {
        locator: "L2",
        repoPath: "faux-org/demo",
        repoName: "demo",
        repoOwner: "faux-org",
        number: 2,
      },
    ];
    const recents = [pr("Faux-org", "Demo"), pr("other", "tools")];
    expect(menuRepos(tabs, recents)).toEqual([
      PURR,
      { kind: "repo", owner: "other", repo: "tools" },
    ]);

    const many = Array.from({ length: 20 }, (_unused, index) => pr("o", `r${index}`));
    expect(menuRepos([], many)).toHaveLength(8);
  });
});

describe("a repo whose display path has more than two parts", () => {
  // The display path is the provider's spelling, never split: the owner and name the server sent
  // are what the chip narrows to and filters by.
  const nested = { repoPath: "group/sub/tools", repoOwner: "group/sub", repoName: "tools" };

  it("narrows to the owner and name the server sent", () => {
    expect(repoScopeOfRef(nested)).toEqual({ kind: "repo", owner: "group/sub", repo: "tools" });
    expect(inScope({ kind: "repo", owner: "group/sub", repo: "tools" }, nested)).toBe(true);
    expect(inScope({ kind: "owner", owner: "group/sub" }, nested)).toBe(true);
    expect(inScope({ kind: "owner", owner: "group" }, nested)).toBe(false);
  });

  it("offers it in the chip menu", () => {
    expect(menuRepos([], [nested])).toEqual([{ kind: "repo", owner: "group/sub", repo: "tools" }]);
  });
});

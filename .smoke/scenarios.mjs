// Declarative per-component scenarios for the smoke screenshot/behavior harness.
// Evaluated by .smoke/shots.mjs across core (github-light, github-dark) and full matrices.
//
// SELECTOR RULE: only `role`, `aria-*`, `data-*`, `id`, or tag name.
// Class selectors (.class) are strictly forbidden because CSS Modules rename classes.

import { existsSync, readdirSync, readFileSync } from "node:fs";

// Explicit full-matrix variants: a theme family in its mode, colour vision
// ("default" | "colorblind") and the viewport width.
const variant = (family, mode, { colorVision = "default", width = 1440 } = {}) => ({
  name: `${family}${colorVision === "colorblind" ? "-cb" : ""}${width === 1440 ? "" : `-${width}`}`,
  theme: mode,
  lightTheme: mode === "light" ? family : "purr-light",
  darkTheme: mode === "dark" ? family : "purr-dark",
  colorVision,
  width,
});

// Light and dark of three families, both colour-vision modes, 1440 and 960 px (the #root minimum).
const IDENTITY_VARIANTS = [
  variant("purr-light", "light"),
  variant("purr-dark", "dark"),
  variant("github-light", "light"),
  variant("github-dark", "dark"),
  variant("latte", "light"),
  variant("mocha", "dark"),
  variant("purr-light", "light", { colorVision: "colorblind" }),
  variant("purr-dark", "dark", { colorVision: "colorblind" }),
  variant("purr-light", "light", { width: 960 }),
  variant("purr-dark", "dark", { width: 960 }),
];

// The states that matter less across themes: one light, one dark, the
// colour-blind dark and the narrow light.
const IDENTITY_STATE_VARIANTS = [
  variant("purr-light", "light"),
  variant("purr-dark", "dark"),
  variant("purr-dark", "dark", { colorVision: "colorblind" }),
  variant("purr-light", "light", { width: 960 }),
];

// The single-identity toolbar at both widths: the A/B proof that nothing new
// appears with one identity.
const WIDTH_VARIANTS = [
  variant("purr-light", "light"),
  variant("purr-light", "light", { width: 960 }),
  variant("purr-dark", "dark"),
  variant("purr-dark", "dark", { width: 960 }),
];

// Multi-identity fixtures (`.smoke/run.sh`): the first identity is the active
// one; `signedIn: false` is one gh holds no token for; `tabActing` is the
// identity the restored tab remembers.
const OCTOCAT = { login: "octocat", userId: "U_octocat" };
const HUBOT = { login: "hubot", userId: "U_hubot" };
const MONA = { login: "mona", userId: "U_mona" };
// GitHub's longest possible login: 39 characters.
const LONG = { login: "the-octocat-has-a-remarkably-long-login", userId: "U_long" };
const PR = "octo/smoke#42";
const PR_77 = "octo/smoke#77";
// The chip hint already dismissed: the sheets of the scenarios about the chip
// itself show it without the one-time tip (`tab-identity-hint` shows the tip).
const NO_CHIP_HINT = ["tab-identity"];

// The client sheets of changes from more than one provider: purr light, dark, and colour-blind dark.
const CLIENT_VARIANTS = [
  variant("purr-light", "light"),
  variant("purr-dark", "dark"),
  variant("purr-dark", "dark", { colorVision: "colorblind" }),
];
// The test double's local change (`local` fixture, `.smoke/run.sh`), shown as local/sandbox.
const LOCAL_SANDBOX = {
  name: "sandbox",
  viewer: "octocat",
  display: { owner: "local", repo: "sandbox" },
};
const LOCAL_LOCATOR = "testlocal:local:sandbox#1";

// The demo's scenarios, as a user meets them in the offer's language menu: the languages of
// demo/*/metadata.json, in the order the server offers them (declared order, then directory).
// The scenarios pick a demo by the language the menu says, never by the server's opaque id.
const DEMO_ROOT = new URL("../demo/", import.meta.url);
const DEMO_LANGUAGES = existsSync(DEMO_ROOT)
  ? readdirSync(DEMO_ROOT, { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .map((entry) => new URL(`${entry.name}/metadata.json`, DEMO_ROOT))
      .filter((file) => existsSync(file))
      .map((file) => ({ dir: file.pathname, ...JSON.parse(readFileSync(file, "utf8")) }))
      .toSorted((a, b) => (a.order ?? 0) - (b.order ?? 0) || (a.dir < b.dir ? -1 : 1))
      .map((metadata) => metadata.language)
  : [];
const DEMO_STEP_COUNT = 9;
// Light and dark, at full width and at the workspace's narrowest (960 px, the #root minimum).
const DEMO_VARIANTS = [
  variant("purr-light", "light"),
  variant("purr-dark", "dark"),
  variant("purr-light", "light", { width: 960 }),
  variant("purr-dark", "dark", { width: 960 }),
];
// The sign-in screen has no workspace minimum: light and dark at full width and at 720 px.
const DEMO_SIGNIN_VARIANTS = [
  variant("purr-light", "light"),
  variant("purr-dark", "dark"),
  variant("purr-light", "light", { width: 720 }),
  variant("purr-dark", "dark", { width: 720 }),
];
// The server's JSON at `path`, each read bounded on its own (3 s), so a check's poll never hangs.
const DEMO_JSON = `((path) => fetch(path, { signal: AbortSignal.timeout(3000) }).then((response) => {
  if (!response.ok) throw new Error(path + ": " + response.status);
  return response.json();
}))`;
const DEMO_PR = `new URLSearchParams(location.hash.slice(1)).get("pr")`;
// The change the tab shows, as the server serves it: its session, whose tour carries the targets.
const DEMO_SESSION = `${DEMO_JSON}("/api/pr/" + encodeURIComponent(${DEMO_PR}) + "/session")`;
// What the page shows of the demo, said when a check fails.
const DEMO_STATE = `JSON.stringify({
  badge: document.querySelector("[data-demo-tour] [data-demo-language]")?.textContent?.trim(),
  tour: document.querySelector("[data-demo-checklist-toggle]")?.textContent?.trim(),
  next: document.querySelector("[data-demo-next], [data-demo-done]")?.textContent?.trim(),
  menu: [...document.querySelectorAll('[role="menu"] [data-demo-language]')].map((item) => item.textContent?.trim()),
  hash: decodeURIComponent(location.hash),
  toasts: [...document.querySelectorAll('body > [role="status"], [data-sonner-toast]')].map((t) => t.textContent?.trim()).filter(Boolean),
  fix: sessionStorage.getItem("smoke-fix-function") ?? undefined,
})`;
// A functional check: polls `predicate` (an expression in the page) until it holds, and fails
// with `what` and what the demo shows after `timeoutMs`. (The page's Date is frozen.)
const demoCheck = (what, predicate, timeoutMs = 8000) => [
  "eval",
  `new Promise((resolve, reject) => {
    const started = performance.now();
    const poll = async () => {
      let held = false;
      try { held = Boolean(await (${predicate})); } catch {}
      if (held) return resolve(true);
      if (performance.now() - started > ${timeoutMs}) {
        return reject(new Error(${JSON.stringify(what)} + " — the page shows " + ${DEMO_STATE}));
      }
      setTimeout(poll, 100);
    };
    poll();
  })`,
];
// Brings a checklist control into view, as a user scrolls the checklist to it.
const demoReveal = (selector) => [
  "eval",
  `document.querySelector(${JSON.stringify(selector)}).scrollIntoView({ block: "nearest" })`,
];
// The tour bar's badge names the language, and its count says how many steps the review shows done.
const demoTourShows = (language, done) =>
  demoCheck(
    `the ${language} tour with ${done} of ${DEMO_STEP_COUNT} steps done`,
    `document.querySelector("[data-demo-tour] [data-demo-language]")?.textContent?.trim() === ${JSON.stringify(`${language} demo`)} &&
     document.querySelector("[data-demo-checklist-toggle]")?.textContent?.includes(${JSON.stringify(`${done} / ${DEMO_STEP_COUNT}`)})`,
    20000,
  );
// The tab shows the change the server offers now for `language`'s demo, read from the landing
// data as the offer reads it: a locator is never kept or built here (a reset or new content may
// serve another).
const demoFollowsOffer = (language) =>
  demoCheck(
    `the tab shows the change the server offers for ${language}`,
    `${DEMO_JSON}("/api/launch").then(({ localChanges }) =>
      localChanges.find((offer) => offer.scenario?.language === ${JSON.stringify(language)})?.ref.locator ===
        ${DEMO_PR})`,
  );
// The workspace's narrowest supported width (#root's minimum); the sign-in screen goes narrower.
const WORKSPACE_MIN_WIDTH = 960;
// Every control of `selector` lies inside the viewport, none cut short or overlapping another,
// and the region scrolls nothing sideways: the rendered layout, at whatever width the variant has.
// `{ workspace: true }`: asserted only at a width the workspace supports (it scrolls below).
const demoFits = (selector, { workspace = false } = {}) => [
  "eval",
  `(() => {
    if (${workspace} && innerWidth < ${WORKSPACE_MIN_WIDTH}) return "below the workspace minimum";
    const region = document.querySelector(${JSON.stringify(selector)});
    if (!region) throw new Error("no ${selector.replaceAll('"', "'")}");
    const problems = [];
    const box = region.getBoundingClientRect();
    if (box.left < -0.5 || box.right > innerWidth + 0.5) problems.push("region " + Math.round(box.left) + ".." + Math.round(box.right) + " of " + innerWidth);
    if (region.scrollWidth > region.clientWidth + 1) problems.push("region scrolls sideways " + region.scrollWidth + " > " + region.clientWidth);
    const controls = [...region.querySelectorAll("button, [role=button]")].filter((el) => el.getClientRects().length > 0);
    const rects = controls.map((el) => [el, el.getBoundingClientRect()]);
    for (const [el, r] of rects) {
      const name = el.getAttribute("aria-label") ?? el.textContent?.trim();
      if (r.left < box.left - 0.5 || r.right > box.right + 0.5) problems.push(name + " outside the region");
      if (el.scrollWidth > el.clientWidth + 1) problems.push(name + " cut short");
    }
    for (let i = 0; i < rects.length; i++) {
      for (let j = i + 1; j < rects.length; j++) {
        const [a, ra] = rects[i];
        const [b, rb] = rects[j];
        if (a.contains(b) || b.contains(a)) continue;
        const overlap = Math.min(ra.right, rb.right) - Math.max(ra.left, rb.left) > 0.5 &&
          Math.min(ra.bottom, rb.bottom) - Math.max(ra.top, rb.top) > 0.5;
        if (overlap) problems.push((a.textContent?.trim() || a.getAttribute("aria-label")) + " overlaps " + (b.textContent?.trim() || b.getAttribute("aria-label")));
      }
    }
    if (problems.length > 0) throw new Error(${JSON.stringify(selector)} + ": " + problems.join("; "));
    return true;
  })()`,
];
// The tour's guided actions, step by step: `id` is done once the strip's Next has moved past it.
const demoPast = (id) => `document.querySelector('[data-demo-next-run="${id}"]') === null`;
// Runs `steps` until step `id` is done, at most `rounds` times, saying what the demo shows if not.
const demoUntil = (id, steps, rounds) => ["until", demoPast(id), steps, rounds, DEMO_STATE];
// The strip's Next for step `id`, once the write it starts has settled.
const demoNext = (id) => [["click", `[data-demo-next-run="${id}"]`], ["settle"]];
// Marks the file shown reviewed with its shortcut, and waits for the mark to be acknowledged.
const DEMO_MARK = [["key", "r"], ["settle"]];
// The row of the change's `place` (a target of the session's tour: the server's, never this
// file's), scrolled into view and tagged `data-smoke-target` for the next hover and click.
const demoTagRow = (place) => [
  "eval",
  `(async () => {
    const session = await ${DEMO_SESSION};
    const target = session.provider?.demo?.targets?.${place};
    if (!target) throw new Error("the session names no ${place}");
    const file = new URLSearchParams(location.hash.slice(1)).get("file");
    if (file !== target.path) throw new Error("the tour shows " + file + ", not ${place} " + target.path);
    const selector = 'tr[data-right-key="RIGHT:' + target.line + '"]';
    for (let tries = 0; tries < 50; tries++) {
      const row = document.querySelector(selector);
      if (row) {
        row.scrollIntoView({ block: "center" });
        await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
        for (const old of document.querySelectorAll("[data-smoke-target]")) old.removeAttribute("data-smoke-target");
        document.querySelector(selector).setAttribute("data-smoke-target", "");
        return target.line;
      }
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    throw new Error("no row " + selector + " in " + file);
  })()`,
];
// The recap: every step done, each with the review's own evidence, and no claim of time saved.
const DEMO_RECAP = demoCheck(
  "the recap shows every step done, with evidence, claiming no time saved",
  `document.querySelectorAll('[data-demo-step-done="true"]').length === ${DEMO_STEP_COUNT} &&
   document.querySelectorAll("[data-demo-step-evidence]").length === ${DEMO_STEP_COUNT} &&
   !/\\b(faster|time saved|saved you|minutes)\\b/i.test(document.querySelector("[data-demo-checklist]").textContent)`,
);
// The menu item the keyboard is on: focused and highlighted, and the only one highlighted.
const demoMenuAt = (language) =>
  demoCheck(
    `the keyboard is on ${language}, focused and highlighted alone`,
    `document.activeElement?.matches('[role="menu"] [data-demo-language][data-highlighted]') &&
     document.activeElement.textContent.trim().startsWith(${JSON.stringify(language)}) &&
     document.querySelectorAll('[role="menu"] [data-highlighted]').length === 1`,
  );
// The landing's offer, read through its language menu with the keyboard: ArrowDown on the caret
// opens it on the first language, every offered language listed in order, and the arrows reach
// `language` (at `index` in the offer's order). Enter then opens it.
const demoMenuOpen = (language, index) => [
  ["tabTo", "[data-demo-languages=landing]"],
  ["key", "ArrowDown"],
  ["assertOpen", '[role="menu"]'],
  demoCheck(
    `the language menu lists ${DEMO_LANGUAGES.join(", ")}`,
    `${JSON.stringify(DEMO_LANGUAGES)}.every((language, at) =>
      document.querySelectorAll('[role="menu"] [data-demo-language]')[at]?.textContent?.trim().startsWith(language))`,
  ),
  demoMenuAt(DEMO_LANGUAGES[0]),
  ...Array.from({ length: index }, () => ["key", "ArrowDown"]),
  demoMenuAt(language),
];
// The files reviewed at head, path to blob, kept in the page's session storage as `key`.
const demoRememberReviewed = (key) => [
  "eval",
  `${DEMO_SESSION}.then(({ headFiles }) => {
    const reviewed = Object.fromEntries(headFiles.filter((file) => file.reviewed).map((file) => [file.path, file.blob]));
    if (Object.keys(reviewed).length === 0) throw new Error("no file reviewed to keep");
    sessionStorage.setItem(${JSON.stringify(key)}, JSON.stringify(reviewed));
    return reviewed;
  })`,
];
// Every file remembered as `key` whose bytes the push left alone is still reviewed, and at least
// one such file is: marks stay with the code that was read.
const demoKeptReviewed = (key) =>
  demoCheck(
    "the files the push left alone keep their marks",
    `${DEMO_SESSION}.then(({ headFiles }) => {
      const before = JSON.parse(sessionStorage.getItem(${JSON.stringify(key)}));
      const same = headFiles.filter((file) => before[file.path] !== undefined && before[file.path] === file.blob);
      return same.length > 0 && same.every((file) => file.reviewed);
    })`,
  );
// The open scope is Since my review, showing `place` of the tour when given: the real since range.
const demoInSince = (place) =>
  demoCheck(
    `Since my review is the open scope${place ? `, on the tour's ${place}` : ""}`,
    `${DEMO_SESSION}.then(({ provider }) => {
      const params = new URLSearchParams(location.hash.slice(1));
      if (!params.get("commit")?.startsWith("since:")) return false;
      ${place ? `return params.get("file") === provider.demo.targets.${place}.path;` : "return true;"}
    })`,
  );
// The tour's fix, as the diff shows it now: its row centred, and the first line of the function
// around it, read from the fix hunk's own label (its innermost new-side symbol at or above the
// fix), whose segment is tagged `data-smoke-symbol` for a click. Resolves to
// `{ start, fix, hunkStart, shown, startShown, expanded }` (`shown`: how many of the lines
// start..fix the diff renders), or `{ problem }`; the last reading is kept for a failing check.
const DEMO_FIX_FUNCTION = `(async () => {
  const note = (reading) => (sessionStorage.setItem("smoke-fix-function", JSON.stringify(reading)), reading);
  const { provider } = await ${DEMO_SESSION};
  const fix = provider.demo.targets.fix.line;
  const row = (line) => document.querySelector('tr[data-right-key="RIGHT:' + line + '"]');
  row(fix)?.scrollIntoView({ block: "center" });
  await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
  if (!row(fix)) return note({ problem: "no row for the fix's line " + fix });
  const segment = [...document.querySelectorAll('[data-symbol-clickable="true"][data-symbol-side="RIGHT"]')]
    .filter((seg) => Number(seg.getAttribute("data-symbol-line")) <= fix)
    .toSorted((a, b) => Number(b.getAttribute("data-symbol-line")) - Number(a.getAttribute("data-symbol-line")))[0];
  if (!segment) return note({ problem: "the fix's hunk names no function around line " + fix });
  for (const old of document.querySelectorAll("[data-smoke-symbol]")) old.removeAttribute("data-smoke-symbol");
  segment.setAttribute("data-smoke-symbol", "");
  const start = Number(segment.getAttribute("data-symbol-line"));
  const shown = Array.from({ length: fix - start + 1 }, (_, at) => start + at).filter((line) => row(line));
  // The first line of the unbroken run of lines the diff shows down to the fix: after a leftover
  // full context (an earlier widened jump), it reaches the function's first line or above.
  let hunkStart = fix;
  while (row(hunkStart - 1)) hunkStart -= 1;
  return note({ start, fix, hunkStart, shown: shown.length, startShown: Boolean(row(start)), expanded: segment.getAttribute("data-expanded") === "true" });
})()`;
// The fix's function folded to the diff's default context (its first line hidden) or expanded
// (every line from its first to the fix shown, its label saying so), and the strip's key
// instruction offering the other, whole and inside the viewport, its key shown with its Shift
// (`⇧X` or `Shift+X`; a bare `X` reads as x).
const demoFixFunction = (expanded) =>
  demoCheck(
    expanded
      ? "the fix's whole function shows, from its first line to the fix, and the strip offers ⇧X to fold it"
      : "the fix shows at the default context, its function's first line folded away, and the strip offers ⇧X to expand it",
    `${DEMO_FIX_FUNCTION}.then(({ problem, start, fix, hunkStart, shown, startShown, expanded }) => {
      const key = document.querySelector('[data-demo-tour] [data-demo-key="pr.toggleHunkSymbol"]');
      const box = key?.getBoundingClientRect();
      return problem === undefined &&
        key?.getAttribute("data-demo-key-state") === ${JSON.stringify(expanded ? "collapse" : "expand")} &&
        ["⇧X", "Shift+X"].includes(key.querySelector("kbd")?.innerText.replaceAll(/\\s/g, "")) &&
        key.scrollWidth <= key.clientWidth + 1 &&
        box.left >= 0 && box.right <= innerWidth &&
        (${expanded} ? expanded && shown === fix - start + 1 : !expanded && start < hunkStart && hunkStart <= fix && !startShown);
    })`,
  );
// The fix in Since my review, as the tour lands on it: at the default context, Shift+X shows the
// function around it and folds it again, and so does a click on the function's name in the label.
const DEMO_FIX_CONTEXT = [
  demoFixFunction(false),
  demoFits("[data-demo-tour]"),
  ["park"],
  ["shot", "since-fix"],
  ["key", "Shift+X"],
  demoFixFunction(true),
  demoFits("[data-demo-tour]"),
  ["park"],
  ["shot", "since-fix-function"],
  ["key", "Shift+X"],
  demoFixFunction(false),
  ["click", "[data-smoke-symbol]"],
  demoFixFunction(true),
  ["click", "[data-smoke-symbol]"],
  demoFixFunction(false),
];
// On the moved code's change, as the tour lands there: the cursor on a line of the changed
// behaviour, its comment shortcut, and the comment drafted as the start of a review.
const DEMO_COMMENT_BEHAVIOR = [
  demoTagRow("behaviorChange"),
  // The cursor on that line, then its comment shortcut.
  ["click", "[data-smoke-target] td[data-code-cell]"],
  ["key", "c"],
  demoCheck(
    "the composer opens on a line of the changed behaviour",
    `${DEMO_SESSION}.then(({ provider }) => {
      const { line, endLine } = provider.demo.targets.behaviorChange;
      const at = Number(/New comment on line R(\\d+)/.exec(document.body.textContent)?.[1]);
      return at >= line && at <= endLine && document.activeElement?.tagName === "TEXTAREA";
    })`,
  ),
  ["type", "This now returns a field the old function did not."],
  ["eval", `document.activeElement.scrollIntoView({ block: "center" })`],
  ["click", "button:text(Start a review)"],
  ["settle"],
];
// A host the server answers direct; the scenario routes each of its images (`routes`).
const IMAGES = "https://images.example.test";
// An image that names itself, in its own colours.
const swatch = (fill, ink, label) =>
  `<svg xmlns="http://www.w3.org/2000/svg" width="240" height="64"><rect width="240" height="64" fill="${fill}"/><text x="16" y="40" font-family="DejaVu Sans" font-size="20" fill="${ink}">${label}</text></svg>`;

const COMMENT_ON_LINE_2 = [
  ["hover", '[data-action-host][data-action-line="2"]'],
  ["wait", 150],
  ["click", 'button[aria-label="Comment on this line"]'],
  ["assertOpen", 'textarea[placeholder="Leave a comment…"]'],
  ["type", "Needs more purr"],
  ["key", "Ctrl+Enter"],
];

// PR 4b's routing fixtures (`.smoke/fakeGitHubFetch.ts` `routing`): nobody
// involved, so a tie the write access, reach or the default settles.
const NOBODY = { involved: [] };
// GitHub's longest owner (39) and repository name (100).
const LONG_OWNER = "the-octo-organisation-with-a-long-name1";
const LONG_REPO =
  "a-repository-whose-name-runs-on-and-on-to-reach-the-one-hundred-character-limit-github-allows-xxxxxx";
const LONG_REPO_NAME = `${LONG_OWNER}/${LONG_REPO}`;
// PR 4c's SAML org: a repo under `acme`, whose withheld-org entries name it.
const ACME_REPO = "acme/smoke";
const ACME_PR = `${ACME_REPO}#42`;
const NOTICE = "[data-tab-identity-notice]";
// PR 4c-2a: a refused-again Try again says so in a toast.
const KEYCHAIN_REFUSED_AGAIN_TOAST = `new Promise((resolve, reject) => {
  const started = Date.now();
  const poll = () => {
    const text = document.querySelector('body > [role="status"]')?.textContent ?? "";
    if (text.includes("refused again")) return resolve({ toast: text });
    if (Date.now() - started > 15000) return reject(new Error("no toast: " + text));
    setTimeout(poll, 50);
  };
  poll();
})`;
// ...and once the keychain allows it, the PR loads in place as hubot.
const KEYCHAIN_LOADED_AS_HUBOT = `(() => {
  if (window.__keychainNoReload !== true) throw new Error("the window reloaded");
  const chip = document.querySelector("[data-identity-login]")?.textContent ?? null;
  if (chip !== "hubot") throw new Error("the tab moved off hubot: " + chip);
  if (document.querySelector("[data-open-as-keychain-refused], [data-tab-identity-keychain]"))
    throw new Error("the refusal is still shown");
  return { chip };
})()`;
const QUESTION = '[role="dialog"][aria-modal="true"]';
const remember = (n) =>
  `${QUESTION} [role="group"][aria-label="Remember"] [role="radio"]:nth-of-type(${n})`;
// The notice, then its Always use menu.
const NOTICE_AND_ALWAYS = [
  ["assertOpen", NOTICE],
  ["park"],
  ["shot", "notice"],
  ["click", "[data-identity-always]"],
  ["assertOpen", "[data-identity-always-menu]"],
  ["shot", "always-use-menu"],
  ["key", "Escape"],
  ["assertClosed", "[data-identity-always-menu]"],
];
// The first write's question at each Remember scope. Not settled once open:
// the waiting write keeps the composer busy.
const QUESTION_SCOPES = [
  ...COMMENT_ON_LINE_2,
  ["assertOpen", QUESTION],
  ["park"],
  ["shot", "question-this-tab", { settle: false }],
  ["clickNoSettle", remember(2)],
  ["wait", 300],
  ["shotNoSettle", "question-repo"],
  ["clickNoSettle", remember(3)],
  ["wait", 300],
  ["shotNoSettle", "question-owner"],
  ["key", "Escape"],
  ["assertClosed", QUESTION],
];
// The chip menu with its Forget item.
const CHIP_FORGET = [
  ["assertOpen", "[data-identity-chip]"],
  ["park"],
  ["shot", "chip-closed"],
  ["click", "[data-identity-chip]"],
  ["assertOpen", "[data-identity-forget]"],
  ["shot", "chip-forget"],
];

// --- PR 5b: two identities on the Browse landing -------------------------------------
const TWO_IDENTITIES = {
  identities: [OCTOCAT, HUBOT],
  tabActing: { [PR]: OCTOCAT.userId, [PR_77]: HUBOT.userId },
  restoredTabs: [42, 77],
  dismissedHints: NO_CHIP_HINT,
};
const BROWSE_ROWS = [
  ["click", 'button[aria-label="Browse"]'],
  ["assertOpen", "[data-browse-row]"],
  ["assertOpen", "[data-identity-filter]"],
];
const toggleOf = (userId, status) =>
  `[data-identity-filter] [data-identity-user=${userId}]${status ? `[data-status=${status}]` : ""}`;
// Load @hubot from its attached button; the toggle turns ok once its rows arrive.
const LOAD_HUBOT = [
  ["click", "[data-identity-load=U_hubot]"],
  ["assertOpen", toggleOf("U_hubot", "ok")],
  ["wait", 400],
];
const REFRESH = ["click", 'button[aria-label="Refresh"]'];
// Rows: 101 octocat only, 102 both, 103 hubot only.
const LANDING_PRS = {
  101: { title: "Cache the widget purr" },
  102: { title: "Purr in the background" },
  103: { title: "Teach hubot to purr" },
};
const LANDING_BROWSE = { octocat: [101, 102], hubot: [102, 103] };

function landingIdentityScenarios() {
  const base = { themes: ["github-light", "github-dark"], variants: IDENTITY_VARIANTS };
  return [
    {
      // Rows for octocat only, hubot only and both; the Open sessions band has a tab
      // bound to each; the Identity row narrows the list to hubot and back; the All
      // involvement filter reads one identity (the row is disabled, no As column).
      name: "landing-identities",
      ...base,
      fixture: { ...TWO_IDENTITIES, extraPrs: LANDING_PRS, browse: LANDING_BROWSE },
      steps: [
        ...BROWSE_ROWS,
        ...LOAD_HUBOT,
        ["assertOpen", "[data-identity-tags]"],
        ["park"],
        ["shot", "all"],
        ["hover", toggleOf("U_octocat")],
        ["wait", 450],
        ["shot", "toggle-tip"],
        ["click", toggleOf("U_hubot")],
        ["assertOpen", toggleOf("U_octocat", "unselected")],
        ["park"],
        ["shot", "hubot-only"],
        ["click", "[data-identity-filter] button:text(All identities)"],
        ["assertOpen", toggleOf("U_octocat", "ok")],
        ["click", "button:text(All)"],
        ["wait", 600],
        ["park"],
        ["shot", "ok-all"],
      ],
    },
    {
      // hubot is stored but not live: its toggle is quiet with Load joined to it.
      name: "landing-identity-not-live",
      ...base,
      fixture: { ...TWO_IDENTITIES, extraPrs: LANDING_PRS, browse: LANDING_BROWSE },
      steps: [
        ...BROWSE_ROWS,
        ["park"],
        ["shot", "not-live"],
        ["hover", toggleOf("U_hubot")],
        ["wait", 450],
        ["shot", "not-live-tip"],
      ],
    },
    {
      // The hubot-only filter persisted from an earlier run while hubot is not live: the
      // table area is the prompt, the toggle stays pressed (M8).
      name: "landing-identity-prompt",
      ...base,
      fixture: {
        ...TWO_IDENTITIES,
        browseIdentities: [HUBOT.userId],
        extraPrs: LANDING_PRS,
        browse: LANDING_BROWSE,
      },
      steps: [
        ["click", 'button[aria-label="Browse"]'],
        ["assertOpen", "[data-identity-prompt]"],
        ["park"],
        ["shot", "prompt"],
        ["click", "[data-identity-prompt] button:text(Load)"],
        ["assertOpen", toggleOf("U_hubot", "ok")],
        ["assertOpen", "[data-browse-row]"],
        ["park"],
        ["shot", "after-load"],
      ],
    },
    {
      // hubot's search takes longer than the fan-out grace: octocat's rows show, hubot's
      // toggle says loading, then its rows join without a click.
      name: "landing-identity-loading",
      ...base,
      variants: IDENTITY_STATE_VARIANTS,
      fixture: { ...TWO_IDENTITIES, extraPrs: LANDING_PRS, browse: LANDING_BROWSE },
      steps: [
        ...BROWSE_ROWS,
        ["fakeState", { browseDelayMs: { hubot: 30000 } }],
        ["click", "[data-identity-load=U_hubot]"],
        ["assertOpen", toggleOf("U_hubot", "loading")],
        ["park"],
        ["shotNoSettle", "loading"],
        ["hover", toggleOf("U_hubot")],
        ["wait", 450],
        ["shotNoSettle", "loading-tip"],
        ["wait", 30000],
        ["assertOpen", toggleOf("U_hubot", "ok")],
        ["park"],
        ["shot", "loaded"],
      ],
    },
    {
      // hubot refused after an ok load (purr's own reserve): the list keeps hubot's last
      // good rows and its toggle is marked.
      name: "landing-identity-budget",
      ...base,
      variants: IDENTITY_STATE_VARIANTS,
      fixture: { ...TWO_IDENTITIES, extraPrs: LANDING_PRS, browse: LANDING_BROWSE },
      steps: [
        ...BROWSE_ROWS,
        // GitHub's answer to this Load leaves hubot almost no budget; purr's own reserve then
        // refuses its next search. The list is cached for a minute, so the next search is
        // after that.
        ["fakeState", { browseRefuse: { hubot: "budget" } }],
        ...LOAD_HUBOT,
        ["park"],
        ["shot", "paused"],
        ["wait", 62000],
        REFRESH,
        ["assertOpen", toggleOf("U_hubot", "budget")],
        ["park"],
        ["shot", "budget"],
        ["hover", toggleOf("U_hubot")],
        ["wait", 450],
        ["shot", "budget-tip"],
      ],
    },
    {
      // A 39-character login in the toggle, the As tags and the band.
      name: "landing-identity-long",
      ...base,
      fixture: {
        identities: [OCTOCAT, LONG],
        tabActing: { [PR]: OCTOCAT.userId, [PR_77]: LONG.userId },
        restoredTabs: [42, 77],
        dismissedHints: NO_CHIP_HINT,
        extraPrs: LANDING_PRS,
        browse: { octocat: [101, 102], [LONG.login]: [102, 103] },
      },
      steps: [
        ...BROWSE_ROWS,
        ["click", `[data-identity-load=${LONG.userId}]`],
        ["assertOpen", toggleOf(LONG.userId, "ok")],
        ["wait", 400],
        ["park"],
        ["shot", "long"],
      ],
    },
    {
      // Three stored identities, mona signed in through the app whose keychain refuses:
      // Load fails, the toggle is signed out with Try again joined to it.
      name: "landing-identity-signed-out",
      ...base,
      variants: IDENTITY_STATE_VARIANTS,
      fixture: {
        ...TWO_IDENTITIES,
        appIdentity: MONA,
        keychain: "refuse",
        extraPrs: LANDING_PRS,
        browse: LANDING_BROWSE,
      },
      steps: [
        ...BROWSE_ROWS,
        ["click", `[data-identity-load=${MONA.userId}]`],
        ["assertOpen", toggleOf(MONA.userId, "signed-out")],
        ["wait", 400],
        ["park"],
        ["shot", "try-again"],
      ],
    },
    {
      // Three stored, one with no sign-in at all: Settings is joined to its toggle.
      name: "landing-identity-signed-out-settings",
      ...base,
      variants: IDENTITY_STATE_VARIANTS,
      fixture: {
        ...TWO_IDENTITIES,
        identities: [OCTOCAT, HUBOT, { ...MONA, signedIn: false }],
        extraPrs: LANDING_PRS,
        browse: LANDING_BROWSE,
      },
      steps: [
        ...BROWSE_ROWS,
        // Load finds no sign-in for mona at all.
        ["click", `[data-identity-load=${MONA.userId}]`],
        ["assertOpen", toggleOf(MONA.userId, "signed-out")],
        ["wait", 400],
        ["park"],
        ["shot", "settings"],
      ],
    },
    {
      // The Sessions popover at its narrow width (a window of 1000 px) with a long repository
      // name and a custom tab group: the tabs' identity marks beside the titles.
      name: "sessions-menu-identities",
      themes: ["github-light", "github-dark"],
      variants: [
        variant("purr-light", "light", { width: 1000 }),
        variant("purr-dark", "dark", { width: 1000 }),
        variant("purr-light", "light"),
        variant("purr-dark", "dark", { colorVision: "colorblind", width: 1000 }),
      ],
      fixture: {
        ...TWO_IDENTITIES,
        repoName: LONG_REPO_NAME,
        tabActing: {
          [`${LONG_OWNER}/${LONG_REPO}#42`]: OCTOCAT.userId,
          [`${LONG_OWNER}/${LONG_REPO}#77`]: HUBOT.userId,
        },
        tabGroups: [
          {
            id: "g-review",
            name: "Review batch",
            color: "teal",
            keys: [`${LONG_OWNER}/${LONG_REPO}#42`, `${LONG_OWNER}/${LONG_REPO}#77`],
          },
        ],
      },
      steps: [
        ["key", "t"],
        ["assertOpen", "[data-session-key]"],
        ["park"],
        ["shot", "open"],
        ["hover", "[data-session-key]"],
        ["wait", 450],
        ["shot", "row-tip"],
      ],
    },
  ];
}

// --- PR 5b browser proofs: what the fake GitHub's request log (`requests.log`) shows ---
// Four PRs, newest first by `updatedAt`: 103, 102, 104, 101. octocat's list holds 102 and 104;
// hubot's holds all four; the fake serves two rows a page. On the first page 103 is hubot's
// alone and complete (octocat's list is read past it), 102 is in both, and 104 shows octocat's
// tag only while hubot's list continues past it. 101 exists only on hubot's second page, as a
// one-tag row that octocat's exhausted list cannot contradict: it would carry `via` (and open
// as hubot with no routing read) if Load-more rows were not left to routing.
const PROOF_PRS = {
  101: { title: "Proof one", updatedAt: "2026-09-01T00:00:00Z" },
  102: { title: "Proof two", updatedAt: "2026-09-03T00:00:00Z" },
  103: { title: "Proof three", updatedAt: "2026-09-04T00:00:00Z" },
  104: { title: "Proof four", updatedAt: "2026-09-02T00:00:00Z" },
};
const PROOF_FIXTURE = {
  ...TWO_IDENTITIES,
  extraPrs: PROOF_PRS,
  pullRefs: [101, 102, 103, 104],
  browse: { octocat: [102, 104], hubot: [103, 102, 104, 101] },
  browsePageSize: 2,
  // Only hubot is a requested reviewer, so involvement picks hubot where it decides.
  routing: { involved: ["hubot"] },
};
const ROUTING = { prefix: "routing:", unordered: true };
const openRow = (title) => ["click", `[data-browse-row] *:text(${title})`];
const BACK_TO_BROWSE = [
  ["click", 'button[aria-label="Browse"]'],
  ["assertOpen", "[data-browse-row]"],
];
const chipIs = (login) => [
  "eval",
  `(() => {
    const chip = document.querySelector("[data-identity-login]")?.textContent ?? null;
    if (chip !== ${JSON.stringify(login)}) throw new Error("the tab opened as " + chip);
    return chip;
  })()`,
];
// Routing reads the PR once, as the first identity it considers (octocat, the default);
// a row that carries its identity opens with no routing read at all.
const assertRouted = (number, reads) => [
  "assertLog",
  "requests.log",
  reads ? [`routing:octocat:${number}`] : [],
  ROUTING,
];

function identityProofScenarios() {
  return [
    {
      name: "identity-proof-routing",
      themes: ["github-light"],
      fixture: PROOF_FIXTURE,
      steps: [
        ...BROWSE_ROWS,
        ...LOAD_HUBOT,
        ["assertOpen", toggleOf("U_octocat", "ok")],
        // A complete one-tag row (103, hubot's) opens as hubot with no routing read and no notice.
        ["resetLog", "requests.log"],
        openRow("Proof three"),
        ["assertOpen", "[data-identity-chip]"],
        chipIs("hubot"),
        ["wait", 800],
        ["assertClosed", NOTICE],
        assertRouted(103, false),
        ...BACK_TO_BROWSE,
        // A complete two-tag row (102) is routed by involvement: one routing read.
        ["resetLog", "requests.log"],
        openRow("Proof two"),
        ["assertOpen", "[data-identity-chip]"],
        ["wait", 800],
        chipIs("hubot"),
        assertRouted(102, true),
        ...BACK_TO_BROWSE,
        // An incomplete one-tag row (104: octocat's tag, hubot's list goes deeper) is routed
        // by involvement too.
        ["resetLog", "requests.log"],
        openRow("Proof four"),
        ["assertOpen", "[data-identity-chip]"],
        ["wait", 800],
        chipIs("hubot"),
        assertRouted(104, true),
        ...BACK_TO_BROWSE,
        // A row that arrives only on a Load more page (101, hubot's second page) is routed by involvement.
        ["click", "button:text(load more)"],
        ["assertOpen", "[data-browse-row] *:text(Proof one)"],
        ["resetLog", "requests.log"],
        openRow("Proof one"),
        ["assertOpen", "[data-identity-chip]"],
        ["wait", 800],
        chipIs("hubot"),
        assertRouted(101, true),
      ],
    },
    {
      // hubot is refused (purr's reserve) after an ok load: octocat's list refreshes, hubot
      // is not asked, and its last good rows stay.
      name: "identity-proof-refused",
      themes: ["github-light"],
      fixture: PROOF_FIXTURE,
      steps: [
        ...BROWSE_ROWS,
        ["fakeState", { browseRefuse: { hubot: "budget" } }],
        ...LOAD_HUBOT,
        ["assertOpen", "[data-browse-row] *:text(Proof three)"],
        ["wait", 62000],
        ["resetLog", "requests.log"],
        REFRESH,
        ["assertOpen", toggleOf("U_hubot", "budget")],
        ["wait", 500],
        ["assertLog", "requests.log", ["search:octocat"]],
        ["assertOpen", "[data-browse-row] *:text(Proof three)"],
        ["assertOpen", "[data-browse-row] *:text(Proof two)"],
      ],
    },
    {
      // hubot is a stored identity signed in through the app, not live: Load reads its
      // credential once, the rows appear with no reload, and the next search after the
      // hubot-only filter is one search, as hubot.
      name: "identity-proof-load",
      themes: ["github-light"],
      fixture: {
        ...PROOF_FIXTURE,
        identities: [OCTOCAT],
        appIdentity: HUBOT,
        tabActing: { [PR]: OCTOCAT.userId },
        restoredTabs: [42],
      },
      steps: [
        ...BROWSE_ROWS,
        ["eval", "window.__noReload = true"],
        ["assertLog", "keychain-reads.log", []],
        ["click", "[data-identity-load=U_hubot]"],
        ["assertOpen", toggleOf("U_hubot", "ok")],
        ["assertOpen", "[data-browse-row] *:text(Proof three)"],
        [
          "eval",
          `(() => {
            if (window.__noReload !== true) throw new Error("the window reloaded");
            return true;
          })()`,
        ],
        ["assertLog", "keychain-reads.log", [`github.com:${HUBOT.userId}`]],
        // The hubot-only filter: octocat is not asked at all. The list is cached for a minute,
        // so the next search (the automatic refresh, or Refresh) comes after that: exactly one
        // search in the window, as hubot.
        ["click", toggleOf("U_hubot")],
        ["assertOpen", toggleOf("U_octocat", "unselected")],
        ["wait", 1500],
        ["resetLog", "requests.log"],
        ["wait", 65000],
        REFRESH,
        ["wait", 1500],
        ["assertLog", "requests.log", ["search:hubot"]],
      ],
    },
  ];
}

export const scenarios = [
  {
    name: "help",
    themes: ["github-light", "github-dark"],
    fixture: {},
    steps: [
      ["shot", "closed"],
      ["key", "?"],
      ["assertOpen", '[role="dialog"][aria-label="Help"]'],
      ["shot", "open"],
      ["tabTo", 'button[aria-label="Close help"]'],
      ["shot", "close-focus-ring"],
      ["key", "Escape"],
      ["assertClosed", '[role="dialog"][aria-label="Help"]'],
      ["shot", "after-escape"],
    ],
  },
  {
    name: "pr-details-nesting",
    themes: ["github-light", "github-dark"],
    fixture: {
      assignees: [{ login: "mona" }],
      reviewRequests: [{ login: "hubot" }],
    },
    steps: [
      ["click", 'button[aria-label="PR details"]'],
      ["assertOpen", '[role="dialog"][aria-label="PR details"]'],
      ["shot", "details-open"],
      ["click", '[aria-haspopup="dialog"][title="Reviewers"]'],
      ["assertOpen", '[role="dialog"][aria-label="Reviewers"]'],
      ["shot", "reviewers-open"],
      ["click", 'input[placeholder="Add reviewer…"]'],
      ["assertOpen", '[role="listbox"]'],
      ["shot", "picker-open"],
      ["type", "h"],
      ["hover", '[role="option"]'],
      ["shot", "option-hover"],
      ["key", "Escape"],
      ["assertClosed", '[role="listbox"]'],
      ["shot", "after-picker-escape"],
      ["key", "Escape"],
      ["assertClosed", '[role="dialog"][aria-label="Reviewers"]'],
      ["shot", "after-reviewers-escape"],
      ["key", "Escape"],
      ["assertClosed", '[role="dialog"][aria-label="PR details"]'],
      ["shot", "after-details-escape"],
    ],
  },
  {
    name: "sessions-menu",
    themes: ["github-light", "github-dark"],
    fixture: {},
    steps: [
      ["key", "t"],
      ["assertOpen", "[data-session-key]"],
      ["shot", "open"],
      ["hover", "[data-session-key]"],
      ["wait", 450],
      ["shot", "row-tooltip"],
      ["hover", 'button[aria-label^="Close "]'],
      ["wait", 100],
      ["shot", "close-button"],
      ["key", "Escape"],
      ["shot", "tooltip-closed"],
      ["key", "Escape"],
      ["assertClosed", "[data-session-key]"],
      ["shot", "closed"],
    ],
  },
  // One identity on the Browse landing (PR 5): the Open sessions band and the browse
  // table carry nothing for a second identity, with Waiting on you off and on. The A/B
  // proof against the base that lists and court add no pixel with one identity.
  {
    name: "landing-single",
    themes: ["github-light", "github-dark"],
    variants: WIDTH_VARIANTS,
    fixture: {
      extraPrs: {
        101: { title: "Cache the widget purr" },
        102: { title: "Purr in the background" },
      },
    },
    steps: [
      ["click", 'button[aria-label="Browse"]'],
      ["assertOpen", "[data-browse-row]"],
      ["assertOpen", "[data-session-list]"],
      ["park"],
      ["shot", "browse"],
      ["click", "button:text(Waiting on you)"],
      ["wait", 300],
      ["park"],
      ["shot", "waiting-on-you"],
      ["click", "button:text(Waiting on you)"],
      ["wait", 300],
      ["park"],
      ["shot", "waiting-off"],
    ],
  },
  // Two identities on the Browse landing (PR 5b). The fake answers each login's `@me`
  // searches from the fixture's `browse`; hubot is a stored identity that is not live
  // until Load reads its saved sign-in (as a tab bound to it would).
  ...landingIdentityScenarios(),
  ...identityProofScenarios(),
  {
    name: "hovercard-plus-tooltip",
    themes: ["github-light", "github-dark"],
    fixture: {},
    steps: [
      ["hover", '[data-hover-user="octocat"]'],
      ["wait", 350],
      ["shot", "hovercard-open"],
      ["key", "Escape"],
      ["shot", "after-escape"],
    ],
  },
  {
    name: "scope-menu",
    themes: ["github-light", "github-dark"],
    fixture: {},
    steps: [
      ["key", "Ctrl+K"],
      ["click", 'button[aria-label*="Change scope"]'],
      ["assertOpen", '[role="list"][aria-label="Choose a scope"]'],
      ["shot", "open"],
      ["key", "Escape"],
      ["assertClosed", '[role="list"][aria-label="Choose a scope"]'],
      ["shot", "menu-closed"],
      ["key", "Escape"],
    ],
  },
  {
    name: "settings",
    themes: ["github-light", "github-dark"],
    fixture: {},
    steps: [
      ["key", "Ctrl+,"],
      ["assertOpen", '[role="dialog"][aria-label="Settings"]'],
      ["shot", "open"],
      [
        "eval",
        `[...document.querySelectorAll('[role="dialog"] button')].find((b) => b.innerText.trim() === "7 days")?.scrollIntoView({ block: "center" })`,
      ],
      ["shot", "storage-segmented-controls"],
      ["key", "Escape"],
      ["assertClosed", '[role="dialog"][aria-label="Settings"]'],
      ["shot", "closed"],
    ],
  },
  {
    name: "search",
    themes: ["github-light", "github-dark"],
    fixture: {},
    steps: [
      ["key", "s"],
      ["assertOpen", '[role="dialog"][aria-label="Search"]'],
      ["shot", "open"],
      ["hover", 'button[aria-label="Search syntax help"]'],
      ["wait", 450],
      ["shot", "help-tooltip"],
      ["key", "Escape"],
      ["shot", "tooltip-closed"],
      ["key", "Escape"],
      ["assertClosed", '[role="dialog"][aria-label="Search"]'],
      ["shot", "closed"],
    ],
  },
  {
    name: "review-bar",
    themes: ["github-light", "github-dark", "ink", "latte"],
    fixture: {
      submitReviewDelayMs: 3000,
      pendingReview: {
        id: "PRR_pending",
        body: "Please calibrate the purr volume before approval.",
      },
      reviewThreads: [
        {
          id: "RT_pending_1",
          isResolved: false,
          isOutdated: false,
          path: "widget.txt",
          line: 2,
          originalLine: 2,
          diffSide: "RIGHT",
          viewerCanResolve: true,
          viewerCanUnresolve: false,
          comments: {
            nodes: [
              {
                id: "PRRC_pending_1",
                databaseId: 101,
                body: "Make sure the purr frequency is calibrated.",
                createdAt: "2026-09-01T12:00:00Z",
                url: "https://github.com/octo/smoke/pull/42#discussion_r101",
                state: "PENDING",
                viewerCanUpdate: true,
                viewerCanDelete: true,
                author: { login: "octocat", __typename: "User", url: "https://github.com/octocat" },
                originalCommit: { oid: "HEAD" },
                commit: { oid: "HEAD" },
                diffHunk: "@@ -1,2 +1,3 @@\n the widget sits\n+the widget purrs",
                reactionGroups: [],
              },
            ],
            pageInfo: {},
          },
        },
      ],
    },
    steps: [
      ["key", "Ctrl+Enter"],
      ["assertOpen", '[role="dialog"][aria-label="Review"]'],
      ["shot", "open-with-submit-row"],
      ["click", '[role="dialog"][aria-label="Review"] li button:last-of-type'],
      ["shot", "pending-delete-armed"],
      ["click", '[role="dialog"][aria-label="Review"] li button:first-of-type'],
      ["click", '[role="dialog"][aria-label="Review"] li button:first-of-type'],
      ["shot", "pending-editor-and-submit-row"],
      [
        "clickNoSettle",
        '[role="dialog"][aria-label="Review"] > div:last-of-type button:first-of-type',
      ],
      ["wait", 80],
      ["shotNoSettle", "approve-busy"],
      ["wait", 3200],
      ["key", "Escape"],
    ],
  },
  {
    name: "diff-thread",
    themes: ["github-light", "github-dark", "ink", "latte"],
    fixture: {
      reviewThreads: [
        {
          id: "RT_diff_1",
          isResolved: false,
          isOutdated: false,
          path: "widget.txt",
          subjectType: "LINE",
          line: 2,
          originalLine: 2,
          diffSide: "RIGHT",
          viewerCanResolve: true,
          viewerCanUnresolve: false,
          comments: {
            nodes: [
              {
                id: "PRRC_pub_1",
                databaseId: 201,
                body: "Is the purr sound smooth enough on all audio devices?",
                createdAt: "2026-09-01T10:00:00Z",
                url: "https://github.com/octo/smoke/pull/42#discussion_r201",
                state: "SUBMITTED",
                viewerCanUpdate: true,
                viewerCanDelete: true,
                author: { login: "octocat", __typename: "User", url: "https://github.com/octocat" },
                originalCommit: { oid: "HEAD" },
                commit: { oid: "HEAD" },
                diffHunk: "@@ -1,2 +1,3 @@\n the widget sits\n+the widget purrs",
                reactionGroups: [],
              },
            ],
            pageInfo: {},
          },
        },
      ],
    },
    steps: [
      ["shot", "thread-actions-and-header-controls"],
      ["click", "[data-thread-id] header button:last-of-type"],
      ["shot", "diff-thread-delete-armed"],
      ["key", "Escape"],
      ["key", "v"],
      ["shot", "split-thread-actions"],
      ["click", "[data-thread-id] header button:last-of-type"],
      ["shot", "split-thread-delete-armed"],
      ["key", "Escape"],
      ["key", "v"],
    ],
  },
  {
    name: "diff-thread-reply",
    themes: ["github-light", "github-dark", "ink", "latte"],
    fixture: {
      reviewThreads: [
        {
          id: "RT_reply_1",
          isResolved: false,
          isOutdated: false,
          path: "widget.txt",
          subjectType: "LINE",
          line: 2,
          originalLine: 2,
          diffSide: "RIGHT",
          viewerCanResolve: true,
          viewerCanUnresolve: false,
          comments: {
            nodes: [
              {
                id: "PRRC_reply_1",
                databaseId: 501,
                body: "Is the purr sound smooth enough on all audio devices?",
                createdAt: "2026-09-01T10:00:00Z",
                url: "https://github.com/octo/smoke/pull/42#discussion_r501",
                state: "SUBMITTED",
                viewerCanUpdate: false,
                viewerCanDelete: false,
                author: {
                  login: "reviewer1",
                  __typename: "User",
                  url: "https://github.com/reviewer1",
                },
                originalCommit: { oid: "HEAD" },
                commit: { oid: "HEAD" },
                diffHunk: "@@ -1,2 +1,3 @@\n the widget sits\n+the widget purrs",
                reactionGroups: [],
              },
              {
                id: "PRRC_reply_2",
                databaseId: 502,
                body: "Tested on three headsets, all smooth.",
                createdAt: "2026-09-01T11:00:00Z",
                url: "https://github.com/octo/smoke/pull/42#discussion_r502",
                state: "SUBMITTED",
                viewerCanUpdate: true,
                viewerCanDelete: true,
                author: { login: "octocat", __typename: "User", url: "https://github.com/octocat" },
                originalCommit: { oid: "HEAD" },
                commit: { oid: "HEAD" },
                diffHunk: "@@ -1,2 +1,3 @@\n the widget sits\n+the widget purrs",
                reactionGroups: [],
              },
            ],
            pageInfo: {},
          },
        },
      ],
    },
    steps: [
      ["shot", "thread-with-reply-action"],
      ["click", "[data-thread-actions] button:first-of-type"],
      ["assertOpen", "[data-reply-box]"],
      ["shot", "reply-composer-open"],
      ["key", "Escape"],
      ["key", "v"],
      ["click", "[data-thread-actions] button:first-of-type"],
      ["assertOpen", "[data-reply-box]"],
      ["shot", "split-reply-composer-open"],
      ["key", "Escape"],
      ["key", "v"],
      ["click", "[data-reply] header button:text(Edit)"],
      ["shot", "edit-in-place"],
      ["key", "Escape"],
      ["hover", '[data-action-host][data-action-line="3"]'],
      ["wait", 150],
      ["click", 'button[aria-label="Comment on this line"]'],
      ["assertOpen", 'textarea[placeholder="Leave a comment…"]'],
      ["shot", "new-comment-composer"],
      ["key", "Escape"],
      ["click", 'button[role="tab"][aria-label^="Review inbox"]'],
      ["click", "[data-inbox-panel] [data-inbox-item-head]"],
      ["click", "[data-inbox-panel] [data-thread-actions] button:first-of-type"],
      ["shot", "inbox-reply-composer"],
    ],
  },
  {
    name: "conversation",
    themes: ["github-light", "github-dark", "ink", "latte"],
    fixture: {
      conversationComments: [
        {
          id: "IC_smoke_1",
          databaseId: 401,
          body: "Testing conversation comment header alignment and actions.",
          createdAt: "2026-09-01T10:00:00Z",
          url: "https://github.com/octo/smoke/pull/42#issuecomment-401",
          viewerCanUpdate: true,
          viewerCanDelete: true,
          author: { login: "octocat", __typename: "User", url: "https://github.com/octocat" },
          reactionGroups: [],
        },
      ],
    },
    steps: [
      ["assertOpen", '[aria-label="Conversation"]'],
      ["shot", "conversation-comment-header"],
      ["click", '[aria-label="Conversation"] header button:last-of-type'],
      ["shot", "conversation-delete-armed"],
    ],
  },
  {
    name: "blame-panel",
    themes: ["github-light", "github-dark", "ink", "latte"],
    fixture: {},
    steps: [
      ["hover", '[data-action-host][data-action-line="2"]'],
      ["click", 'button[aria-label="Blame this line"]'],
      ["assertOpen", '[role="dialog"][aria-label="Blame"]'],
      ["shot", "blame-actions"],
      ["key", "Escape"],
      ["assertClosed", '[role="dialog"][aria-label="Blame"]'],
    ],
  },
  {
    name: "inbox-thread",
    themes: ["github-light", "github-dark", "ink", "latte"],
    fixture: {
      reviewThreads: [
        {
          id: "RT_inbox_1",
          isResolved: false,
          isOutdated: false,
          path: "widget.txt",
          subjectType: "LINE",
          line: 2,
          originalLine: 2,
          diffSide: "RIGHT",
          viewerCanResolve: true,
          viewerCanUnresolve: false,
          comments: {
            nodes: [
              {
                id: "PRRC_inbox_1",
                databaseId: 301,
                body: "Checking the inbox thread detail actions.",
                createdAt: "2026-09-01T10:00:00Z",
                url: "https://github.com/octo/smoke/pull/42#discussion_r301",
                state: "SUBMITTED",
                viewerCanUpdate: true,
                viewerCanDelete: true,
                author: {
                  login: "reviewer1",
                  __typename: "User",
                  url: "https://github.com/reviewer1",
                },
                originalCommit: { oid: "HEAD" },
                commit: { oid: "HEAD" },
                diffHunk: "@@ -1,2 +1,3 @@\n the widget sits\n+the widget purrs",
                reactionGroups: [],
              },
            ],
            pageInfo: {},
          },
        },
      ],
    },
    steps: [
      ["click", 'button[role="tab"][aria-label^="Review inbox"]'],
      ["assertOpen", "[data-inbox-panel]"],
      ["shot", "inbox-panel-open"],
      ["click", "[data-inbox-panel] [data-inbox-item-head]"],
      ["shot", "detail-actions"],
      ["click", 'button[role="tab"][aria-label^="Conversation"]'],
    ],
  },
  {
    name: "notes",
    themes: ["github-light", "github-dark", "ink", "latte"],
    fixture: {
      notes: [
        {
          id: "note_smoke_1",
          blobSha: "718c048f95f01ccc6fd9d57e37276f99127fb878",
          line: 2,
          side: "RIGHT",
          name: "TODO",
          note: "Calibrate purr speed",
        },
      ],
    },
    steps: [
      ["click", "td > div > span button"],
      ["shot", "popover-open"],
      ["key", "Escape"],
      ["click", 'button[role="tab"][aria-label^="Notes"]'],
      ["shot", "panel-open"],
    ],
  },
  {
    name: "scope-banner",
    themes: ["github-light", "github-dark", "ink", "latte"],
    fixture: {},
    steps: [
      ["click", "ul li:nth-child(4)"],
      ["shot", "historical-commit-banner"],
    ],
  },
  {
    name: "merge-box",
    themes: ["github-light", "github-dark", "ink", "latte"],
    fixture: {
      autoMergeRequest: { enabledAt: "2026-09-01T12:00:00Z", enabledBy: { login: "octocat" } },
    },
    steps: [
      ["key", "m"],
      ["shot", "split-button-and-secondary-action"],
    ],
  },
  {
    name: "toolbar",
    themes: ["github-light", "github-dark", "ink", "latte"],
    fixture: {},
    steps: [
      ["shot", "default"],
      ["hover", 'button[aria-label="PR details"]'],
      ["wait", 450],
      ["shot", "details-tooltip"],
    ],
  },
  {
    name: "comment-post-failure",
    themes: ["github-light", "github-dark"],
    fixture: {
      failCommentPost: true,
    },
    steps: [
      ["hover", '[data-action-host][data-action-line="2"]'],
      ["wait", 150],
      ["click", 'button[aria-label="Comment on this line"]'],
      ["assertOpen", 'textarea[placeholder="Leave a comment…"]'],
      ["type", "Fix this typo before merge"],
      ["key", "Ctrl+Enter"],
      // With one unconfirmed identity, the first write asks to confirm it
      // (`IdentityConfirmDialog`): Keep lets the post go on.
      ["assertOpen", '[role="dialog"][aria-modal="true"] button:text(Keep)'],
      ["click", '[role="dialog"][aria-modal="true"] button:text(Keep)'],
      // The failure shows in the composer, which keeps the draft; leaving
      // for Browse and returning finds it again.
      ["assertOpen", '[data-comment-card][data-draft="true"] [role="alert"]'],
      ["shot", "failure-in-composer"],
      ["click", 'button[aria-label="Browse"]'],
      ["wait", 300],
      ["assertClosed", 'textarea[placeholder="Leave a comment…"]'],
      ["shot", "moved-away"],
      ["click", "button:text(Return to review)"],
      ["wait", 300],
      ["assertOpen", 'textarea[placeholder="Leave a comment…"]'],
      ["shot", "restored-draft"],
    ],
  },
  {
    name: "comment-post-pending-r",
    themes: ["github-light", "github-dark"],
    fixture: {
      commentPostDelayMs: 3000,
    },
    steps: [
      ["hover", '[data-action-host][data-action-line="2"]'],
      ["wait", 150],
      ["click", 'button[aria-label="Comment on this line"]'],
      ["assertOpen", 'textarea[placeholder="Leave a comment…"]'],
      ["type", "Needs more purr"],
      ["key", "Ctrl+Enter"],
      // With one unconfirmed identity, the first write asks to confirm it
      // (`IdentityConfirmDialog`): Keep lets the post go on.
      ["assertOpen", '[role="dialog"][aria-modal="true"] button:text(Keep)'],
      ["click", '[role="dialog"][aria-modal="true"] button:text(Keep)'],
      ["key", "r"],
      ["assertReviewed"],
      ["shot", "pending-reviewed", { inFlight: true }],
      ["wait", 3200],
      ["assertClosed", 'textarea[placeholder="Leave a comment…"]'],
      ["shot", "post-finished"],
    ],
  },
  {
    name: "tab-identity-chip",
    themes: ["github-light", "github-dark"],
    variants: IDENTITY_VARIANTS,
    fixture: {
      identities: [OCTOCAT, HUBOT],
      tabActing: { [PR]: HUBOT.userId },
      dismissedHints: NO_CHIP_HINT,
    },
    steps: [
      ["assertOpen", "[data-identity-chip]"],
      ["park"],
      ["shot", "chip-closed"],
      ["hover", "[data-identity-chip]"],
      ["wait", 450],
      ["shot", "chip-tooltip"],
      ["click", "[data-identity-chip]"],
      ["assertOpen", "[data-identity-menu]"],
      ["shot", "chip-open"],
      ["key", "Escape"],
      ["assertClosed", "[data-identity-menu]"],
      ["key", "Ctrl+K"],
      ["type", ">switch this"],
      ["wait", 200],
      ["shot", "palette-command"],
      ["key", "Enter"],
      ["assertOpen", "[data-identity-menu]"],
      ["shot", "chip-open-from-palette"],
      ["key", "Escape"],
    ],
  },
  {
    name: "tab-identity-busy",
    themes: ["github-light", "github-dark"],
    variants: IDENTITY_STATE_VARIANTS,
    fixture: {
      identities: [OCTOCAT, HUBOT],
      tabActing: { [PR]: HUBOT.userId },
      commentPostDelayMs: 4000,
      dismissedHints: NO_CHIP_HINT,
    },
    steps: [
      ...COMMENT_ON_LINE_2,
      // Not `hover`: it settles, which waits the slow write out. React's
      // onMouseEnter listens for mouseover.
      [
        "eval",
        `document.querySelector("[data-identity-chip]").closest("[data-tooltip-disabled-wrap]")
          .dispatchEvent(new MouseEvent("mouseover", { bubbles: true }))`,
      ],
      ["wait", 450],
      ["shotNoSettle", "chip-disabled"],
      [
        "eval",
        `window.__chipRect = JSON.stringify(document.querySelector("[data-identity-chip]").getBoundingClientRect())`,
      ],
      ["wait", 4000],
      ["park"],
      ["shot", "chip-after-write"],
      // Disabled and enabled, the chip sits on the same pixels.
      [
        "eval",
        `(() => {
          const now = JSON.stringify(document.querySelector("[data-identity-chip]").getBoundingClientRect());
          if (now !== window.__chipRect) throw new Error("chip moved: " + window.__chipRect + " -> " + now);
        })()`,
      ],
    ],
  },
  {
    name: "tab-identity-long-login",
    themes: ["github-light", "github-dark"],
    variants: IDENTITY_VARIANTS,
    fixture: {
      identities: [OCTOCAT, LONG],
      tabActing: { [PR]: LONG.userId },
      dismissedHints: NO_CHIP_HINT,
    },
    steps: [
      ["assertOpen", "[data-identity-chip]"],
      ["park"],
      ["shot", "chip-closed"],
      ["hover", "[data-identity-chip]"],
      ["wait", 450],
      ["shot", "chip-tooltip"],
      ["click", "[data-identity-chip]"],
      ["assertOpen", "[data-identity-menu]"],
      ["shot", "chip-open"],
      ["key", "Escape"],
    ],
  },
  {
    name: "tab-identity-notice",
    themes: ["github-light", "github-dark"],
    variants: IDENTITY_VARIANTS,
    fixture: {
      identities: [OCTOCAT, { ...HUBOT, signedIn: false }, MONA, LONG],
      tabActing: { [PR]: HUBOT.userId },
      dismissedHints: NO_CHIP_HINT,
    },
    steps: [
      ["assertOpen", "[data-tab-identity-notice]"],
      ["park"],
      ["shot", "notice"],
      ["click", "[data-identity-switch]"],
      ["assertOpen", '[role="menu"]'],
      ["shot", "notice-switch-menu"],
      ["key", "Escape"],
    ],
  },
  {
    name: "tab-identity-question",
    themes: ["github-light", "github-dark"],
    variants: IDENTITY_STATE_VARIANTS,
    fixture: {
      identities: [OCTOCAT, { ...HUBOT, signedIn: false }, MONA],
      tabActing: { [PR]: HUBOT.userId },
      dismissedHints: NO_CHIP_HINT,
    },
    steps: [
      ["assertOpen", "[data-tab-identity-notice]"],
      ["park"],
      ["shot", "notice-one-choice"],
      ...COMMENT_ON_LINE_2,
      ["assertOpen", '[role="dialog"][aria-modal="true"]'],
      ["park"],
      ["shot", "question"],
      ["key", "Escape"],
    ],
  },
  {
    name: "tab-identity-question-menu",
    themes: ["github-light", "github-dark"],
    variants: IDENTITY_STATE_VARIANTS,
    fixture: {
      identities: [OCTOCAT, { ...HUBOT, signedIn: false }, MONA, LONG],
      tabActing: { [PR]: HUBOT.userId },
      dismissedHints: NO_CHIP_HINT,
    },
    steps: [
      ["assertOpen", "[data-tab-identity-notice]"],
      ...COMMENT_ON_LINE_2,
      ["assertOpen", '[role="dialog"][aria-modal="true"]'],
      ["park"],
      ["shot", "question-two-choices"],
      ["click", '[role="dialog"][aria-modal="true"] [data-identity-switch]'],
      ["assertOpen", '[role="menu"]'],
      // The menu is portalled out of the modal sheet: focus must reach it.
      [
        "eval",
        `(() => {
          if (!document.activeElement?.closest('[role="menu"]'))
            throw new Error("focus is not in the menu: " + document.activeElement?.outerHTML.slice(0, 120));
        })()`,
      ],
      ["shot", "question-switch-menu"],
      // Escape peels the menu first; the question stays.
      ["key", "Escape"],
      ["assertClosed", '[role="menu"]'],
      ["assertOpen", '[role="dialog"][aria-modal="true"]'],
      ["shot", "question-after-menu-escape"],
      ["key", "Escape"],
      ["assertClosed", '[role="dialog"][aria-modal="true"]'],
    ],
  },
  {
    name: "tab-identity-not-found",
    themes: ["github-light", "github-dark"],
    variants: IDENTITY_STATE_VARIANTS,
    // #77 (a deep link; the server pre-opens #42): octocat cannot see it.
    path: "#pr=octo%2Fsmoke%2F77",
    fixture: {
      identities: [OCTOCAT, HUBOT],
      hiddenFrom: ["octocat"],
      hiddenPr: 77,
      dismissedHints: NO_CHIP_HINT,
    },
    steps: [
      ["assertOpen", "[data-open-as]"],
      ["park"],
      ["shot", "not-found"],
      ["click", "[data-open-as] button:first-of-type"],
      ["wait", 1500],
      ["park"],
      ["shot", "opened-as-hubot"],
    ],
  },
  {
    // 4a's not-found view with the longest login: Open as truncates it.
    name: "tab-identity-not-found-long",
    themes: ["github-light", "github-dark"],
    variants: [variant("purr-light", "light"), variant("purr-light", "light", { width: 960 })],
    path: "#pr=octo%2Fsmoke%2F77",
    fixture: {
      identities: [OCTOCAT, LONG],
      hiddenFrom: ["octocat"],
      hiddenPr: 77,
      dismissedHints: NO_CHIP_HINT,
    },
    steps: [["assertOpen", "[data-open-as]"], ["park"], ["shot", "not-found"]],
  },
  // PR 4c-2a: hubot signed in through purr's app (`appIdentity`), its
  // credential refused by the keychain at launch (`keychain: "refuse"`,
  // `.smoke/run.sh`). A tab that remembers hubot stays on it, open, and offers
  // Try again: in the error view for a PR with nothing cached (#77, its
  // session answers identity-signed-out), in the banner for the restored #42
  // (its session comes from the disk cache). Try again while still refused
  // says so in a toast and moves nothing; once the keychain allows it, Try
  // again loads the PR in place, with no reload.
  {
    name: "tab-identity-keychain",
    themes: ["github-light", "github-dark"],
    variants: IDENTITY_VARIANTS,
    fixture: {
      identities: [OCTOCAT],
      appIdentity: HUBOT,
      keychain: "refuse",
      hiddenPr: 77,
      restoredTabs: [42, 77],
      tabActing: { [PR_77]: HUBOT.userId },
      dismissedHints: NO_CHIP_HINT,
    },
    steps: [
      ["assertOpen", "[data-identity-chip]"],
      ["eval", `location.hash = "#pr=octo%2Fsmoke%2F77"`],
      ["assertOpen", "[data-open-as-keychain-refused]"],
      [
        "record",
        "errorView",
        `(() => {
          const row = document.querySelector("[data-open-as]");
          const actions = [...row.children].map((el) => ({
            label: el.textContent.trim(),
            variant: el.getAttribute("data-variant"),
          }));
          const expected = JSON.stringify([
            { label: "Try again", variant: "primary" },
            { label: "Open as @octocat", variant: "default" },
          ]);
          if (JSON.stringify(actions) !== expected) throw new Error("error view actions: " + JSON.stringify(actions));
          const chip = document.querySelector("[data-identity-login]")?.textContent ?? null;
          if (chip !== "hubot") throw new Error("the tab moved off hubot: " + chip);
          if (document.querySelector("[data-tab-identity-keychain]")) throw new Error("the banner repeats the refusal");
          const message = document.querySelector('main[role="alert"]')?.textContent ?? "";
          if (!message.includes("@hubot is signed out of purr")) throw new Error("message: " + message);
          return {
            actions,
            chip,
            refusal: document.querySelector("[data-open-as-keychain-refused]").textContent,
          };
        })()`,
      ],
      ["park"],
      ["shot", "error-view-refused"],
      [
        "eval",
        `window.__keychainNoReload = true;
        window.__keychainRetry = JSON.stringify(document.querySelector("[data-identity-keychain-retry]").getBoundingClientRect())`,
      ],
      ["clickNoSettle", "[data-identity-keychain-retry]"],
      ["record", "refusedAgain", KEYCHAIN_REFUSED_AGAIN_TOAST],
      [
        "eval",
        `(() => {
          const now = JSON.stringify(document.querySelector("[data-identity-keychain-retry]").getBoundingClientRect());
          if (now !== window.__keychainRetry) throw new Error("Try again moved: " + window.__keychainRetry + " -> " + now);
        })()`,
      ],
      ["shotNoSettle", "refused-again-toast"],
      ["wait", 3000],
      ["fakeState", { keychain: "allow" }],
      ["click", "[data-identity-keychain-retry]"],
      ["assertOpen", "[data-layout]"],
      ["record", "loaded", KEYCHAIN_LOADED_AS_HUBOT],
      ["park"],
      ["shot", "loaded-after-retry"],
    ],
  },
  // PR 4c-2b: hubot signed in through purr's app; #42 (pre-opened) and #77 restored,
  // both remembering hubot; #77 is hidden from octocat (a hubot-only PR) and never
  // opened. The window has a choice (its auth answer lists two identities that can
  // act), so it names both tabs' identities, and the server reads #77 in the
  // background as hubot once hubot is live through #42's binding; the window's tab
  // strip follows. The fake titles each strip entry with the login whose token read
  // it (`identityBatch`).
  // No credential is read but hubot's, once, for #42's binding (`assertLog`).
  {
    name: "presence-restored-identity",
    themes: ["github-light"],
    variants: [variant("github-light", "light")],
    fixture: {
      identities: [OCTOCAT],
      appIdentity: HUBOT,
      identityBatch: true,
      hiddenFrom: ["octocat"],
      hiddenPr: 77,
      restoredTabs: [42, 77],
      tabActing: { [PR]: HUBOT.userId, [PR_77]: HUBOT.userId },
      dismissedHints: NO_CHIP_HINT,
    },
    steps: [
      ["assertOpen", "[data-identity-chip]"],
      // The tab strip's rows (the sessions menu).
      ["key", "t"],
      ["assertOpen", "[data-session-key]"],
      [
        "record",
        "strip",
        `new Promise((resolve, reject) => {
          // The page's clock is frozen: polls are counted (200 × 100 ms).
          let polls = 0;
          const rows = () =>
            [...document.querySelectorAll("[data-session-list-row]")].map((el) => el.getAttribute("aria-label") ?? "");
          const poll = async () => {
            const chip = document.querySelector("[data-identity-login]")?.textContent ?? null;
            if (rows().some((label) => label.includes("PR 77 read as hubot")) && chip === "hubot") {
              const [key42, key77] = ${JSON.stringify([PR, PR_77].map((pr) => `github:github.com:${pr}`))};
              const res = await fetch("/api/lists/identity", {
                method: "POST",
                headers: { "content-type": "application/json" },
                body: JSON.stringify({ prs: [key42, key77], refs: [] }),
              });
              const body = await res.json();
              const titleOf = (key) =>
                body.identities.find(({ locator }) => locator === key)?.identity.title ?? null;
              const [t42, t77] = [titleOf(key42), titleOf(key77)];
              if (t42 !== "PR 42 read as hubot" || t77 !== "PR 77 read as hubot")
                return reject(new Error("strip identities: " + JSON.stringify(body)));
              return resolve({ chip, rows: rows(), t42, t77 });
            }
            if (++polls > 200)
              return reject(new Error("no hubot strip entry for #77: " + JSON.stringify({ chip, rows: rows() })));
            setTimeout(() => poll().catch(reject), 100);
          };
          poll().catch(reject);
        })`,
      ],
      ["assertLog", "keychain-reads.log", [`github.com:${HUBOT.userId}`]],
      ["park"],
      ["shot", "restored-strip"],
    ],
  },
  {
    name: "tab-identity-keychain-banner",
    themes: ["github-light", "github-dark"],
    variants: IDENTITY_VARIANTS,
    fixture: {
      identities: [OCTOCAT],
      appIdentity: HUBOT,
      keychain: "refuse",
      tabActing: { [PR]: HUBOT.userId },
      dismissedHints: NO_CHIP_HINT,
    },
    steps: [
      ["assertOpen", "[data-tab-identity-keychain]"],
      [
        "record",
        "banner",
        `(() => {
          const row = document.querySelector("[data-tab-identity-keychain]");
          const chip = document.querySelector("[data-identity-login]")?.textContent ?? null;
          if (chip !== "hubot") throw new Error("the tab moved off hubot: " + chip);
          if (!document.querySelector("[data-layout]")) throw new Error("the PR is not open");
          window.__keychainBanner = JSON.stringify(row.getBoundingClientRect());
          return { text: row.textContent, chip };
        })()`,
      ],
      ["park"],
      ["shot", "banner-refused"],
      ["eval", `window.__keychainNoReload = true`],
      ["clickNoSettle", "[data-identity-keychain-retry]"],
      ["record", "refusedAgain", KEYCHAIN_REFUSED_AGAIN_TOAST],
      [
        "eval",
        `(() => {
          const now = JSON.stringify(document.querySelector("[data-tab-identity-keychain]").getBoundingClientRect());
          if (now !== window.__keychainBanner) throw new Error("the banner moved: " + window.__keychainBanner + " -> " + now);
        })()`,
      ],
      ["shotNoSettle", "banner-refused-again-toast"],
      ["wait", 3000],
      ["fakeState", { keychain: "allow" }],
      ["click", "[data-identity-keychain-retry]"],
      ["assertClosed", "[data-tab-identity-keychain]"],
      ["assertOpen", "[data-layout]"],
      ["record", "loaded", KEYCHAIN_LOADED_AS_HUBOT],
      ["park"],
      ["shot", "banner-loaded-after-retry"],
    ],
  },
  {
    // The refusal naming the longest login (39 characters): the restored
    // #42's banner, then #77's error view.
    name: "tab-identity-keychain-long",
    themes: ["github-light", "github-dark"],
    variants: [
      variant("purr-light", "light"),
      variant("purr-dark", "dark"),
      variant("purr-light", "light", { width: 960 }),
      variant("purr-dark", "dark", { width: 960 }),
    ],
    fixture: {
      identities: [OCTOCAT],
      appIdentity: LONG,
      keychain: "refuse",
      hiddenPr: 77,
      restoredTabs: [42, 77],
      tabActing: { [PR]: LONG.userId, [PR_77]: LONG.userId },
      dismissedHints: NO_CHIP_HINT,
    },
    steps: [
      ["assertOpen", "[data-tab-identity-keychain]"],
      ["park"],
      ["shot", "banner-refused"],
      ["eval", `location.hash = "#pr=octo%2Fsmoke%2F77"`],
      ["assertOpen", "[data-open-as-keychain-refused]"],
      ["park"],
      ["shot", "error-view-refused"],
    ],
  },
  // PR 4b (spec §8.1, §8.2): a new tab's guess for each reason, a re-routed
  // tab's notice for each reason, remembered choices and their Forget, and
  // the longest login, owner and repo.
  {
    name: "tab-identity-guess",
    themes: ["github-light", "github-dark"],
    variants: IDENTITY_VARIANTS,
    fixture: { identities: [OCTOCAT, HUBOT], routing: NOBODY },
    steps: [...NOTICE_AND_ALWAYS, ...QUESTION_SCOPES],
  },
  {
    name: "tab-identity-guess-tied",
    themes: ["github-light", "github-dark"],
    variants: IDENTITY_STATE_VARIANTS,
    fixture: { identities: [OCTOCAT, HUBOT], routing: { involved: ["octocat", "hubot"] } },
    steps: [["assertOpen", NOTICE], ["park"], ["shot", "notice"]],
  },
  {
    name: "tab-identity-guess-write-access",
    themes: ["github-light", "github-dark"],
    variants: IDENTITY_STATE_VARIANTS,
    fixture: { identities: [OCTOCAT, HUBOT], routing: { ...NOBODY, writers: ["octocat"] } },
    steps: [["assertOpen", NOTICE], ["park"], ["shot", "notice"]],
  },
  {
    name: "tab-identity-guess-unchecked",
    themes: ["github-light", "github-dark"],
    variants: IDENTITY_STATE_VARIANTS,
    fixture: { identities: [OCTOCAT, HUBOT], routing: { failing: ["octocat"] } },
    steps: [["assertOpen", NOTICE], ["park"], ["shot", "notice"]],
  },
  {
    // #42 restored as hubot (a live context), then #77: octocat cannot see the
    // repo, hubot can and nobody is involved; mona was never read.
    name: "tab-identity-guess-reach",
    themes: ["github-light", "github-dark"],
    variants: IDENTITY_STATE_VARIANTS,
    fixture: {
      identities: [OCTOCAT, HUBOT, MONA],
      tabActing: { [PR]: HUBOT.userId },
      dismissedHints: NO_CHIP_HINT,
      routing: { ...NOBODY, hiddenRepoFrom: ["octocat"] },
      hiddenPr: 77,
    },
    steps: [
      ["assertOpen", "[data-identity-chip]"],
      ["eval", `location.hash = "#pr=octo%2Fsmoke%2F77"`],
      ["wait", 1500],
      ["assertOpen", NOTICE],
      ["park"],
      ["shot", "notice"],
    ],
  },
  {
    name: "tab-identity-moved-default",
    themes: ["github-light", "github-dark"],
    variants: IDENTITY_STATE_VARIANTS,
    fixture: {
      identities: [OCTOCAT, { ...HUBOT, signedIn: false }, MONA],
      tabActing: { [PR]: HUBOT.userId },
      dismissedHints: NO_CHIP_HINT,
      routing: NOBODY,
    },
    steps: [...NOTICE_AND_ALWAYS, ...QUESTION_SCOPES],
  },
  {
    name: "tab-identity-moved-write-access",
    themes: ["github-light", "github-dark"],
    variants: IDENTITY_STATE_VARIANTS,
    fixture: {
      identities: [OCTOCAT, { ...HUBOT, signedIn: false }, MONA],
      tabActing: { [PR]: HUBOT.userId },
      dismissedHints: NO_CHIP_HINT,
      routing: { ...NOBODY, writers: ["octocat"] },
    },
    steps: [["assertOpen", NOTICE], ["park"], ["shot", "notice"]],
  },
  {
    name: "tab-identity-moved-unchecked",
    themes: ["github-light", "github-dark"],
    variants: IDENTITY_STATE_VARIANTS,
    fixture: {
      identities: [OCTOCAT, { ...HUBOT, signedIn: false }, MONA],
      tabActing: { [PR]: HUBOT.userId },
      dismissedHints: NO_CHIP_HINT,
      routing: { failing: ["octocat"] },
    },
    steps: [["assertOpen", NOTICE], ["park"], ["shot", "notice"]],
  },
  {
    name: "tab-identity-moved-remembered",
    themes: ["github-light", "github-dark"],
    variants: IDENTITY_STATE_VARIANTS,
    fixture: {
      identities: [OCTOCAT, { ...HUBOT, signedIn: false }, MONA],
      tabActing: { [PR]: HUBOT.userId },
      dismissedHints: NO_CHIP_HINT,
      rememberedChoices: { repos: { "octo/smoke": MONA.userId } },
    },
    steps: [["assertOpen", NOTICE], ["park"], ["shot", "notice"], ...CHIP_FORGET.slice(2)],
  },
  {
    // A remembered choice opens the tab with no notice; the chip offers Forget.
    name: "tab-identity-remembered",
    themes: ["github-light", "github-dark"],
    variants: IDENTITY_STATE_VARIANTS,
    fixture: {
      identities: [OCTOCAT, HUBOT],
      dismissedHints: NO_CHIP_HINT,
      rememberedChoices: { repos: { "octo/smoke": HUBOT.userId } },
    },
    steps: [
      ...CHIP_FORGET,
      ["click", "[data-identity-forget]"],
      ["wait", 800],
      ["click", "[data-identity-chip]"],
      ["assertOpen", "[data-identity-menu]"],
      ["assertClosed", "[data-identity-forget]"],
      ["shot", "chip-after-forget"],
      ["key", "Escape"],
    ],
  },
  {
    name: "tab-identity-remembered-owner",
    themes: ["github-light", "github-dark"],
    variants: IDENTITY_STATE_VARIANTS,
    fixture: {
      identities: [OCTOCAT, HUBOT],
      dismissedHints: NO_CHIP_HINT,
      rememberedChoices: { owners: { octo: HUBOT.userId } },
    },
    steps: [...CHIP_FORGET, ["key", "Escape"]],
  },
  {
    name: "tab-identity-guess-long-login",
    themes: ["github-light", "github-dark"],
    variants: IDENTITY_STATE_VARIANTS,
    fixture: { identities: [LONG, OCTOCAT], routing: NOBODY },
    steps: [...NOTICE_AND_ALWAYS, ...QUESTION_SCOPES],
  },
  {
    name: "tab-identity-long-repo",
    themes: ["github-light", "github-dark"],
    variants: IDENTITY_STATE_VARIANTS,
    fixture: {
      repoName: LONG_REPO_NAME,
      identities: [OCTOCAT, HUBOT],
      routing: { ...NOBODY, writers: ["octocat"] },
    },
    steps: [...NOTICE_AND_ALWAYS, ...QUESTION_SCOPES],
  },
  {
    name: "tab-identity-long-repo-remembered",
    themes: ["github-light", "github-dark"],
    variants: IDENTITY_STATE_VARIANTS,
    fixture: {
      repoName: LONG_REPO_NAME,
      identities: [OCTOCAT, HUBOT],
      dismissedHints: NO_CHIP_HINT,
      rememberedChoices: { repos: { [LONG_REPO_NAME]: HUBOT.userId } },
    },
    steps: [...CHIP_FORGET, ["key", "Escape"]],
  },
  {
    // The one-time chip hint: shown under the toolbar, still there with the
    // chip menu open and after it closes (taking it away would move the diff
    // below it), gone with its own dismiss button.
    name: "tab-identity-hint",
    themes: ["github-light", "github-dark"],
    variants: WIDTH_VARIANTS,
    fixture: { identities: [OCTOCAT, HUBOT], tabActing: { [PR]: HUBOT.userId } },
    steps: [
      ["assertOpen", '[data-discovery-hint="tab-identity"]'],
      ["park"],
      ["shot", "hint"],
      ["click", "[data-identity-chip]"],
      ["assertOpen", "[data-identity-menu]"],
      ["shot", "hint-chip-open"],
      ["key", "Escape"],
      ["assertClosed", "[data-identity-menu]"],
      ["assertOpen", '[data-discovery-hint="tab-identity"]'],
      ["park"],
      ["shot", "hint-after-menu"],
      ["click", 'button[aria-label="Dismiss identity chip tip"]'],
      ["assertClosed", '[data-discovery-hint="tab-identity"]'],
      ["park"],
      ["shot", "hint-dismissed"],
    ],
  },
  {
    // The place proof: switching identity on a non-first file, scrolled
    // mid-file, with the one-time chip hint still showing above the diff,
    // keeps the reader's place to the pixel (scroll, first visible row, its
    // offset in the scroller and on screen), and the diff never empties.
    name: "tab-identity-switch-place",
    themes: ["github-light", "github-dark"],
    variants: [variant("purr-light", "light"), variant("purr-dark", "dark")],
    fixture: {
      identities: [OCTOCAT, HUBOT],
      tabActing: { [PR]: HUBOT.userId },
      tallFileLines: 200,
      files: [
        { path: "widget.txt", additions: 2, deletions: 1 },
        { path: "z-scroll-target", additions: 200, deletions: 200 },
      ],
    },
    steps: [
      ["assertOpen", "[data-identity-chip]"],
      ["assertOpen", '[data-discovery-hint="tab-identity"]'],
      // Open the second file (non-first) and scroll mid-file.
      ["click", "[data-file-name]:text(z-scroll-target)"],
      ["settle"],
      [
        "eval",
        `(() => {
          const scroller = document.querySelector("[data-diff-root]");
          if (!scroller) throw new Error("missing [data-diff-root]");
          if (scroller.scrollHeight <= scroller.clientHeight + 400) {
            throw new Error("diff is not tall enough to scroll: " + scroller.scrollHeight + " vs " + scroller.clientHeight);
          }
          scroller.scrollTop = 1200;
        })()`,
      ],
      ["park"],
      ["shot", "before-switch"],
      // Measured right before the chip is clicked: the reader's place, and a
      // watcher that samples it (and the diff's row count) every frame and
      // mutation until the switch has settled.
      [
        "eval",
        `(() => {
          const ROWS = "tr[data-right-key], tr[data-left-key]";
          const keyOf = (row) => (row.getAttribute("data-left-key") ?? "") + "|" + (row.getAttribute("data-right-key") ?? "");
          const place = () => {
            const scroller = document.querySelector("[data-diff-root]");
            if (!scroller) return null;
            const top = scroller.getBoundingClientRect().top;
            const first = [...scroller.querySelectorAll(ROWS)].find((row) => row.getBoundingClientRect().bottom > top + 0.5);
            if (!first) return null;
            const rowTop = first.getBoundingClientRect().top;
            return {
              scrollTop: scroller.scrollTop,
              firstRowKey: keyOf(first),
              firstRowOffsetPx: rowTop - top,
              firstRowScreenTopPx: rowTop,
              hint: document.querySelector('[data-discovery-hint="tab-identity"]') !== null,
            };
          };
          const before = place();
          if (!before) throw new Error("no visible diff row before the switch");
          if (!before.hint) throw new Error("the chip hint is not showing before the switch");
          const scroller = document.querySelector("[data-diff-root]");
          const rows = scroller.querySelectorAll(ROWS).length;
          const fileBefore = document.querySelector('[data-file-row][data-selected="true"] [data-file-name]')?.textContent?.trim() ?? null;
          const identityBefore = document.querySelector("[data-identity-chip] [data-identity-login]")?.textContent?.trim() ?? null;
          const state = {
            fileBefore,
            identityBefore,
            before,
            minRows: rows,
            emptyObserved: false,
            maxScreenDriftPx: 0,
            hintGoneDuring: false,
            samples: 0,
            active: true,
          };
          const count = () => {
            const root = document.querySelector("[data-diff-root]");
            const n = root ? root.querySelectorAll(ROWS).length : 0;
            state.samples++;
            if (n < state.minRows) state.minRows = n;
            if (!root || n === 0) state.emptyObserved = true;
          };
          // Where the row first visible before the switch sits on screen now.
          const drift = () => {
            const root = document.querySelector("[data-diff-root]");
            const row = root && [...root.querySelectorAll(ROWS)].find((each) => keyOf(each) === before.firstRowKey);
            if (!row) {
              state.maxScreenDriftPx = Infinity;
              return;
            }
            const d = Math.abs(row.getBoundingClientRect().top - before.firstRowScreenTopPx);
            if (d > state.maxScreenDriftPx) state.maxScreenDriftPx = d;
            if (!document.querySelector('[data-discovery-hint="tab-identity"]')) state.hintGoneDuring = true;
          };
          const observer = new MutationObserver(count);
          observer.observe(document.getElementById("root"), { childList: true, subtree: true });
          const tick = () => {
            if (!state.active) return;
            count();
            drift();
            requestAnimationFrame(tick);
          };
          requestAnimationFrame(tick);
          window.__switchPlace = { state, place, stop: () => { state.active = false; observer.disconnect(); } };
        })()`,
      ],
      ["click", "[data-identity-chip]"],
      ["assertOpen", "[data-identity-menu]"],
      ["click", '[role="menuitemradio"]:text(@octocat)'],
      ["assertClosed", "[data-identity-menu]"],
      ["settle"],
      [
        "record",
        "switchPlace",
        `(() => {
          const tracker = window.__switchPlace;
          tracker.stop();
          const before = tracker.state.before;
          const after = tracker.place();
          const fileAfter = document.querySelector('[data-file-row][data-selected="true"] [data-file-name]')?.textContent?.trim() ?? null;
          const identityAfter = document.querySelector("[data-identity-chip] [data-identity-login]")?.textContent?.trim() ?? null;
          const result = {
            identityBefore: tracker.state.identityBefore,
            identityAfter,
            fileBefore: tracker.state.fileBefore,
            fileAfter,
            sameFile: tracker.state.fileBefore === "z-scroll-target" && fileAfter === tracker.state.fileBefore,
            before,
            after,
            scrollDeltaPx: after ? Math.abs(after.scrollTop - before.scrollTop) : null,
            firstRowOffsetDeltaPx: after ? Math.abs(after.firstRowOffsetPx - before.firstRowOffsetPx) : null,
            screenDriftPx: after ? Math.abs(after.firstRowScreenTopPx - before.firstRowScreenTopPx) : null,
            maxScreenDriftDuringSwitchPx: tracker.state.maxScreenDriftPx,
            hintGoneDuringSwitch: tracker.state.hintGoneDuring,
            minDiffRowsDuringSwitch: tracker.state.minRows,
            emptyObservedDuringSwitch: tracker.state.emptyObserved,
            samples: tracker.state.samples,
          };
          const fail = (why) => {
            throw new Error(why + ": " + JSON.stringify(result));
          };
          if (result.identityBefore !== "hubot" || result.identityAfter !== "octocat") fail("identity did not switch");
          if (!result.sameFile) fail("active file changed on switch");
          if (!after) fail("no visible diff row after the switch");
          if (result.scrollDeltaPx !== 0) fail("scroll position drifted on switch");
          if (after.firstRowKey !== before.firstRowKey) fail("first visible row changed on switch");
          if (result.firstRowOffsetDeltaPx !== 0) fail("first visible row moved in the scroller on switch");
          if (result.screenDriftPx !== 0 || result.maxScreenDriftDuringSwitchPx !== 0) fail("content moved on screen across the switch");
          if (!after.hint || result.hintGoneDuringSwitch) fail("the chip hint left (and moved the diff) during the switch");
          if (result.emptyObservedDuringSwitch || result.minDiffRowsDuringSwitch === 0) fail("diff pane rendered empty during switch");
          if (result.samples < 10) fail("place sampler took too few samples");
          return result;
        })()`,
      ],
      ["park"],
      ["shot", "after-switch"],
    ],
  },
  {
    // Two-identity routing & place proof (PR 4b, spec §7, §8.1, §8.2):
    // 1. A routed tab (#42) shows the guess notice.
    // 2. Answering the notice via Always use → for smoke clears the notice while
    //    keeping the reader's first visible row and its offset in the scroller
    //    at 0 px continuously across every frame and mutation.
    // 3. Opening a new tab of the same repo (#77) opens with no notice, under
    //    the remembered repo choice (chip menu offers Forget).
    name: "tab-identity-always-use-place",
    themes: ["github-light", "github-dark"],
    variants: [variant("purr-light", "light"), variant("purr-dark", "dark")],
    fixture: {
      identities: [OCTOCAT, HUBOT],
      dismissedHints: NO_CHIP_HINT,
      routing: NOBODY,
      // Seeds refs/pull/77/head on the origin (run.sh); visible to both without hiddenFrom.
      hiddenPr: 77,
      tallFileLines: 200,
      files: [
        { path: "widget.txt", additions: 2, deletions: 1 },
        { path: "z-scroll-target", additions: 200, deletions: 200 },
      ],
    },
    steps: [
      ["assertOpen", "[data-identity-chip]"],
      ["assertOpen", NOTICE],
      ["click", "[data-file-name]:text(z-scroll-target)"],
      ["settle"],
      [
        "eval",
        `(() => {
          const scroller = document.querySelector("[data-diff-root]");
          if (!scroller) throw new Error("missing [data-diff-root]");
          if (scroller.scrollHeight <= scroller.clientHeight + 400) {
            throw new Error("diff is not tall enough to scroll: " + scroller.scrollHeight + " vs " + scroller.clientHeight);
          }
          scroller.scrollTop = 1200;
        })()`,
      ],
      ["park"],
      ["shot", "before-always-use"],
      [
        "eval",
        `(() => {
          const ROWS = "tr[data-right-key], tr[data-left-key]";
          const keyOf = (row) => (row.getAttribute("data-left-key") ?? "") + "|" + (row.getAttribute("data-right-key") ?? "");
          const place = () => {
            const scroller = document.querySelector("[data-diff-root]");
            if (!scroller) return null;
            const top = scroller.getBoundingClientRect().top;
            const first = [...scroller.querySelectorAll(ROWS)].find((row) => row.getBoundingClientRect().bottom > top + 0.5);
            if (!first) return null;
            const rowTop = first.getBoundingClientRect().top;
            const noticeEl = document.querySelector("[data-tab-identity-notice]");
            return {
              scrollTop: scroller.scrollTop,
              firstRowKey: keyOf(first),
              firstRowOffsetPx: rowTop - top,
              scrollerTopPx: top,
              noticeOpen: noticeEl !== null,
              noticeText: noticeEl?.firstElementChild?.textContent?.trim() ?? null,
            };
          };
          const before = place();
          if (!before) throw new Error("no visible diff row before answering the notice");
          if (!before.noticeOpen) throw new Error("the guess notice is not showing before Always use");
          const expectedNotice = "This tab acts as @octocat. None of your signed-in identities is involved in this PR.";
          if (before.noticeText !== expectedNotice) {
            throw new Error("unexpected guess notice text: " + before.noticeText);
          }
          const scroller = document.querySelector("[data-diff-root]");
          const rows = scroller.querySelectorAll(ROWS).length;
          const fileBefore = document.querySelector('[data-file-row][data-selected="true"] [data-file-name]')?.textContent?.trim() ?? null;
          const identityBefore = document.querySelector("[data-identity-chip] [data-identity-login]")?.textContent?.trim() ?? null;
          const state = {
            fileBefore,
            identityBefore,
            before,
            minRows: rows,
            emptyObserved: false,
            rowKeyChangedDuring: false,
            maxOffsetDriftPx: 0,
            maxScrollDriftPx: 0,
            hintShownDuring: false,
            samples: 0,
            active: true,
          };
          const sample = () => {
            const root = document.querySelector("[data-diff-root]");
            const n = root ? root.querySelectorAll(ROWS).length : 0;
            state.samples++;
            if (n < state.minRows) state.minRows = n;
            if (!root || n === 0) state.emptyObserved = true;
            if (document.querySelector('[data-discovery-hint="tab-identity"]')) state.hintShownDuring = true;
            const cur = place();
            if (!cur) {
              state.rowKeyChangedDuring = true;
              state.maxOffsetDriftPx = Infinity;
              return;
            }
            if (cur.firstRowKey !== before.firstRowKey) state.rowKeyChangedDuring = true;
            const offsetDrift = Math.abs(cur.firstRowOffsetPx - before.firstRowOffsetPx);
            if (offsetDrift > state.maxOffsetDriftPx) state.maxOffsetDriftPx = offsetDrift;
            const scrollDrift = Math.abs(cur.scrollTop - before.scrollTop);
            if (scrollDrift > state.maxScrollDriftPx) state.maxScrollDriftPx = scrollDrift;
          };
          const observer = new MutationObserver(sample);
          observer.observe(document.getElementById("root"), { childList: true, subtree: true });
          const tick = () => {
            if (!state.active) return;
            sample();
            requestAnimationFrame(tick);
          };
          requestAnimationFrame(tick);
          window.__answerNoticePlace = { state, place, stop: () => { state.active = false; observer.disconnect(); } };
        })()`,
      ],
      ["click", "[data-identity-always]"],
      ["assertOpen", "[data-identity-always-menu]"],
      ["click", '[role="menuitem"]:text(for smoke)'],
      ["assertClosed", NOTICE],
      ["settle"],
      [
        "record",
        "answerNoticePlace",
        `(() => {
          const tracker = window.__answerNoticePlace;
          tracker.stop();
          const before = tracker.state.before;
          const after = tracker.place();
          const fileAfter = document.querySelector('[data-file-row][data-selected="true"] [data-file-name]')?.textContent?.trim() ?? null;
          const identityAfter = document.querySelector("[data-identity-chip] [data-identity-login]")?.textContent?.trim() ?? null;
          const result = {
            identityBefore: tracker.state.identityBefore,
            identityAfter,
            fileBefore: tracker.state.fileBefore,
            fileAfter,
            sameFile: tracker.state.fileBefore === "z-scroll-target" && fileAfter === tracker.state.fileBefore,
            before,
            after,
            sameFirstRow: Boolean(after && after.firstRowKey === before.firstRowKey),
            rowKeyChangedDuringAnswer: tracker.state.rowKeyChangedDuring,
            scrollDeltaPx: after ? Math.abs(after.scrollTop - before.scrollTop) : null,
            maxScrollDriftDuringAnswerPx: tracker.state.maxScrollDriftPx,
            firstRowOffsetDeltaPx: after ? Math.abs(after.firstRowOffsetPx - before.firstRowOffsetPx) : null,
            maxOffsetDriftDuringAnswerPx: tracker.state.maxOffsetDriftPx,
            hintShownDuringAnswer: tracker.state.hintShownDuring,
            minDiffRowsDuringAnswer: tracker.state.minRows,
            emptyObservedDuringAnswer: tracker.state.emptyObserved,
            samples: tracker.state.samples,
          };
          const fail = (why) => {
            throw new Error(why + ": " + JSON.stringify(result));
          };
          if (result.identityBefore !== "octocat" || result.identityAfter !== "octocat") fail("acting identity changed unexpectedly");
          if (!result.sameFile) fail("active file changed on answering notice");
          if (!after) fail("no visible diff row after answering notice");
          if (after.noticeOpen) fail("notice remained open after Always use");
          if (!result.sameFirstRow || result.rowKeyChangedDuringAnswer) fail("first visible row changed on answering notice");
          if (result.scrollDeltaPx !== 0 || result.maxScrollDriftDuringAnswerPx !== 0) fail("scroll position drifted on answering notice");
          if (result.firstRowOffsetDeltaPx !== 0 || result.maxOffsetDriftDuringAnswerPx !== 0) fail("first visible row offset moved on answering notice");
          if (result.hintShownDuringAnswer) fail("chip hint swapped in when answering notice");
          if (result.emptyObservedDuringAnswer || result.minDiffRowsDuringAnswer === 0) fail("diff pane rendered empty while answering notice");
          if (result.samples < 10) fail("place sampler took too few samples");
          return result;
        })()`,
      ],
      ["park"],
      ["shot", "after-always-use"],
      [
        "eval",
        `(() => {
          const watch = { noticeEverOpened: false, samples: 0 };
          const hasNotice = (node) =>
            node.nodeType === 1 &&
            (node.matches("[data-tab-identity-notice]") ||
              node.querySelector("[data-tab-identity-notice]") !== null);
          const check = (records) => {
            watch.samples++;
            if (document.querySelector("[data-tab-identity-notice]")) watch.noticeEverOpened = true;
            for (const record of records) {
              for (const node of record.addedNodes) {
                if (hasNotice(node)) watch.noticeEverOpened = true;
              }
            }
          };
          const observer = new MutationObserver(check);
          observer.observe(document.getElementById("root"), { childList: true, subtree: true });
          window.__newTabWatch = { watch, stop: () => observer.disconnect() };
          location.hash = "#pr=octo%2Fsmoke%2F77";
        })()`,
      ],
      ["assertOpen", "[data-pr-number]:text(#77)"],
      ["settle"],
      ["assertOpen", "[data-identity-chip]"],
      ["assertClosed", NOTICE],
      ["click", "[data-identity-chip]"],
      ["assertOpen", "[data-identity-forget]"],
      [
        "record",
        "newTabSameRepo",
        `(() => {
          const tracker = window.__newTabWatch;
          tracker.stop();
          const prNumber = document.querySelector("[data-pr-number]")?.textContent?.trim() ?? null;
          const actingLogin = document.querySelector("[data-identity-chip] [data-identity-login]")?.textContent?.trim() ?? null;
          const noticeOpen = document.querySelector("[data-tab-identity-notice]") !== null;
          const forgetText = document.querySelector("[data-identity-forget]")?.textContent?.trim() ?? null;
          const result = {
            prNumber,
            actingLogin,
            noticeOpen,
            noticeEverOpened: tracker.watch.noticeEverOpened,
            forgetText,
            samples: tracker.watch.samples,
          };
          const fail = (why) => {
            throw new Error(why + ": " + JSON.stringify(result));
          };
          if (prNumber !== "#77") fail("did not open new tab #77");
          if (actingLogin !== "octocat") fail("new tab did not act as remembered identity");
          if (noticeOpen || result.noticeEverOpened) fail("new tab of remembered repo showed a notice");
          if (forgetText !== "Forget @octocat for smoke") fail("new tab chip did not offer Forget for remembered repo");
          return result;
        })()`,
      ],
      ["shot", "new-tab-remembered"],
      ["key", "Escape"],
      ["assertClosed", "[data-identity-menu]"],
    ],
  },
  // PR 4c (spec §7): needs-authorising in Settings, the tab notice and the PR
  // error view (Authorize, Check again), the repo-involvement guess, and the
  // multi-identity GraphQL SAML refusal. `reach` seeds identity-reach.json
  // (`.smoke/run.sh`); the PRs live under the SAML org `acme`.
  {
    // hubot: a named and an unnamed withheld org; the longest login with the
    // longest org. Check again re-reads hubot's reach (the fake withholds
    // nothing now), so its warning clears.
    name: "reach-settings",
    themes: ["github-light", "github-dark"],
    variants: IDENTITY_VARIANTS,
    fixture: {
      identities: [OCTOCAT, HUBOT, LONG],
      dismissedHints: NO_CHIP_HINT,
      reach: {
        [HUBOT.userId]: [
          { id: "1001", login: "acme" },
          { id: "2002", login: null },
        ],
        [LONG.userId]: [{ login: LONG_OWNER }],
      },
      // GitHub still withholds the long org from the long login.
      samlOrgs: { [LONG.login]: [{ id: "3003", login: LONG_OWNER }] },
    },
    steps: [
      ["key", "Ctrl+,"],
      ["assertOpen", '[role="dialog"][aria-label="Settings"]'],
      ["assertOpen", "[data-identity-reach]"],
      [
        "eval",
        `document.querySelector("[data-identity-reach]").scrollIntoView({ block: "center" })`,
      ],
      ["park"],
      ["shot", "needs-authorization"],
      ["click", '[aria-label="Check again for @hubot"]'],
      ["wait", 1500],
      ["park"],
      ["shot", "after-check-again"],
      ["click", `[aria-label="Check again for @${LONG.login}"]`],
      ["wait", 1500],
      ["park"],
      ["shot", "still-needs-authorization"],
      ["key", "Escape"],
    ],
  },
  {
    // acme/smoke#42 restored as hubot, then #77: octocat cannot see the repo,
    // hubot can (a reach guess); mona needs SAML authorization for acme.
    name: "reach-notice",
    themes: ["github-light", "github-dark"],
    variants: IDENTITY_VARIANTS,
    fixture: {
      repoName: ACME_REPO,
      identities: [OCTOCAT, HUBOT, MONA],
      tabActing: { [ACME_PR]: HUBOT.userId },
      dismissedHints: NO_CHIP_HINT,
      routing: { ...NOBODY, hiddenRepoFrom: ["octocat"] },
      hiddenPr: 77,
      reach: { [MONA.userId]: [{ id: "1001", login: "acme" }] },
      // GitHub still withholds acme from mona: Check again keeps the entry.
      samlOrgs: { [MONA.login]: [{ id: "1001", login: "acme" }] },
    },
    steps: [
      ["assertOpen", "[data-identity-chip]"],
      ["eval", `location.hash = "#pr=acme%2Fsmoke%2F77"`],
      ["wait", 1500],
      ["assertOpen", NOTICE],
      ["assertOpen", "[data-identity-authorise]"],
      ["park"],
      ["shot", "notice-needs-authorization"],
      // The result is a toast (the banner keeps its height); shot while it shows.
      ["clickNoSettle", "[data-identity-check-again]"],
      [
        "eval",
        `new Promise((resolve, reject) => {
          const started = Date.now();
          const poll = () => {
            const text = document.querySelector('body > [role="status"]')?.textContent ?? "";
            if (text === "@mona still needs authorization for acme.") return resolve(true);
            if (Date.now() - started > 15000) return reject(new Error("no toast: " + text));
            setTimeout(poll, 50);
          };
          poll();
        })`,
      ],
      ["shotNoSettle", "notice-still-needs-authorization"],
      ["wait", 3000],
      ...COMMENT_ON_LINE_2,
      ["assertOpen", QUESTION],
      ["park"],
      ["shot", "question", { settle: false }],
      ["key", "Escape"],
      ["assertClosed", QUESTION],
    ],
  },
  {
    // Two candidates need authorizing, one with the longest login: Check @x.
    name: "reach-notice-long",
    themes: ["github-light", "github-dark"],
    variants: IDENTITY_STATE_VARIANTS,
    fixture: {
      repoName: ACME_REPO,
      identities: [OCTOCAT, HUBOT, MONA, LONG],
      tabActing: { [ACME_PR]: HUBOT.userId },
      dismissedHints: NO_CHIP_HINT,
      routing: { ...NOBODY, hiddenRepoFrom: ["octocat"] },
      hiddenPr: 77,
      reach: {
        [MONA.userId]: [{ id: "1001", login: "acme" }],
        [LONG.userId]: [{ id: "1001", login: "acme" }],
      },
    },
    steps: [
      ["assertOpen", "[data-identity-chip]"],
      ["eval", `location.hash = "#pr=acme%2Fsmoke%2F77"`],
      ["wait", 1500],
      ["assertOpen", NOTICE],
      ["assertOpen", "[data-identity-authorise]"],
      ["park"],
      ["shot", "notice-two-candidates"],
    ],
  },
  {
    // #42 restored as hubot, then #77: nobody is involved and only hubot has
    // worked in octo/smoke before (past involvement, step 5).
    name: "reach-repo-involvement",
    themes: ["github-light", "github-dark"],
    variants: IDENTITY_STATE_VARIANTS,
    fixture: {
      identities: [OCTOCAT, HUBOT],
      tabActing: { [PR]: HUBOT.userId },
      dismissedHints: NO_CHIP_HINT,
      routing: NOBODY,
      hiddenPr: 77,
      searchIssues: { hubot: { total_count: 3, incomplete_results: false, items: [] } },
    },
    steps: [
      ["assertOpen", "[data-identity-chip]"],
      ["eval", `location.hash = "#pr=octo%2Fsmoke%2F77"`],
      ["wait", 1500],
      ["assertOpen", NOTICE],
      ["park"],
      ["shot", "notice"],
      ...COMMENT_ON_LINE_2,
      ["assertOpen", QUESTION],
      ["park"],
      ["shot", "question", { settle: false }],
      ["key", "Escape"],
      ["assertClosed", QUESTION],
    ],
  },
  {
    // #77 (a deep link): octocat cannot see it; mona needs SAML authorization
    // for acme. Open as @hubot · Authorize @mona · Open as @mona · Try again.
    name: "reach-not-found",
    themes: ["github-light", "github-dark"],
    variants: IDENTITY_VARIANTS,
    path: "#pr=acme%2Fsmoke%2F77",
    fixture: {
      repoName: ACME_REPO,
      identities: [OCTOCAT, HUBOT, MONA],
      hiddenFrom: ["octocat"],
      hiddenPr: 77,
      dismissedHints: NO_CHIP_HINT,
      reach: { [MONA.userId]: [{ id: "1001", login: "acme" }] },
    },
    steps: [
      ["assertOpen", "[data-open-as]"],
      ["assertOpen", "[data-identity-authorise]"],
      ["park"],
      ["shot", "not-found-needs-authorization"],
    ],
  },
  {
    // Two candidates need authorizing, one with the longest login.
    name: "reach-not-found-long",
    themes: ["github-light", "github-dark"],
    variants: IDENTITY_STATE_VARIANTS,
    path: "#pr=acme%2Fsmoke%2F77",
    fixture: {
      repoName: ACME_REPO,
      identities: [OCTOCAT, HUBOT, MONA, LONG],
      hiddenFrom: ["octocat"],
      hiddenPr: 77,
      dismissedHints: NO_CHIP_HINT,
      reach: {
        [MONA.userId]: [{ id: "1001", login: "acme" }],
        [LONG.userId]: [{ id: "1001", login: "acme" }],
      },
    },
    steps: [
      ["assertOpen", "[data-open-as]"],
      ["assertOpen", "[data-identity-authorise]"],
      ["park"],
      ["shot", "not-found-two-candidates"],
    ],
  },
  {
    // #77: acme's SAML enforcement refuses octocat's PR read (GraphQL 200
    // FORBIDDEN). With two identities that is 403 sso-required with the org's
    // link, octocat's reach notes acme, and the view offers Open as @hubot.
    name: "reach-saml-error",
    themes: ["github-light", "github-dark"],
    variants: IDENTITY_STATE_VARIANTS,
    path: "#pr=acme%2Fsmoke%2F77",
    fixture: {
      repoName: ACME_REPO,
      identities: [OCTOCAT, HUBOT],
      hiddenFrom: ["octocat"],
      hiddenPr: 77,
      hiddenSaml: true,
      dismissedHints: NO_CHIP_HINT,
    },
    steps: [["assertOpen", "[data-open-as]"], ["wait", 800], ["park"], ["shot", "sso-required"]],
  },
  {
    // Browser proof (PR 4c Task 10): as reach-notice, but GitHub no longer
    // withholds acme from mona. Check again clears mona's entry: Authorize and
    // Check again go, Always use comes back, and no "still needs" toast shows.
    name: "reach-notice-cleared",
    themes: ["github-light"],
    variants: [variant("purr-light", "light")],
    fixture: {
      repoName: ACME_REPO,
      identities: [OCTOCAT, HUBOT, MONA],
      tabActing: { [ACME_PR]: HUBOT.userId },
      dismissedHints: NO_CHIP_HINT,
      routing: { ...NOBODY, hiddenRepoFrom: ["octocat"] },
      hiddenPr: 77,
      reach: { [MONA.userId]: [{ id: "1001", login: "acme" }] },
    },
    steps: [
      ["assertOpen", "[data-identity-chip]"],
      ["eval", `location.hash = "#pr=acme%2Fsmoke%2F77"`],
      ["wait", 1500],
      ["assertOpen", NOTICE],
      ["assertOpen", "[data-identity-authorise]"],
      [
        "eval",
        `(() => {
          window.__toasts = [];
          const observer = new MutationObserver(() => {
            const text = document.querySelector('body > [role="status"]')?.textContent ?? "";
            if (text !== "" && !window.__toasts.includes(text)) window.__toasts.push(text);
          });
          observer.observe(document.body, { childList: true, subtree: true, characterData: true });
        })()`,
      ],
      ["clickNoSettle", "[data-identity-check-again]"],
      ["assertClosed", "[data-identity-authorise]"],
      ["wait", 1500],
      [
        "record",
        "clearedCheck",
        `(() => {
          const notice = document.querySelector("[data-tab-identity-notice]");
          const result = {
            toasts: window.__toasts,
            alwaysUse: Boolean(notice?.querySelector("[data-identity-always]")),
            checkAgain: Boolean(document.querySelector("[data-identity-check-again]")),
            sentence: notice?.firstElementChild?.textContent?.trim() ?? null,
          };
          if (result.toasts.length > 0) throw new Error("a toast showed: " + JSON.stringify(result));
          if (!result.alwaysUse || result.checkAgain) throw new Error("banner actions: " + JSON.stringify(result));
          if (result.sentence?.includes("needs single sign-on")) throw new Error("sentence: " + result.sentence);
          return result;
        })()`,
      ],
      ["park"],
      ["shot", "notice-cleared"],
    ],
  },
  {
    // Browser proof (PR 4c Task 10): #42 opens on a repo-involvement guess
    // (nobody is involved in the PR; only octocat has worked in octo/smoke
    // before). Scrolled into a tall file, Keep @octocat answers the notice;
    // the first visible diff row and its pixel offset hold at 0 px on every
    // frame, though the banner above the diff goes away.
    name: "reach-repo-involvement-place",
    themes: ["github-light"],
    variants: [variant("purr-light", "light")],
    fixture: {
      identities: [OCTOCAT, HUBOT],
      dismissedHints: NO_CHIP_HINT,
      routing: NOBODY,
      searchIssues: { octocat: { total_count: 3, incomplete_results: false, items: [] } },
      tallFileLines: 200,
      files: [
        { path: "widget.txt", additions: 2, deletions: 1 },
        { path: "z-scroll-target", additions: 200, deletions: 200 },
      ],
    },
    steps: [
      ["assertOpen", NOTICE],
      ["click", "[data-file-name]:text(z-scroll-target)"],
      ["settle"],
      [
        "eval",
        `(() => {
          const scroller = document.querySelector("[data-diff-root]");
          if (scroller.scrollHeight <= scroller.clientHeight + 400) throw new Error("diff is not tall enough to scroll");
          scroller.scrollTop = 1200;
        })()`,
      ],
      ["park"],
      ["shot", "before-keep"],
      [
        "eval",
        `(() => {
          const ROWS = "tr[data-right-key], tr[data-left-key]";
          const keyOf = (row) => (row.getAttribute("data-left-key") ?? "") + "|" + (row.getAttribute("data-right-key") ?? "");
          const place = () => {
            const scroller = document.querySelector("[data-diff-root]");
            if (!scroller) return null;
            const top = scroller.getBoundingClientRect().top;
            const first = [...scroller.querySelectorAll(ROWS)].find((row) => row.getBoundingClientRect().bottom > top + 0.5);
            if (!first) return null;
            return { firstRowKey: keyOf(first), firstRowOffsetPx: first.getBoundingClientRect().top - top, viewportTopPx: first.getBoundingClientRect().top };
          };
          const noticeText = document.querySelector("[data-tab-identity-notice]")?.firstElementChild?.textContent?.trim() ?? null;
          const expected = "This tab acts as @octocat, which has worked in octo/smoke before.";
          if (noticeText !== expected) throw new Error("unexpected notice: " + noticeText);
          const before = place();
          if (!before) throw new Error("no visible diff row before Keep");
          const state = { before, rowKeyChanged: false, maxOffsetDriftPx: 0, maxViewportDriftPx: 0, samples: 0, active: true };
          const sample = () => {
            state.samples++;
            const cur = place();
            if (!cur) { state.rowKeyChanged = true; state.maxOffsetDriftPx = Infinity; return; }
            if (cur.firstRowKey !== before.firstRowKey) state.rowKeyChanged = true;
            state.maxOffsetDriftPx = Math.max(state.maxOffsetDriftPx, Math.abs(cur.firstRowOffsetPx - before.firstRowOffsetPx));
            state.maxViewportDriftPx = Math.max(state.maxViewportDriftPx, Math.abs(cur.viewportTopPx - before.viewportTopPx));
          };
          const observer = new MutationObserver(sample);
          observer.observe(document.getElementById("root"), { childList: true, subtree: true });
          const tick = () => { if (!state.active) return; sample(); requestAnimationFrame(tick); };
          requestAnimationFrame(tick);
          window.__keepPlace = { state, place, stop: () => { state.active = false; observer.disconnect(); } };
        })()`,
      ],
      ["click", '[aria-label="Keep @octocat"]'],
      ["assertClosed", NOTICE],
      ["settle"],
      [
        "record",
        "keepPlace",
        `(() => {
          const tracker = window.__keepPlace;
          tracker.stop();
          const after = tracker.place();
          const result = {
            before: tracker.state.before,
            after,
            rowKeyChanged: tracker.state.rowKeyChanged,
            firstRowOffsetDeltaPx: after ? Math.abs(after.firstRowOffsetPx - tracker.state.before.firstRowOffsetPx) : null,
            maxOffsetDriftPx: tracker.state.maxOffsetDriftPx,
            viewportDeltaPx: after ? Math.abs(after.viewportTopPx - tracker.state.before.viewportTopPx) : null,
            maxViewportDriftPx: tracker.state.maxViewportDriftPx,
            samples: tracker.state.samples,
          };
          if (!after || result.rowKeyChanged || after.firstRowKey !== result.before.firstRowKey) throw new Error("first visible row changed: " + JSON.stringify(result));
          if (result.firstRowOffsetDeltaPx !== 0 || result.maxOffsetDriftPx !== 0) throw new Error("first row offset drifted: " + JSON.stringify(result));
          if (result.samples < 10) throw new Error("too few samples: " + JSON.stringify(result));
          return result;
        })()`,
      ],
      ["park"],
      ["shot", "after-keep"],
    ],
  },
  {
    // Browser proof (PR 4c Task 10): #77 under acme, which octocat cannot see.
    // hubot's reach records acme as needing SAML authorization, and GitHub
    // still withholds it: the error view offers Authorize @hubot (the org's
    // /sso page) before a plain Open as @hubot, and no Check again (Open as is
    // the check). Check again (Settings) keeps the entry while GitHub
    // withholds acme; once the fake grants it, Check again clears hubot's
    // entry in Settings and in the error view, Open as @hubot turns primary,
    // and it opens the PR cleanly. The fake never refuses hubot's PR read on
    // `samlOrgs` (only its reach withholds the org), so that last open does
    // not depend on the grant: the proof is the cleared entry before it.
    name: "reach-saml-proof",
    themes: ["github-light"],
    variants: [variant("purr-light", "light")],
    path: "#pr=acme%2Fsmoke%2F77",
    fixture: {
      repoName: ACME_REPO,
      identities: [OCTOCAT, HUBOT],
      hiddenFrom: ["octocat"],
      hiddenPr: 77,
      dismissedHints: NO_CHIP_HINT,
      reach: { [HUBOT.userId]: [{ id: "1001", login: "acme" }] },
      samlOrgs: { [HUBOT.login]: [{ id: "1001", login: "acme" }] },
    },
    steps: [
      ["assertOpen", "[data-open-as]"],
      ["assertOpen", "[data-identity-authorise]"],
      [
        "record",
        "errorViewBefore",
        `(() => {
          const row = document.querySelector("[data-open-as]");
          const actions = [...row.children].map((el) => ({
            tag: el.tagName.toLowerCase(),
            label: el.textContent.trim(),
            href: el.getAttribute("href"),
            variant: el.getAttribute("data-variant"),
          }));
          const sentence = document.querySelector("[data-open-as-needs-authorising]")?.textContent.trim() ?? null;
          const expected = JSON.stringify([
            { tag: "a", label: "Authorize @hubot", href: "https://github.com/orgs/acme/sso", variant: null },
            { tag: "button", label: "Open as @hubot", href: null, variant: "default" },
            { tag: "button", label: "Try again", href: null, variant: "default" },
          ]);
          if (JSON.stringify(actions) !== expected) throw new Error("error view actions: " + JSON.stringify(actions));
          if (sentence !== "@hubot needs single sign-on authorization for acme.") throw new Error("sentence: " + sentence);
          if (document.querySelector("[data-identity-check-again]")) throw new Error("the error view offers Check again");
          return { actions, sentence };
        })()`,
      ],
      ["park"],
      ["shot", "error-view-needs-authorization"],
      // GitHub still withholds acme: Check again keeps the entry.
      ["key", "Ctrl+,"],
      ["assertOpen", '[role="dialog"][aria-label="Settings"]'],
      ["assertOpen", "[data-identity-reach]"],
      [
        "eval",
        `document.querySelector("[data-identity-reach]").scrollIntoView({ block: "center" })`,
      ],
      ["click", '[aria-label="Check again for @hubot"]'],
      [
        "record",
        "checkWhileWithheld",
        `new Promise((resolve, reject) => {
          const started = Date.now();
          const poll = () => {
            const caption = document.querySelector('[data-identity-reach] [role="status"]')?.textContent ?? "";
            if (caption === "Still needs authorization for acme.") return resolve({ caption });
            if (Date.now() - started > 15000) return reject(new Error("no still-needs caption: " + caption));
            setTimeout(poll, 50);
          };
          poll();
        })`,
      ],
      ["park"],
      ["shot", "settings-still-needs-authorization"],
      // The org authorizes hubot on GitHub; Check again re-reads hubot's reach.
      ["fakeState", { samlOrgs: {} }],
      ["click", '[aria-label="Check again for @hubot"]'],
      ["assertClosed", "[data-identity-reach]"],
      ["park"],
      ["shot", "settings-authorized"],
      ["key", "Escape"],
      ["assertClosed", '[role="dialog"][aria-label="Settings"]'],
      [
        "record",
        "errorViewAfter",
        `new Promise((resolve, reject) => {
          const started = Date.now();
          const poll = () => {
            const row = document.querySelector("[data-open-as]");
            const openAs = row?.querySelector('button[title="Open as @hubot"]');
            const cleared =
              !document.querySelector("[data-identity-authorise]") &&
              !document.querySelector("[data-open-as-needs-authorising]") &&
              openAs?.getAttribute("data-variant") === "primary";
            if (cleared) return resolve({ openAsVariant: "primary", authorize: false });
            if (Date.now() - started > 15000) return reject(new Error("needsAuthorising did not clear: " + (row?.outerHTML ?? "no row")));
            setTimeout(poll, 50);
          };
          poll();
        })`,
      ],
      ["park"],
      ["shot", "error-view-authorized"],
      ["click", 'button[title="Open as @hubot"]'],
      ["assertClosed", "[data-open-as]"],
      ["assertOpen", "[data-diff-root]"],
      [
        "record",
        "openedAsHubot",
        `(() => {
          const login = document.querySelector("[data-identity-chip] [data-identity-login]")?.textContent?.trim() ?? null;
          if (login !== "hubot") throw new Error("the tab acts as " + login);
          const alert = [...document.querySelectorAll('[role="alert"]')].find((el) => el.textContent.trim() !== "");
          if (alert) throw new Error("an error shows: " + alert.textContent);
          if (!document.querySelector("tr[data-right-key], tr[data-left-key]")) throw new Error("no diff rows");
          return { login, diffRows: document.querySelectorAll("tr[data-right-key], tr[data-left-key]").length };
        })()`,
      ],
      ["park"],
      ["shot", "opened-as-hubot"],
    ],
  },
  {
    // One identity, the same SAML refusal: the error view as before (A/B).
    name: "sso-required-single",
    themes: ["github-light", "github-dark"],
    variants: WIDTH_VARIANTS,
    path: "#pr=acme%2Fsmoke%2F77",
    fixture: { repoName: ACME_REPO, hiddenFrom: ["octocat"], hiddenPr: 77, hiddenSaml: true },
    steps: [["wait", 800], ["park"], ["shot", "sso-required"]],
  },
  {
    name: "toolbar-widths",
    themes: ["github-light", "github-dark"],
    variants: WIDTH_VARIANTS,
    fixture: {},
    steps: [["park"], ["shot", "default"]],
  },
  {
    name: "palette-single",
    themes: ["github-light", "github-dark"],
    variants: WIDTH_VARIANTS,
    fixture: {},
    steps: [
      ["key", "Ctrl+K"],
      ["type", ">switch"],
      ["wait", 200],
      // The palette is open, and the switch command is not in it.
      ["assertOpen", '[role="dialog"]'],
      [
        "eval",
        `(() => {
          if (document.body.innerText.includes("Switch this tab's identity"))
            throw new Error("the switch command is listed with one identity");
        })()`,
      ],
      ["shot", "palette-switch"],
      ["key", "Escape"],
    ],
  },
  // Provider-neutral client sheets: one light, one dark and the colour-blind dark.
  {
    name: "outbox-offline",
    themes: ["github-light", "github-dark"],
    variants: CLIENT_VARIANTS,
    fixture: {},
    steps: [
      ["park"],
      // GitHub goes away; the next poll finds it unreachable.
      ["fakeState", { offline: true }],
      ["assertOpen", "[data-offline-chip]", 120000],
      ["hover", '[data-action-host][data-action-line="2"]'],
      ["wait", 150],
      ["click", 'button[aria-label="Comment on this line"]'],
      ["assertOpen", 'textarea[placeholder="Leave a comment…"]'],
      ["type", "Fix this typo before merge"],
      ["key", "Ctrl+Enter"],
      ["assertOpen", '[role="dialog"][aria-modal="true"] button:text(Keep)'],
      ["click", '[role="dialog"][aria-modal="true"] button:text(Keep)'],
      ["assertOpen", "[data-local-chip]"],
      ["park"],
      ["shot", "saved-locally", { inFlight: true }],
      // Back online, the replay's post is lost after it left: it may have been posted.
      ["fakeState", { offline: false, dropMutations: true }],
      ["assertOpen", "[data-local-chip][data-indeterminate]", 120000],
      ["park"],
      ["shot", "may-not-have-been-posted"],
    ],
  },
  {
    name: "local-tab",
    themes: ["github-light", "github-dark"],
    variants: CLIENT_VARIANTS,
    fixture: { local: LOCAL_SANDBOX },
    steps: [
      ["eval", `location.hash = "pr=${encodeURIComponent(LOCAL_LOCATOR)}"`],
      ["wait", 1500],
      ["park"],
      ["shot", "local-tab"],
      ["key", "t"],
      ["assertOpen", "[data-session-key]"],
      ["shot", "tabs-local-and-github"],
      ["key", "Escape"],
    ],
  },
  // The demo the server offers, in TypeScript: one click from the dashboard opens it, its tour and
  // checklist, the author's push and the merge each ticked off by what the review shows, and a
  // reset that starts the same TypeScript change and its tour over. Its change lives in the run's
  // own state directory.
  {
    name: "demo-tour",
    themes: ["github-light", "github-dark"],
    variants: DEMO_VARIANTS,
    fixture: {},
    steps: [
      ["click", 'button[aria-label="Browse"]'],
      ["assertOpen", "[data-demo-offer]", 5000],
      demoFits("[data-demo-offer]"),
      ["park"],
      ["shot", "demo-offer"],
      ["click", "[data-open-demo=landing]"],
      ["assertOpen", "[data-demo-tour]", 20000],
      demoTourShows("TypeScript", 0),
      demoCheck(
        "the tour starts at its first step",
        `document.querySelector("[data-demo-next]")?.getAttribute("data-demo-next") === "generated"`,
      ),
      demoFits("[data-demo-tour]"),
      ["wait", 1500],
      ["park"],
      ["shot", "demo-tour"],
      ["click", "[data-demo-checklist-toggle]"],
      ["assertOpen", "[data-demo-checklist]"],
      demoCheck(
        `the checklist lists ${DEMO_STEP_COUNT} steps, none done`,
        `document.querySelectorAll("[data-demo-step]").length === ${DEMO_STEP_COUNT} &&
         document.querySelectorAll('[data-demo-step-done="true"]').length === 0`,
      ),
      ["park"],
      ["shot", "demo-checklist"],
      demoReveal("[data-demo-step-run=push]"),
      ["click", "[data-demo-step-run=push]"],
      ["assertClosed", "[data-demo-checklist]"],
      demoTourShows("TypeScript", 1),
      demoFollowsOffer("TypeScript"),
      ["park"],
      ["shot", "demo-pushed"],
      ["click", "[data-demo-checklist-toggle]"],
      ["assertOpen", "[data-demo-step-evidence=push]"],
      demoReveal("[data-demo-step-run=merge]"),
      ["click", "[data-demo-step-run=merge]"],
      demoTourShows("TypeScript", 2),
      ["key", "Escape"],
      ["assertClosed", "[data-demo-checklist]"],
      ["park"],
      ["shot", "demo-merged"],
      [
        "eval",
        `[...document.querySelectorAll("[data-timeline-event]")].at(-1)?.scrollIntoView({ block: "center" })`,
      ],
      ["wait", 300],
      ["park"],
      ["shot", "demo-merged-timeline"],
      ["click", "[data-demo-reset]"],
      demoTourShows("TypeScript", 0),
      demoFollowsOffer("TypeScript"),
      demoCheck(
        "the reset tour starts at its first step",
        `document.querySelector("[data-demo-next]")?.getAttribute("data-demo-next") === "generated"`,
      ),
      demoFits("[data-demo-tour]"),
      ["park"],
      ["shot", "demo-reset"],
    ],
  },
  // Each other language, chosen from the dashboard's menu with the keyboard: its tour keeps its own
  // progress (TypeScript's stays untouched, and the menu says which has some), and a reset starts
  // that same language over, not TypeScript.
  ...DEMO_LANGUAGES.slice(1).map((language, at) => ({
    name: `demo-language-${language.toLowerCase().replaceAll(/[^a-z0-9]+/g, "-")}`,
    themes: ["github-light", "github-dark"],
    variants: DEMO_VARIANTS,
    fixture: {},
    steps: [
      ["click", 'button[aria-label="Browse"]'],
      ["assertOpen", "[data-demo-offer]", 5000],
      demoCheck(
        "the offer names every language",
        `${JSON.stringify(DEMO_LANGUAGES)}.every((language) => document.querySelector("[data-demo-offer]").textContent.includes(language))`,
      ),
      ...demoMenuOpen(language, at + 1),
      ["park"],
      ["shot", "language-menu"],
      ["key", "Enter"],
      ["assertOpen", "[data-demo-tour]", 20000],
      demoTourShows(language, 0),
      demoFits("[data-demo-tour]"),
      ["park"],
      ["shot", "tour"],
      ["click", "[data-demo-checklist-toggle]"],
      demoReveal("[data-demo-step-run=push]"),
      ["click", "[data-demo-step-run=push]"],
      ["assertClosed", "[data-demo-checklist]"],
      demoTourShows(language, 1),
      demoFollowsOffer(language),
      // The dashboard says which language has progress; TypeScript's tour is its own.
      ["click", 'button[aria-label="Browse"]'],
      ["assertOpen", "[data-demo-offer]", 5000],
      ...demoMenuOpen(language, at + 1),
      demoCheck(
        `the menu shows ${language}'s progress and no other's`,
        `[...document.querySelectorAll('[role="menu"] [data-demo-language]')].every((item) =>
          item.textContent.trim().startsWith(${JSON.stringify(language)})
            ? item.getAttribute("aria-label") === ${JSON.stringify(`${language}, 1 of ${DEMO_STEP_COUNT} tour steps done`)}
            : !item.hasAttribute("aria-label"))`,
      ),
      ["park"],
      ["shot", "language-menu-progress"],
      ["key", "Escape"],
      ["assertClosed", '[role="menu"]'],
      ["click", "[data-open-demo=landing]"],
      demoTourShows("TypeScript", 0),
      // Back to the chosen language, whose push and progress stayed; its reset keeps the language.
      ["click", 'button[aria-label="Browse"]'],
      ["assertOpen", "[data-demo-offer]", 5000],
      ...demoMenuOpen(language, at + 1),
      ["key", "Enter"],
      demoTourShows(language, 1),
      demoFollowsOffer(language),
      ["click", "[data-demo-reset]"],
      demoTourShows(language, 0),
      demoFollowsOffer(language),
      demoCheck(
        "the reset tour starts at its first step",
        `document.querySelector("[data-demo-next]")?.getAttribute("data-demo-next") === "generated"`,
      ),
      demoFits("[data-demo-tour]"),
      ["park"],
      ["shot", "reset"],
      // TypeScript's own change is still open, as it was.
      ["click", 'button[aria-label="Browse"]'],
      ["assertOpen", "[data-demo-offer]", 5000],
      ["click", "[data-open-demo=landing]"],
      demoTourShows("TypeScript", 0),
      demoFollowsOffer("TypeScript"),
    ],
  })),
  // Each language's whole tour, from a fresh offer to its recap, through the tour's own guided
  // actions and what a reviewer does with them: marks, a comment on the moved code's change, a
  // resolved thread, a submitted review, the author's push, the fix reviewed since, the merge.
  // Then a reset starts the same language over.
  ...DEMO_LANGUAGES.map((language, at) => ({
    name: `demo-walkthrough-${language.toLowerCase().replaceAll(/[^a-z0-9]+/g, "-")}`,
    themes: ["github-light", "github-dark"],
    variants: DEMO_VARIANTS,
    fixture: {},
    steps: [
      ["click", 'button[aria-label="Browse"]'],
      ["assertOpen", "[data-demo-offer]", 5000],
      ...(at === 0
        ? [["click", "[data-open-demo=landing]"]]
        : [...demoMenuOpen(language, at), ["key", "Enter"]]),
      ["assertOpen", "[data-demo-tour]", 20000],
      demoTourShows(language, 0),
      demoFollowsOffer(language),
      demoUntil("generated", [...demoNext("generated"), ...DEMO_MARK], 6),
      demoUntil("commit", [...demoNext("commit"), ...DEMO_MARK], 8),
      ...demoNext("moved"),
      ...DEMO_COMMENT_BEHAVIOR,
      demoCheck("a comment in the changed lines ticks the moved step", demoPast("moved")),
      ["park"],
      ["shot", "moved-commented"],
      ...demoNext("threads"),
      demoUntil("threads", [["key", "n"], ["key", "e"], ["settle"]], 4),
      demoUntil("context", [...demoNext("context"), ...DEMO_MARK], 4),
      ...demoNext("submit"),
      ["assertOpen", '[role="dialog"][aria-label="Review"]'],
      ["park"],
      ["shot", "review-bar"],
      ["click", '[role="dialog"][aria-label="Review"] button:text(Comment)'],
      ["settle"],
      demoCheck("the submitted review ticks the submit step", demoPast("submit")),
      demoRememberReviewed("before-push"),
      ...demoNext("push"),
      demoCheck("the author's push ticks the push step", demoPast("push")),
      demoFollowsOffer(language),
      demoKeptReviewed("before-push"),
      // A wider saved context (x until the diff's context control says 12 in the second
      // language, Full in the fourth) still lands on the fix at 3 lines, where ⇧X has a function.
      ...(at % 2 === 1
        ? [
            [
              "until",
              `document.querySelector('[aria-label="Diff context"] [aria-pressed="true"]')?.textContent.trim() === ${JSON.stringify(at === 1 ? "12" : "Full")}`,
              [["key", "x"]],
              3,
              DEMO_STATE,
            ],
          ]
        : []),
      ...demoNext("since"),
      demoInSince("fix"),
      ...DEMO_FIX_CONTEXT,
      // On the fix, the strip's own button marks it in every other language; `r` in the rest.
      ...(at % 2 === 1
        ? [
            demoCheck(
              "the strip offers Mark file reviewed on the fix",
              `document.querySelector('[data-demo-next-run="since"]')?.textContent.trim() === "Mark file reviewed"`,
            ),
            ...demoNext("since"),
          ]
        : DEMO_MARK),
      demoCheck("the fix reviewed in Since my review ticks the since step", demoPast("since")),
      ...demoNext("merge"),
      demoCheck(
        "the merge ends the tour",
        `document.querySelector("[data-demo-done]") !== null &&
         document.querySelector("[data-demo-checklist-toggle]")?.textContent?.includes("Recap")`,
      ),
      demoFits("[data-demo-tour]"),
      ["park"],
      ["shot", "done"],
      ["click", "[data-demo-checklist-toggle]"],
      ["assertOpen", "[data-demo-checklist]"],
      DEMO_RECAP,
      ["park"],
      ["shot", "recap"],
      // Go deeper replays the fix in Since my review, where ⇧X works as before, even right after
      // a deeper jump that widened the diff to the whole file.
      demoReveal("[data-demo-deeper-run=definition]"),
      ["click", "[data-demo-deeper-run=definition]"],
      ["settle"],
      ["click", "[data-demo-checklist-toggle]"],
      ["assertOpen", "[data-demo-checklist]"],
      demoReveal("[data-demo-deeper-run=fold]"),
      ["click", "[data-demo-deeper-run=fold]"],
      ["settle"],
      demoInSince("fix"),
      demoFixFunction(false),
      ["key", "Shift+X"],
      demoFixFunction(true),
      ["key", "Shift+X"],
      demoFixFunction(false),
      ["click", "[data-demo-reset]"],
      demoTourShows(language, 0),
      demoFollowsOffer(language),
      demoCheck(
        "the reset tour starts at its first step",
        `document.querySelector("[data-demo-next]")?.getAttribute("data-demo-next") === "generated"`,
      ),
    ],
  })),
  // The draft path, in TypeScript: a comment still drafted when the author pushes stays pending,
  // the tour asks for the review first, and then shows the fix.
  {
    name: "demo-draft-push",
    themes: ["github-light", "github-dark"],
    variants: DEMO_VARIANTS,
    fixture: {},
    steps: [
      ["click", 'button[aria-label="Browse"]'],
      ["assertOpen", "[data-demo-offer]", 5000],
      ["click", "[data-open-demo=landing]"],
      ["assertOpen", "[data-demo-tour]", 20000],
      demoTourShows("TypeScript", 0),
      ["click", "[data-demo-checklist-toggle]"],
      demoReveal("[data-demo-step-run=moved]"),
      ["click", "[data-demo-step-run=moved]"],
      ["assertClosed", "[data-demo-checklist]"],
      ["settle"],
      ...DEMO_COMMENT_BEHAVIOR,
      ["click", "[data-demo-checklist-toggle]"],
      demoReveal("[data-demo-step-run=push]"),
      ["click", "[data-demo-step-run=push]"],
      ["assertClosed", "[data-demo-checklist]"],
      demoTourShows("TypeScript", 2),
      ["click", "[data-demo-checklist-toggle]"],
      ["assertOpen", "[data-demo-checklist]"],
      demoCheck(
        "the push is done and the draft still waits to be sent",
        `document.querySelector('[data-demo-step="push"][data-demo-step-done="true"]') !== null &&
         document.querySelector('[data-demo-step="submit"]')?.textContent.includes("1 comment waits as a draft")`,
      ),
      demoReveal("[data-demo-step-run=submit]"),
      ["park"],
      ["shot", "pushed-with-draft"],
      ["click", "[data-demo-step-run=submit]"],
      ["assertOpen", '[role="dialog"][aria-label="Review"]'],
      ["click", '[role="dialog"][aria-label="Review"] button:text(Comment)'],
      ["settle"],
      demoTourShows("TypeScript", 3),
      ["click", "[data-demo-checklist-toggle]"],
      demoReveal("[data-demo-step-run=since]"),
      ["click", "[data-demo-step-run=since]"],
      ["settle"],
      // Sent after the push, the review leaves no range since it: the fix shows at head, its file
      // added whole, with nothing for ⇧X to expand and no replay offered.
      demoCheck(
        "the fix shows at head, with no ⇧X instruction",
        `${DEMO_SESSION}.then(({ provider }) => {
          const params = new URLSearchParams(location.hash.slice(1));
          return params.get("file") === provider.demo.targets.fix.path && !params.has("commit") &&
            document.querySelector('[data-demo-key="pr.toggleHunkSymbol"]') === null;
        })`,
      ),
      demoFits("[data-demo-tour]"),
      ["park"],
      ["shot", "draft-fix-at-head"],
      ["click", "[data-demo-checklist-toggle]"],
      ["assertOpen", "[data-demo-checklist]"],
      demoCheck(
        "Go deeper lists its ways in, with no replay in Since my review",
        `document.querySelector("[data-demo-checklist] [data-demo-deeper]") !== null &&
         document.querySelector("[data-demo-checklist] [data-demo-deeper=fold]") === null`,
      ),
      ["key", "Escape"],
      ["assertClosed", "[data-demo-checklist]"],
      ...DEMO_MARK,
      ["click", "[data-demo-checklist-toggle]"],
      ["assertOpen", "[data-demo-checklist]"],
      demoCheck(
        "the fix reviewed at head ticks the since step",
        `document.querySelector('[data-demo-checklist] [data-demo-step="since"][data-demo-step-done="true"]') !== null`,
      ),
    ],
  },
  // The sign-in screen offers the demo, which needs no account: one click opens TypeScript's.
  {
    name: "demo-signin",
    themes: ["github-light", "github-dark"],
    variants: DEMO_SIGNIN_VARIANTS,
    fixture: { identities: [{ ...OCTOCAT, signedIn: false }] },
    steps: [
      ["assertOpen", "[data-signin-demo]", 8000],
      demoCheck(
        DEMO_LANGUAGES.length > 1
          ? "the footer names every language and offers the menu"
          : "the footer offers the demo",
        DEMO_LANGUAGES.length > 1
          ? `${JSON.stringify(DEMO_LANGUAGES)}.every((language) => document.querySelector("[data-signin-demo]").textContent.includes(language)) &&
             document.querySelector("[data-demo-languages=signin]") !== null`
          : `document.querySelector("[data-open-demo=signin]") !== null`,
      ),
      demoFits("[data-signin-demo]"),
      ["park"],
      ["shot", "signin-offer"],
      ["click", "[data-open-demo=signin]"],
      ["assertOpen", "[data-demo-tour]", 20000],
      demoTourShows("TypeScript", 0),
      demoFits("[data-demo-tour]", { workspace: true }),
      ["park"],
      ["shot", "signin-tour"],
    ],
  },
  {
    name: "sign-in-needs-account",
    themes: ["github-light", "github-dark"],
    variants: CLIENT_VARIANTS,
    fixture: {
      identities: [{ ...OCTOCAT, signedIn: false }, HUBOT],
      tabActing: { [PR]: HUBOT.userId },
      dismissedHints: NO_CHIP_HINT,
      local: LOCAL_SANDBOX,
    },
    steps: [
      ["assertOpen", "[data-default-sign-in]"],
      ["park"],
      ["shot", "github-tab-notice"],
      ["eval", `location.hash = "pr=${encodeURIComponent(LOCAL_LOCATOR)}"`],
      ["wait", 1500],
      ["assertClosed", "[data-default-sign-in]"],
      ["park"],
      ["shot", "local-tab-no-notice"],
    ],
  },
  {
    name: "content-images",
    themes: ["github-light", "github-dark"],
    variants: CLIENT_VARIANTS,
    matchColorScheme: true,
    routes: {
      [`${IMAGES}/slow`]: "hang",
      [`${IMAGES}/missing`]: "fail",
      [`${IMAGES}/light`]: { svg: swatch("#f5f0e6", "#1f2328", "light source") },
      [`${IMAGES}/dark`]: { svg: swatch("#1f2328", "#f5f0e6", "dark source") },
    },
    fixture: {
      reviewThreads: [
        {
          id: "RT_images_1",
          isResolved: false,
          isOutdated: false,
          path: "widget.txt",
          subjectType: "LINE",
          line: 2,
          originalLine: 2,
          diffSide: "RIGHT",
          viewerCanResolve: true,
          viewerCanUnresolve: false,
          comments: {
            nodes: [
              {
                id: "PRRC_images_1",
                databaseId: 501,
                body: [
                  "Still loading:",
                  "",
                  `![loading](${IMAGES}/slow.png)`,
                  "",
                  "Refused:",
                  "",
                  `![missing](${IMAGES}/missing.png)`,
                  "",
                  "Themed:",
                  "",
                  "<picture>",
                  `  <source media="(prefers-color-scheme: dark)" srcset="${IMAGES}/dark.svg">`,
                  `  <img alt="themed" src="${IMAGES}/light.svg">`,
                  "</picture>",
                ].join("\n"),
                createdAt: "2026-09-01T10:00:00Z",
                url: "https://github.com/octo/smoke/pull/42#discussion_r501",
                state: "SUBMITTED",
                viewerCanUpdate: true,
                viewerCanDelete: true,
                author: {
                  login: "reviewer1",
                  __typename: "User",
                  url: "https://github.com/reviewer1",
                },
                originalCommit: { oid: "HEAD" },
                commit: { oid: "HEAD" },
                diffHunk: "@@ -1,2 +1,3 @@\n the widget sits\n+the widget purrs",
                reactionGroups: [],
              },
            ],
            pageInfo: {},
          },
        },
      ],
    },
    steps: [
      ["assertOpen", 'img[alt="themed"]', 10000],
      ["wait", 1500],
      ["park"],
      ["shot", "images", { inFlight: true }],
    ],
  },
  {
    name: "not-found-single",
    themes: ["github-light", "github-dark"],
    variants: WIDTH_VARIANTS,
    path: "#pr=octo%2Fsmoke%2F77",
    fixture: { hiddenFrom: ["octocat"], hiddenPr: 77 },
    steps: [["park"], ["shot", "not-found"]],
  },
  {
    name: "ui-gallery",
    path: "#__ui-gallery",
    themes: ["github-light", "github-dark", "ink", "latte"],
    fixture: {},
    steps: [
      ["assertOpen", "[data-ui-gallery]"],
      ["shot", "default-matrix"],
      ["hover", '[data-gallery-btn="danger-rest"]'],
      ["shot", "danger-hover"],
      ["tabTo", '[data-gallery-btn="primary-rest"]'],
      ["shot", "primary-focus-ring"],
    ],
  },
];

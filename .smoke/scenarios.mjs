// Declarative per-component scenarios for the smoke screenshot/behavior harness.
// Evaluated by .smoke/shots.mjs across core (github-light, github-dark) and full matrices.
//
// SELECTOR RULE: only `role`, `aria-*`, `data-*`, `id`, or tag name.
// Class selectors (.class) are strictly forbidden because CSS Modules rename classes.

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
// The chip hint already dismissed: the sheets of the scenarios about the chip
// itself show it without the one-time tip (`tab-identity-hint` shows the tip).
const NO_CHIP_HINT = ["tab-identity"];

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
const NOTICE = "[data-tab-identity-notice]";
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

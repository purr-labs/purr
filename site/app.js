(function () {
  var INSTALL_OPTIONS = {
    unix: {
      prompt: "$",
      command: "curl -fsSL https://releases.purr-labs.com/install.sh | sh",
      meta: ["Works with GitHub", "No team migration", "Uses <code>gh</code> or browser sign-in"],
    },
    windows: {
      prompt: "PS>",
      command: "irm https://releases.purr-labs.com/install.ps1 | iex",
      meta: ["Works with GitHub", "No team migration", "Uses <code>gh</code> or browser sign-in"],
    },
  };

  var reviewedState = {
    "src/scope.ts": false,
    "src/legacy.ts → src/moved.ts": true,
    "src/reviewed.ts": true,
    "src/cache.ts": true,
    "src/replay.ts": true,
  };

  var SCOPES = [
    {
      id: "since-review",
      label: "Since my review",
      file: "src/scope.ts",
      hunk: "@@ -12,6 +12,8 @@ export function resolveScope(id: string, head: Oid)",
      explanation:
        'After a new push, 22 untouched files stay reviewed and only 2 reopen. Click "Mark reviewed" to try it.',
      explanationDone:
        "Marked reviewed at head. If another push leaves src/scope.ts untouched, this mark holds automatically.",
      lines: [
        {
          type: "ctx",
          l: "12",
          r: "12",
          html: '<span class="hl-kw">export function</span> <span class="hl-fn">resolveScope</span>(id: <span class="hl-type">string</span>, head: <span class="hl-type">Oid</span>) {',
        },
        {
          type: "ctx",
          l: "13",
          r: "13",
          html: '  <span class="hl-kw">const</span> parsed = <span class="hl-fn">parseScope</span>(id);',
        },
        {
          type: "del",
          l: "14",
          r: "",
          html: '-  <span class="hl-kw">return</span> { id, rev: <mark class="emph-del">parsed.ref</mark> };',
        },
        {
          type: "add",
          l: "",
          r: "14",
          html: '+  <span class="hl-kw">const</span> pinned = <span class="hl-fn">pinRevision</span>(parsed, head);',
        },
        {
          type: "add",
          l: "",
          r: "15",
          html: '+  <span class="hl-kw">return</span> { id, rev: <mark class="emph-add">pinned</mark>, blob: <span class="hl-fn">blobAt</span>(pinned) };',
        },
        { type: "ctx", l: "15", r: "16", html: "}" },
        { type: "ctx", l: "16", r: "17", html: "" },
        {
          type: "ctx",
          l: "17",
          r: "18",
          html: '<span class="hl-cm">// Only untouched blobs stay checked after a force-push or rebase</span>',
        },
      ],
    },
    {
      id: "moved-code",
      label: "Moved blocks",
      countStatic: "2 matched",
      doneStatic: true,
      mode: "split",
      file: "src/legacy.ts → src/moved.ts",
      hunk: "@@ moved block · 18 lines matched side by side (1 inline edit)",
      explanation:
        "Move detection pairs relocated code side by side so you inspect 1 changed token instead of 36 red and green lines.",
      lines: [
        {
          l: "41",
          lHtml:
            '<span class="hl-kw">export function</span> <span class="hl-fn">parseScope</span>(raw: <span class="hl-type">string</span>) {',
          r: "12",
          rHtml:
            '<span class="hl-kw">export function</span> <span class="hl-fn">parseScope</span>(raw: <span class="hl-type">string</span>) {',
        },
        {
          l: "42",
          lHtml:
            '  <span class="hl-kw">const</span> clean = raw.<span class="hl-fn">trim</span>();',
          r: "13",
          rHtml:
            '  <span class="hl-kw">const</span> clean = raw.<span class="hl-fn">trim</span>();',
        },
        {
          l: "43",
          lHtml: '  <span class="hl-kw">return</span> <mark class="emph-del">clean</mark>;',
          lType: "del",
          r: "14",
          rHtml:
            '  <span class="hl-kw">return</span> <mark class="emph-add"><span class="hl-fn">normalizeScope</span>(clean)</mark>;',
          rType: "add",
        },
        { l: "44", lHtml: "}", r: "15", rHtml: "}" },
        { l: "45", lHtml: "", r: "16", rHtml: "" },
        {
          l: "46",
          lHtml: '<span class="hl-cm">// Relocated across files without hiding inline edits</span>',
          r: "17",
          rHtml: '<span class="hl-cm">// Relocated across files without hiding inline edits</span>',
        },
      ],
    },
    {
      id: "all-changes",
      label: "All changes",
      file: "src/reviewed.ts",
      hunk: "@@ -18,5 +18,7 @@ export function isFileReviewed(blob: Oid, marks: ReviewMap)",
      explanation:
        "Reviewed state is keyed by git blob OID. If a file is identical to what you approved, it stays reviewed.",
      lines: [
        {
          type: "ctx",
          l: "18",
          r: "18",
          html: '<span class="hl-kw">export function</span> <span class="hl-fn">isFileReviewed</span>(blob: <span class="hl-type">Oid</span>, marks: <span class="hl-type">ReviewMap</span>) {',
        },
        {
          type: "ctx",
          l: "19",
          r: "19",
          html: '  <span class="hl-kw">const</span> entry = marks.<span class="hl-fn">get</span>(blob);',
        },
        {
          type: "add",
          l: "",
          r: "20",
          html: '+  <span class="hl-cm">// Survives rebases, renames, and untouched follow-up commits</span>',
        },
        {
          type: "add",
          l: "",
          r: "21",
          html: '+  <span class="hl-kw">if</span> (!entry) <span class="hl-kw">return false</span>;',
        },
        {
          type: "ctx",
          l: "20",
          r: "22",
          html: '  <span class="hl-kw">return</span> entry.status === <span class="hl-str">"reviewed"</span>;',
        },
        { type: "ctx", l: "21", r: "23", html: "}" },
      ],
    },
  ];

  var COMMITS = [
    {
      id: "c1",
      sha: "8f2a1c0",
      label: "feat: blob cache",
      file: "src/cache.ts",
      hunk: "@@ -4,4 +4,6 @@ export function createBlobCache()",
      explanation:
        "Commit 1 is reviewed. Later pushes did not touch src/cache.ts, so its reviewed mark holds.",
      lines: [
        {
          type: "ctx",
          l: "4",
          r: "4",
          html: '<span class="hl-kw">export function</span> <span class="hl-fn">createBlobCache</span>() {',
        },
        {
          type: "add",
          l: "",
          r: "5",
          html: '+  <span class="hl-kw">const</span> entries = <span class="hl-kw">new</span> <span class="hl-type">Map</span>&lt;<span class="hl-type">Oid</span>, <span class="hl-type">ReviewState</span>&gt;();',
        },
        {
          type: "add",
          l: "",
          r: "6",
          html: '+  <span class="hl-kw">return</span> { <span class="hl-fn">get</span>: (oid: <span class="hl-type">Oid</span>) =&gt; entries.<span class="hl-fn">get</span>(oid), entries };',
        },
        { type: "ctx", l: "5", r: "7", html: "}" },
      ],
    },
    {
      id: "c2",
      sha: "3d9e4b1",
      label: "fix: rebase replay",
      file: "src/replay.ts",
      hunk: "@@ -27,4 +27,6 @@ export function replayOntoBase(base: Oid, reviewed: Oid)",
      explanation:
        "Commit 2 is reviewed. Rebasing onto main replays your prior review onto the new base cleanly.",
      lines: [
        {
          type: "ctx",
          l: "27",
          r: "27",
          html: '<span class="hl-kw">export function</span> <span class="hl-fn">replayOntoBase</span>(base: <span class="hl-type">Oid</span>, reviewed: <span class="hl-type">Oid</span>) {',
        },
        {
          type: "add",
          l: "",
          r: "28",
          html: '+  <span class="hl-kw">const</span> tree = <span class="hl-fn">mergeTree</span>(base, reviewed);',
        },
        {
          type: "add",
          l: "",
          r: "29",
          html: '+  <span class="hl-kw">return</span> { base, tree };',
        },
        { type: "ctx", l: "28", r: "30", html: "}" },
      ],
    },
    {
      id: "c3",
      sha: "a10c9e2",
      label: "fix: pin scope rev",
      file: "src/scope.ts",
      hunk: "@@ -12,6 +12,8 @@ export function resolveScope(id: string, head: Oid)",
      explanation:
        "New push: only Commit 3 changed src/scope.ts, so you inspect this diff instead of the entire 24-file PR.",
      explanationDone:
        "Commit 3 reviewed. All 24 files in this pull request are now accounted for at head.",
      lines: [
        {
          type: "ctx",
          l: "12",
          r: "12",
          html: '<span class="hl-kw">export function</span> <span class="hl-fn">resolveScope</span>(id: <span class="hl-type">string</span>, head: <span class="hl-type">Oid</span>) {',
        },
        {
          type: "ctx",
          l: "13",
          r: "13",
          html: '  <span class="hl-kw">const</span> parsed = <span class="hl-fn">parseScope</span>(id);',
        },
        {
          type: "del",
          l: "14",
          r: "",
          html: '-  <span class="hl-kw">return</span> { id, rev: <mark class="emph-del">parsed.ref</mark> };',
        },
        {
          type: "add",
          l: "",
          r: "14",
          html: '+  <span class="hl-kw">const</span> pinned = <span class="hl-fn">pinRevision</span>(parsed, head);',
        },
        {
          type: "add",
          l: "",
          r: "15",
          html: '+  <span class="hl-kw">return</span> { id, rev: <mark class="emph-add">pinned</mark>, blob: <span class="hl-fn">blobAt</span>(pinned) };',
        },
        { type: "ctx", l: "15", r: "16", html: "}" },
      ],
    },
  ];

  var osTabs = document.querySelectorAll("[data-os]");
  var proofFrame = document.getElementById("proof-frame");
  var cmdPrompt = document.getElementById("cmd-prompt");
  var cmdCode = document.getElementById("install-command");
  var dockMeta = document.getElementById("dock-meta");
  var copyBtn = document.getElementById("copy-btn");
  var copyLabel = document.getElementById("copy-label");
  var copyStatus = document.getElementById("copy-status");
  var themeToggle = document.getElementById("theme-toggle");

  function selectOs(os) {
    var resolved = INSTALL_OPTIONS[os] ? os : "unix";
    var cfg = INSTALL_OPTIONS[resolved];
    osTabs.forEach(function (tab) {
      tab.setAttribute("aria-pressed", tab.getAttribute("data-os") === resolved ? "true" : "false");
    });
    if (proofFrame) {
      proofFrame.setAttribute("data-os", resolved);
    }
    cmdPrompt.textContent = cfg.prompt;
    cmdCode.textContent = cfg.command;
    dockMeta.innerHTML = cfg.meta
      .map(function (item) {
        return "<span>" + item + "</span>";
      })
      .join("");
    copyBtn.setAttribute("data-copied", "false");
    copyLabel.textContent = "Copy command";
    copyStatus.textContent = "";
  }

  osTabs.forEach(function (tab) {
    tab.addEventListener("click", function () {
      selectOs(tab.getAttribute("data-os"));
    });
  });

  if (navigator.userAgent && /Windows/i.test(navigator.userAgent)) {
    selectOs("windows");
  }

  var copyTimer = null;
  copyBtn.addEventListener("click", function () {
    var text = cmdCode.textContent || "";
    if (navigator.clipboard && navigator.clipboard.writeText) {
      navigator.clipboard.writeText(text).then(onCopied, fallbackCopy);
    } else {
      fallbackCopy();
    }

    function fallbackCopy() {
      var ta = document.createElement("textarea");
      ta.value = text;
      ta.setAttribute("readonly", "");
      ta.style.position = "fixed";
      ta.style.opacity = "0";
      document.body.appendChild(ta);
      ta.select();
      try {
        document.execCommand("copy");
        onCopied();
      } catch {
        copyStatus.textContent = "Select and copy the command above.";
      }
      document.body.removeChild(ta);
    }

    function onCopied() {
      copyBtn.setAttribute("data-copied", "true");
      copyLabel.textContent = "Copied";
      copyStatus.textContent = "Copied to clipboard";
      if (copyTimer) clearTimeout(copyTimer);
      copyTimer = setTimeout(function () {
        copyBtn.setAttribute("data-copied", "false");
        copyLabel.textContent = "Copy command";
        copyStatus.textContent = "";
      }, 2200);
    }
  });

  var colorSchemeQuery = window.matchMedia
    ? window.matchMedia("(prefers-color-scheme: light)")
    : null;

  function getSystemTheme() {
    return colorSchemeQuery && colorSchemeQuery.matches ? "light" : "dark";
  }

  function getSavedTheme() {
    try {
      var saved = localStorage.getItem("purr-site-theme");
      return saved === "light" || saved === "dark" ? saved : null;
    } catch {
      return null;
    }
  }

  if (colorSchemeQuery) {
    var onSystemThemeChange = function () {
      if (!getSavedTheme()) {
        document.documentElement.setAttribute("data-theme", getSystemTheme());
      }
    };
    if (colorSchemeQuery.addEventListener) {
      colorSchemeQuery.addEventListener("change", onSystemThemeChange);
    } else if (colorSchemeQuery.addListener) {
      colorSchemeQuery.addListener(onSystemThemeChange);
    }
  }

  themeToggle.addEventListener("click", function () {
    var current =
      document.documentElement.getAttribute("data-theme") === "light" ? "light" : "dark";
    var next = current === "dark" ? "light" : "dark";
    document.documentElement.setAttribute("data-theme", next);
    try {
      if (next === getSystemTheme()) {
        localStorage.removeItem("purr-site-theme");
      } else {
        localStorage.setItem("purr-site-theme", next);
      }
    } catch {}
  });

  var scopeList = document.getElementById("scope-list");
  var commitList = document.getElementById("commit-list");
  var demoFile = document.getElementById("demo-file");
  var demoReviewed = document.getElementById("demo-reviewed");
  var demoReviewedLabel = document.getElementById("demo-reviewed-label");
  var demoProgress = document.getElementById("demo-progress");
  var demoHunk = document.getElementById("demo-hunk");
  var demoLines = document.getElementById("demo-lines");
  var demoExplanation = document.getElementById("demo-explanation");
  var activeId = "since-review";

  function getActiveItem() {
    return (
      SCOPES.concat(COMMITS).find(function (item) {
        return item.id === activeId;
      }) || SCOPES[0]
    );
  }

  function getReviewedStats() {
    var left = 0;
    Object.keys(reviewedState).forEach(function (file) {
      if (!reviewedState[file]) {
        left += file === "src/scope.ts" ? 2 : 1;
      }
    });
    var done = Math.max(0, 24 - left);
    return { done: done, left: left };
  }

  function getItemBadge(item) {
    var stats = getReviewedStats();
    if (item.countStatic) {
      return { text: item.countStatic, done: !!item.doneStatic };
    }
    if (item.id === "since-review") {
      return stats.left === 0
        ? { text: "all done", done: true }
        : { text: stats.left + " left", done: false };
    }
    if (item.id === "all-changes") {
      return { text: stats.done + "/24", done: stats.left === 0 };
    }
    var isDone = !!reviewedState[item.file];
    if (item.id === "c3") {
      return isDone ? { text: "reviewed", done: true } : { text: "2 left", done: false };
    }
    return isDone ? { text: "reviewed", done: true } : { text: "1 left", done: false };
  }

  function renderProof() {
    var stats = getReviewedStats();
    demoProgress.textContent = stats.done + " / 24 reviewed";
    demoProgress.setAttribute("data-complete", stats.left === 0 ? "true" : "false");

    scopeList.innerHTML = "";
    commitList.innerHTML = "";

    SCOPES.forEach(function (item) {
      scopeList.appendChild(makeRailButton(item, false));
    });

    COMMITS.forEach(function (item) {
      commitList.appendChild(makeRailButton(item, true));
    });

    var active = getActiveItem();
    var isReviewed = !!reviewedState[active.file];

    demoFile.textContent = active.file;
    demoReviewed.setAttribute("data-reviewed", isReviewed ? "true" : "false");
    demoReviewed.setAttribute("aria-pressed", isReviewed ? "true" : "false");
    demoReviewedLabel.textContent = isReviewed ? "Reviewed at head" : "Mark reviewed";
    demoHunk.textContent = active.hunk;
    demoExplanation.textContent =
      isReviewed && active.explanationDone ? active.explanationDone : active.explanation;

    demoLines.innerHTML = "";
    active.lines.forEach(function (line) {
      var row = document.createElement("div");
      if (active.mode === "split") {
        row.className = "diff-row split";

        var lnL = document.createElement("span");
        lnL.className = "ln tabular" + (line.lType ? " cell-" + line.lType : "");
        lnL.textContent = line.l;

        var codeL = document.createElement("span");
        codeL.className = "code-cell" + (line.lType ? " cell-" + line.lType : "");
        codeL.innerHTML = line.lHtml;

        var lnR = document.createElement("span");
        lnR.className = "ln tabular" + (line.rType ? " cell-" + line.rType : "");
        lnR.textContent = line.r;

        var codeR = document.createElement("span");
        codeR.className = "code-cell" + (line.rType ? " cell-" + line.rType : "");
        codeR.innerHTML = line.rHtml;

        row.appendChild(lnL);
        row.appendChild(codeL);
        row.appendChild(lnR);
        row.appendChild(codeR);
      } else {
        row.className =
          "diff-row" + (line.type === "add" ? " add" : line.type === "del" ? " del" : "");

        var ln1 = document.createElement("span");
        ln1.className = "ln tabular";
        ln1.textContent = line.l;

        var ln2 = document.createElement("span");
        ln2.className = "ln tabular";
        ln2.textContent = line.r;

        var code = document.createElement("span");
        code.className = "code-cell";
        code.innerHTML = line.html;

        row.appendChild(ln1);
        row.appendChild(ln2);
        row.appendChild(code);
      }
      demoLines.appendChild(row);
    });
  }

  function makeRailButton(item, isCommit) {
    var badge = getItemBadge(item);
    var btn = document.createElement("button");
    btn.type = "button";
    btn.className = "rail-item";
    btn.setAttribute("aria-current", item.id === activeId ? "true" : "false");
    btn.addEventListener("click", function () {
      activeId = item.id;
      renderProof();
    });

    var main = document.createElement("span");
    main.className = "rail-item-main";

    if (isCommit) {
      var sha = document.createElement("span");
      sha.className = "rail-sha";
      sha.textContent = item.sha;
      main.appendChild(sha);
    }

    var label = document.createElement("span");
    label.className = "rail-label";
    label.textContent = item.label;
    main.appendChild(label);

    var count = document.createElement("span");
    count.className = "rail-count tabular" + (badge.done ? " done" : "");
    count.textContent = badge.text;

    btn.appendChild(main);
    btn.appendChild(count);
    return btn;
  }

  demoReviewed.addEventListener("click", function () {
    var active = getActiveItem();
    reviewedState[active.file] = !reviewedState[active.file];
    renderProof();
  });

  renderProof();

  var brandVersion = document.getElementById("brand-version");
  if (brandVersion && typeof fetch === "function") {
    // Same origin: site/worker.js serves the release bucket's latest.json.
    fetch("/latest.json", { cache: "no-cache" })
      .then(function (res) {
        if (!res.ok) throw new Error("HTTP " + res.status);
        return res.json();
      })
      .then(function (manifest) {
        var ver = manifest && typeof manifest.version === "string" ? "v" + manifest.version : "";
        if (!/^v\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/.test(ver)) {
          throw new Error("no version in latest.json");
        }
        brandVersion.textContent = ver;
        brandVersion.hidden = false;
      })
      .catch(function (err) {
        // The label stays hidden: the page carries no version of its own.
        console.warn("purr: could not read the latest version:", err);
      });
  }
})();

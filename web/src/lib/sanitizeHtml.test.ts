// Unit 3 of the rendering pipeline.
//
// This is the module that replaces the retired escape-everything approach in
// `markdown.ts`. Because it now runs LAST and governs everything the parser and
// the GitHub pipeline emitted, every XSS guarantee the old renderer documented
// has to be re-proven here. The attack shapes below are lifted from the cases
// `markdown.ts` was written to defend against — none of these assertions may be
// weakened, and a failure here is a live vulnerability, not a cosmetic diff.

import { ROLE_CLASSES } from "@purr/highlight";
import { describe, expect, it } from "vitest";

import { sanitizeHtml } from "./sanitizeHtml.ts";

/** Sanitizes and hands back parsed DOM, so assertions read structurally. */
const parse = (html: string): HTMLElement => {
  const host = document.createElement("div");
  host.innerHTML = sanitizeHtml(html);
  return host;
};

describe("sanitizeHtml", () => {
  describe("constructs GitHub renders that purr previously escaped", () => {
    it("keeps <details>/<summary>, the construct automated review bodies lead with", () => {
      const host = parse("<details><summary>File summaries</summary><p>body</p></details>");
      expect(host.querySelector("details > summary")?.textContent).toBe("File summaries");
      expect(host.querySelector("details > p")?.textContent).toBe("body");
    });

    it("keeps <details open>, so a section published expanded stays expanded", () => {
      // Verified against GitHub's live renderer, which returns `<details open="">`.
      // Dropping the attribute silently collapses a section the author chose to
      // open — common in automated review summaries.
      const host = parse("<details open><summary>S</summary><p>body</p></details>");
      expect(host.querySelector("details")?.hasAttribute("open")).toBe(true);
    });

    it("keeps tables with their alignment attribute", () => {
      const host = parse('<table><thead><tr><th align="right">File</th></tr></thead></table>');
      expect(host.querySelector("th")?.getAttribute("align")).toBe("right");
    });

    it("keeps a disabled task-list checkbox", () => {
      const host = parse('<ul><li><input type="checkbox" disabled checked> done</li></ul>');
      const input = host.querySelector("input");
      expect(input?.getAttribute("type")).toBe("checkbox");
      expect(input?.hasAttribute("disabled")).toBe(true);
    });

    it("drops an authored data-task-line: only the renderer names a task's line", () => {
      const host = parse('<input type="checkbox" disabled data-task-line="3">');
      expect(host.querySelector("input")?.hasAttribute("data-task-line")).toBe(false);
    });

    it("keeps <del> for strikethrough", () => {
      expect(parse("<del>gone</del>").querySelector("del")?.textContent).toBe("gone");
    });
  });

  describe("script execution", () => {
    it("drops a <script> element entirely", () => {
      const host = parse("<p>hi</p><script>alert(1)</script>");
      expect(host.querySelector("script")).toBeNull();
      expect(host.textContent).not.toContain("alert(1)");
    });

    it("drops an <iframe>", () => {
      expect(parse('<iframe src="https://evil.test"></iframe>').querySelector("iframe")).toBeNull();
    });

    it("strips every event-handler attribute", () => {
      const host = parse('<img src="https://x.test/a.png" onerror="alert(1)" onload="alert(2)">');
      const img = host.querySelector("img");
      expect(img?.hasAttribute("onerror")).toBe(false);
      expect(img?.hasAttribute("onload")).toBe(false);
      // The image itself is legitimate and must survive.
      expect(img?.getAttribute("src")).toBe("https://x.test/a.png");
    });

    it("strips a style attribute, which can exfiltrate via url()", () => {
      const host = parse('<p style="background:url(https://evil.test/x)">t</p>');
      expect(host.querySelector("p")?.hasAttribute("style")).toBe(false);
    });

    it("preserves canonical empty span.color-swatch style and strips any spoofed swatch style or class", () => {
      const valid = parse(
        '<code><span class="color-swatch" style="--swatch-color:#ff0055"></span>#ff0055</code>' +
          '<code><span class="color-swatch" style="--swatch-color:#0969da80"></span>rgba(9, 105, 218, 0.5)</code>',
      );
      const swatches = valid.querySelectorAll("span.color-swatch");
      expect(swatches).toHaveLength(2);
      expect(swatches[0]?.getAttribute("style")).toBe("--swatch-color:#ff0055");
      expect(swatches[1]?.getAttribute("style")).toBe("--swatch-color:#0969da80");

      const spoofed = parse(
        '<span class="color-swatch" style="background:url(https://evil.test/x)"></span>' +
          '<span class="color-swatch" style="--swatch-color:#ff0055">text</span>' +
          '<span class="color-swatch" style="--swatch-color:#ff0055" title="spoof"></span>' +
          '<div class="color-swatch" style="--swatch-color:#ff0055"></div>' +
          '<span class="color-swatch hl-fn" style="--swatch-color:#ff0055"></span>' +
          '<span class="color-swatch"></span>',
      );
      expect(spoofed.querySelectorAll("[style]")).toHaveLength(0);
      expect(spoofed.querySelectorAll(".color-swatch")).toHaveLength(0);
    });
  });

  describe("URL schemes", () => {
    // `validateLink` already rejects these at parse time. This is the second
    // layer: it catches anything that reached the HTML by another route.
    it.each([
      ["javascript:alert(1)", "javascript"],
      ["data:text/html;base64,PHNjcmlwdD4=", "data"],
      ["vbscript:msgbox(1)", "vbscript"],
    ])("refuses %s in an href", (url) => {
      const host = parse(`<a href="${url}">click</a>`);
      const href = host.querySelector("a")?.getAttribute("href") ?? "";
      expect(href).not.toMatch(/^(javascript|data|vbscript):/i);
    });

    it("refuses a data: URL in an img src", () => {
      const host = parse('<img src="data:text/html,<script>alert(1)</script>">');
      expect(host.querySelector("img")?.getAttribute("src") ?? "").not.toMatch(/^data:/i);
    });

    it("keeps http, https and mailto", () => {
      for (const url of ["https://x.test/a", "http://x.test/a", "mailto:a@x.test"]) {
        expect(parse(`<a href="${url}">l</a>`).querySelector("a")?.getAttribute("href")).toBe(url);
      }
    });

    it("refuses a protocol-relative URL, which is not a relative path", () => {
      // `//host/x.png` carries no scheme, so a naive deny-by-scheme check reads
      // it as relative and lets it through — but the browser resolves it against
      // the page scheme and fetches from an arbitrary third-party host. The
      // retired renderer refused these explicitly; GitHub blanks them.
      // Only the scheme-less `//host` form is refused. A plain `https://host`
      // is an ordinary external image and stays allowed.
      const img = parse('<img src="//evil.test/x.png" alt="a">').querySelector("img");
      expect(img?.getAttribute("src") ?? "").not.toContain("evil.test");
      const anchor = parse('<a href="//evil.test">l</a>').querySelector("a");
      expect(anchor?.getAttribute("href") ?? "").not.toContain("evil.test");
      const ok = parse('<img src="https://ok.test/x.png" alt="a">').querySelector("img");
      expect(ok?.getAttribute("src")).toBe("https://ok.test/x.png");
    });

    it("keeps a scheme-less relative URL", () => {
      // Deny by SCHEME, never by path shape. `markdown()` is called without a
      // resolver from `SuggestionDiff.tsx`, and `useImageUrlResolver` passes a
      // relative path through untouched when no PR is routed — so a bare
      // `docs/a.png` does reach this module, and stripping it silently drops
      // the image. The retired renderer supported these paths.
      for (const src of ["docs/a.png", "./rel.png", "../up.png"]) {
        const host = parse(`<img src="${src}" alt="a">`);
        expect(host.querySelector("img")?.getAttribute("src")).toBe(src);
      }
    });

    it("keeps purr's own minted relative URLs", () => {
      // Attachments are rendered through these; dropping them would silently
      // break every pasted screenshot.
      const src = "/api/pr/L1/asset/token-1";
      expect(parse(`<img src="${src}">`).querySelector("img")?.getAttribute("src")).toBe(src);
    });
  });

  describe("class allowlisting", () => {
    // Accepting `class` freely would let a comment borrow purr's own styling to
    // spoof interface chrome. Only classes purr itself emits are permitted.
    it("keeps the classes purr emits", () => {
      for (const cls of ["comment-image", "task-list-item", "hl-fence", ...ROLE_CLASSES]) {
        const host = parse(`<span class="${cls}">x</span>`);
        expect(host.querySelector("span")?.getAttribute("class")).toBe(cls);
      }
    });

    it("rejects legacy hljs classes and unknown classes", () => {
      const host = parse('<span class="hljs hljs-keyword hl-fake">x</span>');
      expect(host.querySelector("span")?.getAttribute("class") ?? "").toBe("");
    });

    it("drops author-supplied mention-link class", () => {
      const host = parse('<a class="mention-link" href="https://github.com/apps/evil">@ghost</a>');
      expect(host.querySelector("a.mention-link")).toBeNull();
      expect(host.querySelector("a")?.getAttribute("class")).toBeNull();
    });

    it("drops an attacker-chosen class that is not purr's", () => {
      const host = parse('<span class="toolbar-btn danger-zone">Delete branch</span>');
      expect(host.querySelector("span")?.getAttribute("class") ?? "").toBe("");
    });

    it("keeps only the allowlisted classes when mixed with foreign ones", () => {
      const host = parse('<img class="comment-image toolbar-btn" src="https://x.test/a.png">');
      const cls = host.querySelector("img")?.getAttribute("class") ?? "";
      expect(cls).toContain("comment-image");
      expect(cls).not.toContain("toolbar-btn");
    });
  });

  describe("structural integrity", () => {
    it("balances an unclosed tag rather than letting it swallow later content", () => {
      // GitHub's own sanitizer closes these; an unbalanced <b> left open would
      // otherwise bold the rest of the conversation pane.
      const host = parse("<p>before</p><b>dangling");
      expect(host.textContent).toContain("before");
      expect(host.textContent).toContain("dangling");
    });

    // DOMPurify's mutation-XSS probe removes an element with no child elements
    // when its text and its markup both look like tags; a comment's `<!` alone
    // made the markup side match, erasing the element and every word in it.
    it("keeps an element whose text reads like a tag when it also holds a comment", () => {
      for (const html of [
        "<div>Use &lt;b&gt; here <!-- todo --></div>",
        "<div>review note<!-- end -->&lt;script>x&lt;/script></div>",
      ]) {
        const out = sanitizeHtml(html);
        expect(out).not.toContain("<!--");
        expect(out).not.toContain("<script");
        const host = parse(html);
        expect(host.querySelector("div")?.textContent).toMatch(/here|review note/);
      }
    });

    // Only plain comments are set aside: one that holds markup, or one beside
    // a child element or inside a removed tag, is still DOMPurify's to judge.
    it("leaves a comment that holds markup to DOMPurify's own probe", () => {
      expect(sanitizeHtml("<div>&lt;b&gt;<!-- <b>x</b> --></div>")).not.toContain("<div");
      expect(sanitizeHtml("<div>&lt;b&gt;<!-- a --></div>")).toContain("<div");
    });

    it("drops an unknown element but keeps its text", () => {
      const host = parse("<foo>kept</foo>");
      expect(host.querySelector("foo")).toBeNull();
      expect(host.textContent).toContain("kept");
    });

    it("is idempotent — sanitizing twice changes nothing", () => {
      const once = sanitizeHtml('<p>hi <a href="https://x.test">l</a></p>');
      expect(sanitizeHtml(once)).toBe(once);
    });

    it("returns an empty string for empty input rather than throwing", () => {
      expect(sanitizeHtml("")).toBe("");
    });
  });

  describe("link and image security attributes", () => {
    it("enforces target, rel, and strips referrerpolicy on raw links", () => {
      const host = parse(
        '<a href="https://x.example/" rel="opener" target="_self" referrerpolicy="unsafe-url">x</a>',
      );
      const a = host.querySelector("a");
      expect(a?.getAttribute("target")).toBe("_blank");
      expect(a?.getAttribute("rel")).toBe("nofollow noreferrer");
      expect(a?.hasAttribute("referrerpolicy")).toBe(false);
    });

    it("enforces referrerpolicy on images", () => {
      const host = parse('<img src="https://x.example/a.png" referrerpolicy="unsafe-url">');
      const img = host.querySelector("img");
      expect(img?.getAttribute("referrerpolicy")).toBe("no-referrer");
    });

    it("keeps <picture>, <source>, and <ins class='md-intraline-add'>, and strips unsafe URLs in srcset", () => {
      const clean = sanitizeHtml(
        '<picture><source media="(prefers-color-scheme: dark)" srcset="https://x.test/dark.png 1x, https://x.test/dark@2x.png 2x"><img src="https://x.test/light.png"></picture><p><del class="md-intraline-del">old</del><ins class="md-intraline-add">new</ins></p>',
      );
      const host = parse(clean);
      expect(host.querySelector("picture > source")?.getAttribute("srcset")).toBe(
        "https://x.test/dark.png 1x, https://x.test/dark@2x.png 2x",
      );
      expect(host.querySelector("ins.md-intraline-add")?.textContent).toBe("new");
      const bad = parse('<picture><source srcset="javascript:alert(1) 1x"></picture>');
      expect(bad.querySelector("source")?.hasAttribute("srcset")).toBe(false);
      const badSecond = parse(
        '<picture><source media="all" srcset="https://x.test/ok.png 1x, javascript:alert(1) 2x"></picture>',
      );
      expect(badSecond.querySelector("source")?.hasAttribute("srcset")).toBe(false);
      // A comma belongs to the URL it sits in, as a browser reads it: neither a reason to drop
      // a valid URL nor a way past the check.
      const comma = "https://x.test/a.png?q=1,javascript:x 1x";
      expect(parse(`<img srcset="${comma}">`).querySelector("img")?.getAttribute("srcset")).toBe(
        comma,
      );
      const hidden = parse('<img srcset="https://x.test/a.png 1x,data:image/png;base64,AA 2x">');
      expect(hidden.querySelector("img")?.hasAttribute("srcset")).toBe(false);
      // A candidate a browser drops (its descriptor is invalid) leaves nothing unchecked behind.
      const dropped = parse('<img srcset="javascript:alert(1) 0w, https://x.test/b.png 1x">');
      expect(dropped.querySelector("img")?.getAttribute("srcset")).toBe("https://x.test/b.png 1x");
      expect(badSecond.querySelector("source")?.hasAttribute("media")).toBe(false);
    });

    it("allows Unicode user-content- prefixed id attributes, rejects unprefixed ids, and keeps #fragment links without target=_blank only in file mode", () => {
      const commentHost = parse(
        '<h2 id="user-content-секция-1">Секция 1</h2><div id="root">x</div><a href="#секция-1">jump</a>',
      );
      expect(commentHost.querySelector("h2")?.getAttribute("id")).toBe("user-content-секция-1");
      expect(commentHost.querySelector("div")?.hasAttribute("id")).toBe(false);
      const commentLink = commentHost.querySelector("a");
      expect(commentLink?.getAttribute("href")).toBe("#секция-1");
      expect(commentLink?.getAttribute("target")).toBe("_blank");
      expect(commentLink?.getAttribute("rel")).toBe("nofollow noreferrer");

      const fileHost = document.createElement("div");
      fileHost.innerHTML = sanitizeHtml(
        '<h2 id="user-content-секция-1">Секция 1</h2><div id="root">x</div><a href="#секция-1">jump</a>',
        undefined,
        { mode: "file" },
      );
      const fileLink = fileHost.querySelector("a");
      expect(fileLink?.getAttribute("href")).toBe("#секция-1");
      expect(fileLink?.hasAttribute("target")).toBe(false);
      expect(fileLink?.hasAttribute("rel")).toBe(false);
    });
  });
});

describe("held-image markers", () => {
  const KEY = "0123456789abcdef";
  it("strips a held marker by default", () => {
    expect(sanitizeHtml(`<img alt="x" data-purr-image-key="${KEY}">`)).not.toContain(
      "data-purr-image-key",
    );
  });
  it("keeps a marker that offers another candidate", () => {
    const mark = `${KEY} fedcba9876543210`;
    expect(
      sanitizeHtml(`<img alt="x" data-purr-image-key="${mark}">`, undefined, {
        keepImageKeys: true,
      }),
    ).toContain(`data-purr-image-key="${mark}"`);
  });
  it("keeps a well-formed marker on an <img> only when asked", () => {
    const kept = sanitizeHtml(`<img alt="x" data-purr-image-key="${KEY}">`, undefined, {
      keepImageKeys: true,
    });
    expect(kept).toContain(`data-purr-image-key="${KEY}"`);
    for (const bad of [
      `<img data-purr-image-key="https://tracker.example/a.png">`,
      `<img data-purr-image-key="0123456789ABCDEF">`,
      `<span data-purr-image-key="${KEY}"></span>`,
      `<img data-purr-image-key="${KEY} ${KEY} ${KEY}">`,
      `<img data-purr-image-key="${KEY}  ${KEY}">`,
    ]) {
      expect(sanitizeHtml(bad, undefined, { keepImageKeys: true })).not.toContain(
        "data-purr-image-key",
      );
    }
  });
});

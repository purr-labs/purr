import { test } from "node:test";
import assert from "node:assert/strict";

import type { DiffLine } from "@purr/api-types";
import {
  commonSwaps,
  compareEdit,
  editsOf,
  swapList,
  swapsOf,
  type Edit,
} from "../src/sameEdit.ts";

/** An edit from `old` to `now`, lines given with `\n` between them. */
const edit = (old: string, now: string): Edit => ({
  path: "a.ts",
  before: null,
  after: null,
  removed: old === "" ? [] : old.split("\n"),
  added: now === "" ? [] : now.split("\n"),
  hasLineEndChange: false,
});

const swapped = (old: string, now: string): Record<string, string> | null => {
  const swaps = swapsOf(edit(old, now));
  return swaps && Object.fromEntries(swapList(swaps).map(({ from, to }) => [from, to]));
};

void test("an edit that only swaps names says which", () => {
  assert.deepEqual(swapped("const a = getUser(id);", "const a = getAccount(id);"), {
    getUser: "getAccount",
  });
  assert.deepEqual(swapped("from x import Old, Other\nOld()", "from x import New, Other\nNew()"), {
    Old: "New",
  });
  // In a string, a comment and a language nobody parses here, all the same.
  assert.deepEqual(swapped('import "./user-page"; # user', 'import "./account-page"; # account'), {
    user: "account",
  });
  assert.deepEqual(swapped("straße.size", "straße.length"), { size: "length" });
});

void test("an edit that does anything else is no swap of names", () => {
  for (const [old, now] of [
    ["a(b)", "a(b)"],
    ["wait(10)", "wait(20)"],
    ["x = true", "x = false"],
    ["x = None", "x = y"],
    ["let x = 1", "const x = 1"],
    ["a == b", "a != b"],
    ["foo(a)", "bar(a, b)"],
    ["foo(a)", " bar(a)"],
    ["foo( a)", "bar(a)"],
    ["foo(a, b)", "bar(\n  a, b)"],
    ["", "bar()"],
    ["foo()", ""],
    ["px10", "10px"],
    ["n - 10", "n - 20"],
    ["n-10", "n-20"],
    ["checked(x + y)", "unchecked(x + y)"],
    ["WHERE a AND b", "WHERE a OR b"],
    ["ORDER BY a ASC", "ORDER BY a DESC"],
    ["SELECT MIN(a)", "SELECT MAX(a)"],
    ["a And b", "a Or b"],
    ["x as i32", "x as i64"],
    ['split("\\n")', 'split("\\r")'],
    ['"\\x41"', '"\\x42"'],
    ['print("%d")', 'print("%s")'],
    ['printf("%.*s", n, value)', 'printf("%.*d", n, value)'],
    ['"%-8ld"', '"%-8lu"'],
    ['"total: %ldms"', '"total: %lldms"'],
    ['"% le"', '"% lf"'],
    ['"%\'ld"', '"%\'lld"'],
    ["ttl = 1.e3;", "ttl = 1.e6;"],
    ["x = 1.f;", "x = 1.L;"],
    ["color: #fff;", "color: #ccc;"],
    ["/admin/g.test(x)", "/admin/gi.test(x)"],
    ["&ldquo;x", "&rdquo;x"],
    ["SELECT ALL a", "SELECT DISTINCT a"],
    ["GROUP BY a", "ORDER BY a"],
    ["INSERT INTO a", "REPLACE INTO a"],
    ["x: any", "x: unknown"],
    ["x: unknown", "x: never"],
    ['"%(name)s"', '"%(name)d"'],
    ['"{:d}"', '"{:x}"'],
    ["x = 'a'", "x = 'b'"],
    ["x = '𝑥'", "x = '𝑦'"],
    ["x = 'e\u0301'", "x = 'o\u0301'"],
    ['done ? "100% done" : ""', 'ready ? "100% done" : ""'],
    ['log(user, "\\nuser")', 'log(account, "\\nuser")'],
    ['log(user, "\\naccount")', 'log(account, "\\naccount")'],
    ["a.next = &a;", "b.next = &a;"],
    ["a-b", "b-a"],
    ["price-tax", "price"],
    ["a%b", "b%b"],
    ["f(a, x%a)", "f(b, x%a)"],
    ["f(user, 'user')", "f(account, 'user')"],
    ["a left join b", "a right join b"],
    ["&lt;", "&gt;"],
    ['"\\u{CAFE}"', '"\\u{FACE}"'],
    // Two bytes that are no text look alike.
    ["getUser('\uFFFD')", "getAccount('\uFFFD')"],
  ] as const) {
    assert.equal(swapped(old, now), null, `${old} → ${now}`);
  }
});

void test("a name swapped in one place and not in the next is no swap", () => {
  assert.equal(swapped("foo(foo)", "bar(foo)"), null);
  assert.equal(swapped("foo(1)\nfoo(2)", "bar(1)\nbaz(2)"), null);
});

void test("two names that trade places or become one are no swap", () => {
  assert.equal(swapped("copy(from_, to)", "copy(to, from_)"), null);
  assert.equal(swapped("add(a, b)", "add(b, b)"), null);
  assert.equal(swapped("add(a, b)", "add(c, c)"), null);
});

void test("names that may not be what they look like are no swap, whoever says that they are", () => {
  for (const [old, now] of [
    // A joiner, one at the end, a variation selector and a filler, none of which is seen.
    ["user", "us\u200Cer"],
    ["us\u200Der", "client"],
    ["user", "user\u200D"],
    ["user", "user\uFE0F"],
    ["user", "us\u3164er"],
    // One letter, written in two ways.
    ["caf\u00E9", "cafe\u0301"],
    ["user", "\uFF55\uFF53\uFF45\uFF52"],
    // The Cyrillic e and the Greek o, in a name and as all of one.
    ["user", "us\u0435r"],
    ["us\u0435r", "client"],
    ["e", "\u0435"],
    ["o", "\u03BF"],
    ["\u043E", "\u03BF"],
    // A Roman numeral for the Greek iota, and the Greek omicron for an Armenian letter.
    ["\u2160", "\u0399"],
    ["\u039F", "\u0555"],
    // Letters of one alphabet that are drawn alike: d with a stroke and eth, and two kinds of g.
    ["\u0110", "\u00D0"],
    ["flag", "fla\u0261"],
    ["größe", "maß"],
  ] as const) {
    const lines = [edit(`a(${old})`, `a(${now})`), edit(`b(${old})`, `b(${now})`)];
    const said = `${JSON.stringify(old)} → ${JSON.stringify(now)}`;
    assert.equal(commonSwaps(lines), null, said);
    // As a stop that was saved can say it.
    assert.equal(compareEdit(lines[0]!, new Map([[old, now]])), null, said);
  }
  assert.deepEqual(swapped("$", "_9"), { $: "_9" });
});

void test("a line with something in it that is not seen has no swap, nor is it the same edit", () => {
  const swaps = new Map([["user", "account"]]);
  const lines = (between: string) => edit(`user${between}Id()`, `account${between}Id()`);
  assert.equal(compareEdit(lines("."), swaps), "same");
  // A word joiner, a soft hyphen, a direction, a hair space, a space that does not break, a control.
  for (const between of ["\u2060", "\u00AD", "\u202E", "\u200A", "\u00A0", "\u0001", "\r"]) {
    const said = JSON.stringify(between);
    assert.equal(swapsOf(lines(between)), null, said);
    assert.notEqual(compareEdit(lines(between), swaps), "same", said);
  }
  assert.equal(compareEdit(edit("\tuser()\r", "\taccount()\r"), swaps), "same");
});

void test("another edit is the same, near, or has nothing to do with it", () => {
  const swaps = new Map([
    ["getUser", "getAccount"],
    ["User", "Account"],
  ]);
  const kind = (old: string, now: string) => compareEdit(edit(old, now), swaps);
  assert.equal(kind("x(getUser())", "x(getAccount())"), "same");
  assert.equal(kind("getUser(): User", "getAccount(): Account"), "same");
  assert.equal(kind("getUser(): User", "getAccount(): User"), "near");
  assert.equal(kind("getUser(1)", "getAccount(2)"), "near");
  assert.equal(kind("  getUser()", "getAccount()"), "near");
  assert.equal(kind("f(getUser(), y)", "f(\n  getAccount(), y)"), "near");
  assert.equal(kind("getUser()\nold()", "getAccount()"), "near");
  // It had the new name already: the two may not mean the same there.
  assert.equal(kind("getUser() ?? getAccount()", "getAccount() ?? getAccount()"), "near");
  assert.equal(kind("getUsers()", "getAccounts()"), null);
  assert.equal(kind("getUser()", ""), null);
  assert.equal(kind("getUser(1)", "getUser(2)"), null);
  // Only one of the two.
  assert.equal(kind("pair(getUser(), getUser())", "pair(getAccount(), getUser())"), "near");
  assert.equal(kind("pair(getUser(), x())", "pair(getAccount(), getUser())"), "near");
  assert.equal(kind("pair(getUser(), getAccount())", "pair(getAccount(), other())"), "near");
  assert.equal(kind("pair(getUser(), getAccount())", "pair(getAccount(), getUser())"), "near");
  assert.equal(kind("x = getUser ?? getAccount;", "  x = getAccount ?? getUser;"), "near");
  assert.equal(kind("x = getUser ?? getAccount;", "x =\n  getAccount ?? getUser;"), "near");
  assert.equal(kind("on(&getUser);", "on(&getAccount);"), "same");
  assert.equal(kind("on = &getUser;", "on = &getAccount;"), "near");
  // The other name is still there, in quotes.
  assert.equal(kind('getUser("User")', 'getAccount("User")'), "near");
  assert.equal(kind("getUser('\uFFFD')", "getAccount('\uFFFD')"), "near");
});

void test("a longer name that begins like a swapped one is another name", () => {
  const swaps = new Map([["getUser", "getAccount"]]);
  for (const end of ["\u200cID", "\u0301", "\u00b7x", "$", "9"]) {
    const longer = edit(`getUser${end}()`, `getAccount${end}()`);
    assert.equal(compareEdit(longer, swaps), null, JSON.stringify(end));
  }
});

void test("a name beside a hyphen or a percent sign may be part of a longer one", () => {
  const swaps = swapsOf(edit("user()", "account()"))!;
  for (const [old, now] of [
    [".user-card {", ".account-card {"],
    ["--user", "--account"],
    ["x-user", "x-account"],
    ["x%user", "x%account"],
  ] as const) {
    assert.equal(compareEdit(edit(old, now), swaps), "near", old);
  }
  assert.equal(compareEdit(edit("user->id - 1", "account->id - 1"), swaps), "same");
  assert.equal(compareEdit(edit("user--", "account--"), swaps), "same");
  assert.deepEqual(swapped(".user-card {", ".account-card {"), { user: "account" });
});

void test("a name that is part of a value is listed to look at", () => {
  const swaps = swapsOf(edit("user()", "account()"))!;
  const kind = (old: string, now: string) => compareEdit(edit(old, now), swaps);
  assert.equal(kind('print("id\\nuser")', 'print("id\\naccount")'), "near");
  assert.equal(kind("use app\\models\\user;", "use app\\models\\account;"), "near");
  const flag = swapsOf(edit("map(i => i.id)", "map(g => g.id)"))!;
  assert.equal(compareEdit(edit("/admin/i.test(x)", "/admin/g.test(x)"), flag), "near");
  assert.equal(kind('user("100% done")', 'account("100% done")'), "same");
});

void test("a name in quotes may be a value, so it is another one than outside of them", () => {
  const swaps = (old: string, now: string) => swapsOf(edit(old, now))!;
  const code = swaps("user()", "client()");
  assert.equal(compareEdit(edit("x = 'user'", "x = 'client'"), code), "near");
  assert.equal(compareEdit(edit('x = "user"; user()', 'x = "client"; client()'), code), "near");
  assert.equal(compareEdit(edit('x = "c"; user()', 'x = "c"; client()'), code), "same");
  assert.equal(compareEdit(edit('x = "\\"user"', 'x = "\\"client"'), code), "near");
  const both = swaps('user("user")', 'client("client")');
  assert.deepEqual(swapList(both), [{ from: "user", to: "client" }]);
  assert.equal(compareEdit(edit("x = 'user'", "x = 'client'"), both), "same");
  assert.equal(compareEdit(edit("user()", "client()"), both), "same");
  const names = swaps("n()", "r()");
  assert.equal(compareEdit(edit('x("\\n")', 'x("\\r")'), names), "near");
  const hex = swaps("k('CAFE')", "k('FACE')");
  assert.equal(compareEdit(edit('k("\\u{CAFE}")', 'k("\\u{FACE}")'), hex), "near");
});

void test("the names of several edits are taken together, without those that are not clear", () => {
  const names = (...edits: [string, string][]) => {
    const swaps = commonSwaps(edits.map(([old, now]) => edit(old, now)));
    return swaps && Object.fromEntries(swaps);
  };
  assert.deepEqual(names(["A()", "B()"], ["x = 1", "x = 2"], ["c.d", "c.e"]), { A: "B", d: "e" });
  assert.deepEqual(names(["A()", "B()"], ["A()", "C()"], ["d", "e"]), { d: "e" });
  assert.equal(names(["x = 1", "x = 2"]), null);
  assert.equal(names(["a b c d e f g", "h i j k l m n"]), null);
});

void test("an edit is one run of changed lines, on both sides of it", () => {
  const line = (type: DiffLine["type"], number: number, text: string): DiffLine => ({
    type,
    oldNumber: type === "add" || type === "meta" ? null : number,
    newNumber: type === "del" || type === "meta" ? null : number,
    text,
  });
  const file = {
    path: "b.ts",
    oldPath: "a.ts",
    hunks: [
      {
        header: "",
        oldStart: 1,
        newStart: 1,
        lines: [
          line("context", 1, "one"),
          line("del", 2, "two"),
          line("add", 2, "2"),
          line("del", 3, "three"),
          line("add", 3, "3"),
          line("context", 4, "four"),
          line("add", 5, "five"),
          line("meta", 0, "No newline at end of file"),
        ],
      },
    ],
  };
  assert.deepEqual(editsOf(file), [
    {
      path: "b.ts",
      before: { start: 2, end: 3 },
      after: { start: 2, end: 3 },
      removed: ["two", "three"],
      added: ["2", "3"],
      hasLineEndChange: false,
    },
    {
      path: "b.ts",
      before: null,
      after: { start: 5, end: 5 },
      removed: [],
      added: ["five"],
      hasLineEndChange: true,
    },
  ]);
});

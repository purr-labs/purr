import { test } from "node:test";
import assert from "node:assert/strict";

import {
  cut,
  keywords,
  missing,
  misspelt,
  parsesAsOther,
  PUNCTUATION,
  testDamagedCode,
} from "../helpers/blockDamage.ts";
import { blocksOf, detailsOf, outline } from "../helpers/blocks.ts";

const details = async (code: string[]): Promise<string[]> =>
  detailsOf(await blocksOf("csharp", code), code);

void test("methods, constructors and operators, after their attributes", async () => {
  const code = `class C : D
{
    [A]
    [B("c")]
    public C(int a) : base(a)
    {
        go();
    }
    public C() =>
        go(
            1);
    ~C()
    {
        go();
    }
    [A] public async Task<T> F<T>(
        int a)
        where T : class
    {
        await go();
    }
    int G() => 1;
    int H(int a) =>
        a
            .B();
    public static C operator +(C a, C b)
    {
        return a;
    }
    public static C operator -(C a) =>
        new C(
            a);
    public static implicit operator int(C a)
    {
        return 1;
    }
    public static explicit operator C(int a) =>
        new C(
            a);
    abstract void I(
        int a);
    void J()
    {
        int K(int a)
        {
            return a;
        }
        static int L(int a) =>
            a
                .B();
        void M() { }
    }
    ~D() =>
        go(
            1);
}`.split("\n");
  assert.deepEqual(await details(code), [
    'class 1-56 "class C : D / {" }',
    '  method 5-8 "public C(int a) : base(a) / {" }',
    '  method 9-11 "public C() =>"',
    '  method 12-15 "~C() / {" }',
    '  method 16-21 "public async Task<T> F<T>( / int a) / where T : class / {" }',
    '  method 23-25 "int H(int a) =>"',
    '  method 26-29 "public static C operator +(C a, C b) / {" }',
    '  method 30-32 "public static C operator -(C a) =>"',
    '  method 33-36 "public static implicit operator int(C a) / {" }',
    '  method 37-39 "public static explicit operator C(int a) =>"',
    '  method 42-52 "void J() / {" }',
    '    function 44-47 "int K(int a) / {" }',
    '    function 48-50 "static int L(int a) =>"',
    '  method 53-55 "~D() =>"',
  ]);
});

void test("a comment between an attribute and its declaration", async () => {
  const code = `[A]
// why
class B
{
    [C]
    // why
    [D("e")]
    /* not */
    void F()
    {
        Go();
    }
}`.split("\n");
  assert.deepEqual(await details(code), [
    'class 3-13 "class B / {" }',
    '  method 9-12 "void F() / {" }',
  ]);
});

void test("properties, indexers and events, with their accessors", async () => {
  const code = `class C
{
    [A]
    public int P
    {
        get => 1;
        [A] private set
        {
            p = value;
        }
    }
    int Q =>
        // why
        q
            .R;
    int S { get; set; } = 1;
    int this[int i]
    {
        get =>
            a[
                i];
    }
    int this[string s] =>
        b(
            s);
    event E F
    {
        add { go(); }
        remove
        {
            go();
        }
    }
}`.split("\n");
  assert.deepEqual(await details(code), [
    'class 1-34 "class C / {" }',
    '  method 4-11 "public int P / {" }',
    '    method 7-10 "private set / {" }',
    '  method 12-15 "int Q =>"',
    '  method 17-22 "int this[int i] / {" }',
    '    method 19-21 "get =>"',
    '  method 23-25 "int this[string s] =>"',
    '  method 26-33 "event E F / {" }',
    '    method 29-32 "remove / {" }',
  ]);
});

void test("lambdas, with a name or without", async () => {
  const code = `class C
{
    private Func<int, int> f = a =>
    {
        return a;
    };
    Action g = delegate
    {
        go();
    };
    void M()
    {
        Func<int> h = async () =>
        {
            go();
        }, i = () =>
        {
            go();
        };
        Action j = delegate (int a)
        {
            go();
        }, k = delegate
        {
            go();
        };
        x.Y += (s, e) =>
        {
            go();
        };
        x.Z = delegate
        {
            go();
        };
        list
            .Where(a => a.B)
            .Select(a =>
            {
                return a;
            })
            .Select(a =>
                go(
                    a))
            .Each(delegate (int a)
            {
                go();
            });
    }
}`.split("\n");
  assert.deepEqual(await details(code), [
    'class 1-49 "class C / {" }',
    '  function 3-6 "private Func<int, int> f = a => / {" }',
    '  function 7-10 "Action g = delegate / {" }',
    '  method 11-48 "void M() / {" }',
    '    function 13-16 "Func<int> h = async () => / {" }',
    '    function 16-19 "i = () => / {" }',
    '    function 20-23 "Action j = delegate (int a) / {" }',
    '    function 23-26 "k = delegate / {" }',
    '    function 27-30 "x.Y += (s, e) => / {" }',
    '    function 31-34 "x.Z = delegate / {" }',
    '    callback 37-40 "a => / {" }',
    '    callback 41-43 "a =>"',
    '    callback 44-47 "delegate (int a) / {" }',
  ]);
});

void test("if and its branches", async () => {
  const code = `class C
{
    void M()
    {
        if (a &&
            b)
        {
            go();
        }
        else if (c)
        {
            go();
        }
        else if (d) go();
        else
        {
            go();
        }
        if (a)
            go();
        else
            stop();
        if (a) { go(); } else { stop(); }
    }
}`.split("\n");
  assert.deepEqual(await details(code), [
    'class 1-25 "class C / {" }',
    '  method 3-24 "void M() / {" }',
    '    if 5-9 "if (a && / b) / {" }',
    '    else 10-13 "else if (c) / {" } after 5',
    '    else 15-18 "else / {" } after 10, 14',
  ]);
});

void test("loops, a labelled one from its label", async () => {
  const code = `class C
{
    void M()
    {
        for (int i = 0; i < 1; i++)
        {
            go();
        }
        foreach (var a in b)
        {
            go();
        }
        while (a)
        {
            go();
        }
        do
        {
            go();
        } while (a);
        one: for (;;) {
            go();
        }
        two:
        foreach (var a in b) {
            go();
        }
        three: while (a) {
            go();
        }
        four: do {
            go();
        } while (a);
        foreach (var a in b)
            go();
    }
}`.split("\n");
  assert.deepEqual(await details(code), [
    'class 1-37 "class C / {" }',
    '  method 3-36 "void M() / {" }',
    '    loop 5-8 "for (int i = 0; i < 1; i++) / {" }',
    '    loop 9-12 "foreach (var a in b) / {" }',
    '    loop 13-16 "while (a) / {" }',
    '    loop 17-20 "do / {" }',
    '    loop 21-23 "one: for (;;) {" }',
    '    loop 24-27 "two: / foreach (var a in b) {" }',
    '    loop 28-30 "three: while (a) {" }',
    '    loop 31-33 "four: do {" }',
  ]);
});

void test("try, with filters", async () => {
  const code = `class C
{
    void M()
    {
        try
        {
            go();
        }
        catch (E e) when (e.F)
        {
            go();
        }
        catch
        {
            go();
        }
        finally
        {
            go();
        }
    }
}`.split("\n");
  assert.deepEqual(await details(code), [
    'class 1-22 "class C / {" }',
    '  method 3-21 "void M() / {" }',
    '    try 5-8 "try / {" }',
    '    catch 9-12 "catch (E e) when (e.F) / {" }',
    '    catch 13-16 "catch / {" }',
    '    finally 17-20 "finally / {" }',
  ]);
});

void test("switch statements and expressions", async () => {
  const code = `class C
{
    void M()
    {
        switch (a)
        {
            case 1:
            case 2: // why
                go();
                break;
            case int b when b > 1:
            {
                go();
            }
            case 4:
                {
                    go();
                }
                break;
            case 5: go(); break;
            default:
                go();
                break;
        }
        var c = (a, b) switch
        {
            (1, _) => 1,
            { D: 1 } when e =>
                // why
                go(
                    1),
            _ => throw new E(
                1),
        };
    }
}`.split("\n");
  assert.deepEqual(await details(code), [
    'class 1-36 "class C / {" }',
    '  method 3-35 "void M() / {" }',
    '    switch 5-24 "switch (a) / {" }',
    '      case 8-10 "case 2:"',
    '      case 11-14 "case int b when b > 1: / {" }',
    '      case 15-19 "case 4:"',
    '        scope 16-18 "{" }',
    '      case 21-23 "default:"',
    '    switch 25-34 "(a, b) switch / {" }',
    '      case 28-31 "{ D: 1 } when e =>"',
    '      case 32-33 "_ =>"',
  ]);
});

void test("statements with a head, and braces alone", async () => {
  const code = `class C
{
    void M()
    {
        using (a)
        {
            go();
        }
        using (a)
        using (b)
        {
            go();
        }
        using (a)
        using (b)
        using (c)
        {
            go();
        }
        lock (a)
        {
            go();
        }
        unsafe
        {
            fixed (int* p = a)
            {
                go();
            }
        }
        checked
        {
            go();
        }
        label:
        {
            go();
        }
        {
            go();
        }
        {}
        using var d = e;
    }
}`.split("\n");
  assert.deepEqual(await details(code), [
    'class 1-45 "class C / {" }',
    '  method 3-44 "void M() / {" }',
    '    block 5-8 "using (a) / {" }',
    '    block 9-13 "using (a) / using (b) / {" }',
    '    block 14-19 "using (a) / using (b) / using (c) / {" }',
    '    block 20-23 "lock (a) / {" }',
    '    block 24-30 "unsafe / {" }',
    '      block 26-29 "fixed (int* p = a) / {" }',
    '    block 31-34 "checked / {" }',
    '    block 35-38 "label: / {" }',
    '    scope 39-41 "{" }',
  ]);
});

void test("statements of a file with no class", async () => {
  const code = `if (a)
{
    go();
}
{
    go();
}
void F()
{
    go();
}`.split("\n");
  assert.deepEqual(await details(code), [
    'if 1-4 "if (a) / {" }',
    'scope 5-7 "{" }',
    'function 8-11 "void F() / {" }',
  ]);
});

void test("types and namespaces", async () => {
  const code = `namespace A.B
{
    [C]
    public partial class D<T> : E
        where T : class
    {
        int a;
    }
    struct F
    {
        int a;
    }
    interface G
    {
        void H();
    }
    enum I
    {
        J,
    }
    public record K(int A)
    {
        int b;
    }
    record struct L(int A);
    static class M
    {
        extension(string s)
        {
            int N() => 1;
        }
    }
}`.split("\n");
  assert.deepEqual(await details(code), [
    'namespace 1-33 "namespace A.B / {" }',
    '  class 4-8 "public partial class D<T> : E / where T : class / {" }',
    '  class 9-12 "struct F / {" }',
    '  class 13-16 "interface G / {" }',
    '  class 17-20 "enum I / {" }',
    '  class 21-24 "public record K(int A) / {" }',
    '  class 26-32 "static class M / {" }',
    '    class 28-31 "extension(string s) / {" }',
  ]);
});

void test("a namespace of the whole file", async () => {
  const code = `namespace A;
class B
{
    int a;
}`.split("\n");
  assert.deepEqual(await details(code), ['class 2-5 "class B / {" }']);
});

void test("objects and arrays", async () => {
  const code = `class C
{
    void M()
    {
        var a = new A
        {
            B = { 1, 2 },
            C =
            {
                1,
            },
        };
        A b = new()
        {
            B = 1,
        };
        var c = new
        {
            D = 1,
        };
        var d = e with
        {
            F = 1,
        };
        int[] f =
        [
            1,
        ];
        var g = new[]
        {
            1,
        };
        var h = new int[]
        {
            1,
        };
        Span<int> i = stackalloc int[]
        {
            1,
        };
        Span<int> j = stackalloc[]
        {
            1,
        };
    }
}`.split("\n");
  assert.deepEqual(await details(code), [
    'class 1-46 "class C / {" }',
    '  method 3-45 "void M() / {" }',
    '    object 6-12 "{" }',
    '      object 9-11 "{" }',
    '    object 14-16 "{" }',
    '    object 17-20 "new / {" }',
    '    object 21-24 "e with / {" }',
    '    array 26-28 "[" ]',
    '    array 30-32 "{" }',
    '    array 34-36 "{" }',
    '    array 38-40 "{" }',
    '    array 42-44 "{" }',
  ]);
});

void test("directives", async () => {
  const code = `#region usings
using A;
#endregion
class C
{
#if NET && !OLD
    void M()
    {
        #region in a method
        go();
#if B
        go();
#endif
        #endregion
    }
#elif OLD
    void M() { }
#elif OLDER
    void M() { }
#else
    void M()
    {
    }
#endif
}`.split("\n");
  assert.deepEqual(await details(code), [
    'namespace 1-3 "#region usings" #endregion',
    'class 4-25 "class C / {" }',
    '  if 6-16 "#if NET && !OLD" #elif',
    '    method 7-15 "void M() / {" }',
    '      namespace 9-14 "#region in a method" #endregion',
    '        if 11-13 "#if B" #endif',
    '  else 16-18 "#elif OLD" #elif after 6',
    '  else 18-20 "#elif OLDER" #else after 16',
    '  else 20-24 "#else" #endif after 18',
  ]);
});

void test("an else beside a directive does not know all it follows", async () => {
  const code = `class C
{
    void M()
    {
        if (a)
        {
            go();
        }
#if B
        else if (b)
        {
            go();
        }
#endif
        else
        {
            go();
        }
        if (a)
        {
            go();
        }
#if B
        else
        {
            go();
        }
#endif
    }
}`.split("\n");
  assert.deepEqual(await details(code), [
    'class 1-30 "class C / {" }',
    '  method 3-29 "void M() / {" }',
    '    if 5-8 "if (a) / {" }',
    '    if 9-14 "#if B" #endif',
    '      else 10-13 "else if (b) / {" } after ?',
    '    else 15-18 "else / {" } after ?',
    '    if 19-22 "if (a) / {" }',
    '    if 23-28 "#if B" #endif',
    '      else 24-27 "else / {" } after ?',
  ]);
});

void test("braces in strings and comments", async () => {
  const code = `class C
{
    string a = @"{ ""
        if (a) {
    ";
    string b = $"{c} {{ {d switch { _ => 1 }}";
    string e = """
        {
        """;
    // {
    char f = '{';
    void M()
    {
        go();
    }
}`.split("\n");
  assert.deepEqual(await details(code), [
    'class 1-16 "class C / {" }',
    '  method 12-15 "void M() / {" }',
  ]);
});

void test("a lambda whose body lost its semicolon is no list", async () => {
  const code = `class A
{
    B b = () =>
    {
        go();
    };
}`;
  assert.equal(await outline("csharp", code), "class 1-7\n  function 3-6");
  assert.equal(await outline("csharp", code.replace("go();", "go()")), null);
});

void test("directives among attributes", async () => {
  const code = `class A
{
#if NET
    [B]
#else
    [C]
#endif
    int d;
#if E
    int f;
#endif
}`.split("\n");
  assert.deepEqual(await details(code), [
    'class 1-12 "class A / {" }',
    '  if 3-5 "#if NET" #else',
    '  else 5-7 "#else" #endif after 3',
    '  if 9-11 "#if E" #endif',
  ]);
});

void test("directives with nothing between them are no block", async () => {
  const code = ["#region A", "#endregion", "class B {", "#if C", "#endif", "  int d;", "}"];
  assert.deepEqual(await details(code), ['class 3-7 "class B {" }']);
});

void test("an else belongs to the nearest if, also where the one around that has no braces", async () => {
  const code = `class A {
  void f() {
    if (a)
      if (b) {
        go();
      } else {
        go();
      }
  }
}`.split("\n");
  assert.deepEqual(await details(code), [
    'class 1-10 "class A {" }',
    '  method 2-9 "void f() {" }',
    '    if 4-6 "if (b) {" }',
    '    else 6-8 "else {" } after 4',
  ]);
});

testDamagedCode([
  {
    file: "Harbour.cs",
    language: "csharp",
    damages: [
      ...PUNCTUATION,
      ["arrow", /=>/g, cut],
      ["semicolon", /;/g, cut],
      ["directive", /^ *#(?!el).*$/gm, cut],
      // Without its `#else`, the branch before it rightly goes on to the next directive.
      ...parsesAsOther([["#elif or #else", /^ *#el.*$/gm, cut]]),
      ["misspelt directive", /#\w+/g, (word) => word.slice(0, -1)],
      // Without the word the braces are rightly braces alone.
      ["misspelt try", /\btry\b/g, () => "tr"],
      ...keywords(
        "if|for|foreach|in|while|switch|case|when|catch|using|lock|fixed|class|enum|record|interface|namespace|new|return|get|set|public|async",
      ),
      ...misspelt("else|do|finally|unsafe"),
      // Braces alone are right without the word before them. `if (a) { … } if (b) { … }` is two
      // statements, and `defaul:` a label, so the case above goes on.
      ...parsesAsOther([...missing("else|do|finally|unsafe"), ...keywords("default")]),
    ],
  },
]);

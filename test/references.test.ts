import { test } from "node:test";
import assert from "node:assert/strict";

import { languageFor } from "@purr/highlight";
import { createEngine } from "../src/highlight/engine.ts";
import { testGrammarsDir } from "./helpers/grammarsDir.ts";

const engine = createEngine({ grammarsDir: testGrammarsDir() });

/** Every name `text` calls, as `referencesIn` marks them. */
const calledIn = async (path: string, text: string): Promise<string[]> => {
  const found = await engine.resolve(text, languageFor(path), 1, 0, {
    referencesIn: { from: 1, to: text.split("\n").length },
  });
  assert.ok(found?.references, `${path} is parsed`);
  return found.references.filter((r) => r.called).map((r) => r.resolved.identifier);
};

const CALLS: readonly { path: string; text: string; called: readonly string[] }[] = [
  {
    path: "a.ts",
    text: "(obj.run)(arg);\n(go)();\n(obj.fly as any)!();\nnew ns.Clock();\nnew ns.Box<Item>();\nobj.gen<Item>(1);\nobj?.opt();\nobj.field;\n",
    called: ["run", "go", "fly", "Clock", "Box", "gen", "opt"],
  },
  {
    path: "a.tsx",
    text: "const x = <ns.Panel a={go()}><div/></ns.Panel>;\n",
    called: ["Panel", "go"],
  },
  { path: "a.py", text: "(obj.run)(arg)\nobj.go(1)\nClock()\n", called: ["run", "go", "Clock"] },
  {
    path: "a.go",
    text: "package a\nfunc m() {\n (obj.Run)()\n Gen[Item](1)\n Two[Item, Other](1)\n pkg.Gen2[Item](1)\n go serve()\n _ = []byte(text)\n}\n",
    called: ["Run", "Gen", "Two", "Gen2", "serve"],
  },
  {
    path: "a.rs",
    text: "fn m() {\n (obj.run)();\n obj.gen::<Item>(1);\n make::<Item>();\n a::b::deep();\n Vec::<Item>::fresh();\n}\n",
    called: ["run", "gen", "make", "deep", "fresh"],
  },
  {
    path: "A.java",
    text: "class A { void m() {\n new a.b.Clock();\n new Box<Item>();\n new a.Crate<Item>();\n obj.<Item>gen(1);\n (obj).run();\n} }\n",
    called: ["Clock", "Box", "Crate", "gen", "run"],
  },
  {
    path: "a.cpp",
    text: "void m() {\n obj.gen<Item>(1);\n make<Item>(1);\n ns::deep<Item>(1);\n ns::a::far(1);\n (obj.run)();\n new ns::Box<Item>();\n p->arrow();\n}\n",
    called: ["gen", "make", "deep", "far", "run", "Box", "arrow"],
  },
  {
    path: "a.cs",
    text: "class A { void M() {\n obj.Gen<Item>(1);\n Make<Item>(1);\n new Ns.Clock();\n new Ns.Box<Item>();\n (obj.Run)();\n} }\n",
    called: ["Gen", "Make", "Clock", "Box", "Run"],
  },
  {
    path: "a.php",
    text: "<?php\n$o->run();\n(go)();\nnew \\Ns\\Clock();\nNs\\deep();\n",
    called: ["run", "go", "Clock", "deep"],
  },
  {
    path: "a.kt",
    text: "fun m() {\n (obj.go)()\n obj.gen<Item>(1)\n Clock()\n}\n",
    called: ["go", "gen", "Clock"],
  },
  {
    path: "a.swift",
    text: "func m() {\n obj.run()\n Box<Item>(1)\n go()\n}\n",
    called: ["run", "Box", "go"],
  },
  {
    path: "a.blood",
    text: "fn main() {\n  app.sanitize(input)\n  go(1)\n  make<u64>(2)\n}\n",
    called: ["sanitize", "go", "make"],
  },
];

for (const { path, text, called } of CALLS) {
  void test(`what a call calls is known by its name in ${path}, and nothing around it is`, async () => {
    assert.deepEqual(await calledIn(path, text), called);
  });
}

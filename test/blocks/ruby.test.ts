import { test } from "node:test";
import assert from "node:assert/strict";

import {
  cut,
  keywords,
  parsesAsOther,
  PUNCTUATION,
  testDamagedCode,
} from "../helpers/blockDamage.ts";
import { blocksOf, detailsOf, outline } from "../helpers/blocks.ts";

const details = async (code: string[]): Promise<string[]> =>
  detailsOf(await blocksOf("ruby", code), code);

void test("methods, and the clauses that follow their code", async () => {
  const code = `class A
  def go(a,
         b = 1)
    x
  rescue A, B => e
    y
  # why
  rescue C
    z
  else
    w
  ensure
    v
  end
  private def self.q
    x
  end
  def one = 1
  def many =
    foo(
      1
    )
  def empty(a)
  end
  def end
    3
  end
end`.split("\n");
  assert.deepEqual(await details(code), [
    'class 1-28 "class A" end',
    '  method 2-14 "def go(a, / b = 1)" end',
    '    catch 5-8 "rescue A, B => e" rescue',
    '    catch 8-10 "rescue C" else',
    '    else 10-12 "else" ensure after ?',
    '    finally 12-13 "ensure"',
    '  method 15-17 "def self.q" end',
    '  method 19-22 "def many ="',
    '  method 25-27 "def end" end',
  ]);
});

void test("begin, alone and with its clauses", async () => {
  const code = `begin
  a
rescue A
  # nothing
rescue B then b
rescue C
  c
ensure
  f
end
begin
  a
rescue
  b
# last
end
begin
  a
rescue
  b
else
  c
end
@a ||= begin
  b
end
begin
  a
end while b
begin
  a
end until b
BEGIN {
  a
}`.split("\n");
  assert.deepEqual(await details(code), [
    'try 1-3 "begin" rescue',
    'catch 5-6 "rescue B" rescue',
    'catch 6-8 "rescue C" ensure',
    'finally 8-10 "ensure" end',
    'try 11-13 "begin" rescue',
    'catch 13-16 "rescue" end',
    'try 17-19 "begin" rescue',
    'catch 19-21 "rescue" else',
    'else 21-23 "else" end after ?',
    'block 24-26 "begin" end',
    'loop 27-29 "begin" end',
    'loop 30-32 "begin" end',
    'block 33-35 "BEGIN {" }',
  ]);
});

void test("if, unless and their branches", async () => {
  const code = `if a &&
   b
  go
elsif c
  go
elsif d
  go
else
  go
end
if a
  go
elsif b
  # nothing
elsif c
  go
end
if a
  go
elsif b
  go
else
end
x = if a
  1
else
  2
end
unless a
  go
else
  go
end
unless a then go end
go if a
go unless a
a ? b : c`.split("\n");
  assert.deepEqual(await details(code), [
    'if 1-4 "if a && / b" elsif',
    'else 4-6 "elsif c" elsif after 1',
    'else 6-8 "elsif d" else after 4',
    'else 8-10 "else" end after 6',
    'if 11-13 "if a" elsif',
    'else 13-15 "elsif b" elsif after 11',
    'else 15-17 "elsif c" end after 13',
    'if 18-20 "if a" elsif',
    'else 20-22 "elsif b" else after 18',
    'if 24-26 "if a" else',
    'else 26-28 "else" end after 24',
    'if 29-31 "unless a" else',
    'else 31-33 "else" end after 29',
  ]);
});

void test("a branch with nothing in it is still one of those before the next", async () => {
  const code = `if a
  go
elsif b
  # nothing
elsif c
  # nothing
  # more
else
  go
end
if a
  go
elsif b
  # nothing
end
if a
  # nothing
else
  go
end
if a
  go
elsif b
elsif c
else
  go
end`.split("\n");
  assert.deepEqual(await details(code), [
    'if 1-3 "if a" elsif',
    'else 3-5 "elsif b" elsif after 1',
    'else 5-8 "elsif c" else after 3',
    'else 8-10 "else" end after 5',
    'if 11-13 "if a" elsif',
    'if 16-18 "if a" else',
    'else 18-20 "else" end after 16',
    'if 21-23 "if a" elsif',
    'else 23-24 "elsif b" elsif after 21',
    'else 24-25 "elsif c" else after 23',
    'else 25-27 "else" end after 24',
  ]);
});

void test("loops", async () => {
  const code = `while a do
  go
end
until a
  go
end
for a, b in c do
  go
end
loop do
  go
end
loop {
  go
}
while a
end
go while a`.split("\n");
  assert.deepEqual(await details(code), [
    'loop 1-3 "while a" end',
    'loop 4-6 "until a" end',
    'loop 7-9 "for a, b in c" end',
    'loop 10-12 "loop do" end',
    'loop 13-15 "loop {" }',
  ]);
});

void test("case with when and with in", async () => {
  const code = `case a
when 1,
     2
  go
when 3 then go
when 4
  # nothing
else
  go
end
case
when a
  go
end
case a
in {b: 1} if c
  go
in [1, d]
  go
else
  go
end`.split("\n");
  assert.deepEqual(await details(code), [
    'switch 1-10 "case a" end',
    '  case 2-4 "when 1, / 2"',
    '  case 8-9 "else"',
    'switch 11-14 "case" end',
    '  case 12-13 "when a"',
    'switch 15-22 "case a" end',
    '  case 16-17 "in {b: 1} if c"',
    '  case 18-19 "in [1, d]"',
    '  case 20-21 "else"',
  ]);
});

void test("blocks and lambdas, from the name of what is called", async () => {
  const code = `a.each do |b, c|
  go
rescue
  stop
end
create(
  a,
  b
).then(
  c
) { |d|
  go
}
a = ->(b) do
  go
end
go ->(b) {
  go
}
a.each do |b|
end
a.each { |b| go }
super do
  go
end`.split("\n");
  assert.deepEqual(await details(code), [
    'callback 1-5 "each do |b, c|" end',
    '  catch 3-4 "rescue"',
    'callback 9-13 "then( / c / ) { |d|" }',
    'function 14-16 "a = ->(b) do" end',
    'callback 17-19 "->(b) {" }',
    'callback 23-25 "super do" end',
  ]);
});

void test("types, modules and test groups", async () => {
  const code = `module A
  class B < C
    class << self
      attr_reader :a
    end
  end
  class Error < B; end
  class Empty
  end
end
D = Struct.new(:a) do
  go
end
E = Module.new do
  go
end
describe "a", :b do
  context "c" do
    it "d" do
      go
    end
  end
end
RSpec.describe D do
  go
end
describe do
  go
end`.split("\n");
  assert.deepEqual(await details(code), [
    'namespace 1-10 "module A" end',
    '  class 2-6 "class B < C" end',
    '    class 3-5 "class << self" end',
    'class 11-13 "Struct.new(:a) do" end',
    'namespace 14-16 "Module.new do" end',
    'namespace 17-23 "describe "a", :b do" end',
    '  namespace 18-22 "context "c" do" end',
    '    callback 19-21 "it "d" do" end',
    'namespace 24-26 "describe D do" end',
    'callback 27-29 "describe do" end',
  ]);
});

void test("hashes and arrays", async () => {
  const code = `a = {
  b: [
    1,
  ],
}
c = %w[
  d
]
e = %i[
  f
]
g(h: 1,
  i: 2)`.split("\n");
  assert.deepEqual(await details(code), [
    'object 1-5 "{" }',
    '  array 2-4 "[" ]',
    'array 6-8 "%w[" ]',
    'array 9-11 "%i[" ]',
  ]);
});

void test("a heredoc is part of the block it ends, and no word in it counts", async () => {
  const code = `a <<~X, 1 do |b|
  if c
  end
X
  go
end
case a
when 1
  go <<~X
    end
  X
when 2
  go(<<~X, <<~Y)
    a #{b}
  X
    c
  Y
  # why
end`.split("\n");
  assert.deepEqual(await details(code), [
    'callback 1-6 "a <<~X, 1 do |b|" end',
    'switch 7-19 "case a" end',
    '  case 8-11 "when 1"',
    '  case 12-17 "when 2"',
  ]);
});

void test("a word of a block that was read as a name leaves the file without blocks", async () => {
  const around = (line: string): string => `def a\n  ${line}\n    go\n  end\nend`;
  assert.equal(await outline("ruby", around("if b")), "method 1-5\n  if 2-4");
  for (const line of ["", "i b", "whil b", "begi", "a.each d"])
    assert.equal(await outline("ruby", around(line)), null, line);
  for (const code of ["def a\n  b.end\n  c&.class\nend", "def a(end:, if: 1)\n  go(end: 1)\nend"])
    assert.match((await outline("ruby", code))!, /^method 1-/, code);
});

testDamagedCode([
  {
    file: "Harbour.rb",
    language: "ruby",
    damages: [
      ...PUNCTUATION,
      ["bar", /\|/g, cut],
      ...keywords("def|class|module|do|if|unless|while|until|for|case|begin|end"),
      // Without one of these, the branch before it goes on.
      ...parsesAsOther(keywords("elsif|else|when|in|rescue|ensure")),
      ["doubled word", /\b(?:def|do|if|while|case|begin|end|else)\b/g, (word) => `${word} ${word}`],
    ],
  },
]);

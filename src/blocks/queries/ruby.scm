; The captures are in docs/language-support.md. A body with no statement in it has no node.

(method "def" @open name: (_) @name body: (_) @body "end" @close) @block.method
(singleton_method "def" @open name: (_) @name body: (_) @body "end" @close) @block.method
; `def a = …`
(method name: (_) @name "=" @open body: (_) @body) @block.method
(singleton_method name: (_) @name "=" @open body: (_) @body) @block.method

(class "class" @open body: (_) @body "end" @close) @block.class
(singleton_class "class" @open body: (_) @body "end" @close) @block.class
(module "module" @open body: (_) @body "end" @close) @block.namespace

; A block starts at the name of what is called: of `create(…) do` over several lines, the last says
; only `) do`.
(do_block "do" @open body: (_) @body "end" @close) @block.callback
(block "{" @open body: (_) @body "}" @close) @block.callback
(call method: (_) @block.callback block: (do_block "do" @open body: (_) @body "end" @close))
(call method: (_) @block.callback block: (block "{" @open body: (_) @body "}" @close))
(lambda body: (do_block "do" @open body: (_) @body "end" @close)) @block.callback
(lambda body: (block "{" @open body: (_) @body "}" @close)) @block.callback
; A lambda bound to a name starts at the name.
(assignment
  left: (_) @name
  right: (lambda body: (do_block "do" @open body: (_) @body "end" @close))) @block.function
(assignment
  left: (_) @name
  right: (lambda body: (block "{" @open body: (_) @body "}" @close))) @block.function
((call !receiver method: (identifier) @block.loop @_loop
  block: (do_block "do" @open body: (_) @body "end" @close))
  (#eq? @_loop "loop"))
((call !receiver method: (identifier) @block.loop @_loop
  block: (block "{" @open body: (_) @body "}" @close))
  (#eq? @_loop "loop"))
; What a test suite is given: `describe "…" do`.
((call method: (identifier) @block.namespace @_suite
  arguments: (argument_list . (_))
  block: (do_block "do" @open body: (_) @body "end" @close))
  (#any-of? @_suite "describe" "context"))
((call
  receiver: (constant) @_type method: (identifier) @_new
  block: (do_block "do" @open body: (_) @body "end" @close)) @block.class
  (#any-of? @_type "Class" "Struct" "Data")
  (#any-of? @_new "new" "define"))
((call
  receiver: (constant) @_type method: (identifier) @_new
  block: (do_block "do" @open body: (_) @body "end" @close)) @block.namespace
  (#eq? @_type "Module")
  (#eq? @_new "new"))

; Each branch of an `if` is inside the one before it, and the `end` is the last one's. That one has a
; @head, without which it would be shown where its `end` is missing.
(if alternative: (elsif) @else.first "end" @else.end)
(if "if" @open consequence: (_) @body "end" @close) @block.if
(if "if" @open consequence: (_) @body alternative: (elsif "elsif" @close)) @block.if
(if "if" @open consequence: (_) @body alternative: (else "else" @close)) @block.if
(unless "unless" @open consequence: (_) @body "end" @close) @block.if
(unless "unless" @open consequence: (_) @body alternative: (else "else" @close)) @block.if
(if
  alternative: (elsif "elsif" @open consequence: (_) @body !alternative) @block.else
  "end" @close) @else.in
(if
  alternative: (elsif
    "elsif" @open consequence: (_) @body alternative: (elsif "elsif" @close)) @block.else) @else.in
(if
  alternative: (elsif
    "elsif" @open consequence: (_) @body alternative: (else "else" @close)) @block.else) @else.in
(elsif
  alternative: (elsif
    "elsif" @open condition: (_) @head consequence: (_) @body !alternative) @block.else) @else.in
(elsif
  alternative: (elsif
    "elsif" @open consequence: (_) @body alternative: (elsif "elsif" @close)) @block.else) @else.in
(elsif
  alternative: (elsif
    "elsif" @open consequence: (_) @body alternative: (else "else" @close)) @block.else) @else.in
(elsif alternative: (else "else" @open @head . (_)) @block.else @body) @else.in
(if alternative: (else "else" @open . (_)) @block.else @body "end" @close) @else.in
(unless alternative: (else "else" @open . (_)) @block.else @body "end" @close) @else.in

; A branch with nothing in it, or only a comment, is still one of those before the next.
(if "if" @open condition: (_) @head !consequence alternative: (elsif "elsif" @close)) @block.if @body
(if "if" @open condition: (_) @head !consequence alternative: (else "else" @close)) @block.if @body
(unless
  "unless" @open condition: (_) @head !consequence alternative: (else "else" @close)) @block.if @body
(if
  alternative: (elsif
    "elsif" @open condition: (_) @head !consequence
    alternative: (elsif "elsif" @close)) @block.else @body) @else.in
(if
  alternative: (elsif
    "elsif" @open condition: (_) @head !consequence
    alternative: (else "else" @close)) @block.else @body) @else.in
(elsif
  alternative: (elsif
    "elsif" @open condition: (_) @head !consequence
    alternative: (elsif "elsif" @close)) @block.else @body) @else.in
(elsif
  alternative: (elsif
    "elsif" @open condition: (_) @head !consequence
    alternative: (else "else" @close)) @block.else @body) @else.in

(while "while" @open body: (do . (_) "end" @close) @body) @block.loop
(until "until" @open body: (do . (_) "end" @close) @body) @block.loop
(for "for" @open body: (do . (_) "end" @close) @body) @block.loop

(case "case" @open "end" @close) @block.switch @body
(case "case" @open value: (_) @head "end" @close) @block.switch @body
(case_match "case" @open value: (_) @head "end" @close) @block.switch @body
(when "when" @open body: (then . (_)) @body) @block.case
(in_clause "in" @open body: (then . (_)) @body) @block.case
(case (else "else" @open . (_)) @block.case @body)
(case_match (else "else" @open . (_)) @block.case @body)

(begin "begin" @open . (_) "end" @close) @block.block @body
(begin "begin" @open (ensure "ensure" @close)) @block.try @body
(begin "begin" @open (rescue "rescue" @close)) @block.try @body
(while_modifier body: (begin "begin" @open "end" @close) @body) @block.loop
(until_modifier body: (begin "begin" @open "end" @close) @body) @block.loop
(begin_block "{" @open . (_) "}" @close) @block.block @body
(end_block "{" @open . (_) "}" @close) @block.block @body

; These can also follow the code of a method or a `do`, whose `end` is then not theirs.
(_
  (rescue "rescue" @open body: (then . (_)) @body) @block.catch
  . (comment)* . (rescue "rescue" @close))
(_
  (rescue "rescue" @open body: (then . (_)) @body) @block.catch
  . (comment)* . (else "else" @close))
(_
  (rescue "rescue" @open body: (then . (_)) @body) @block.catch
  . (comment)* . (ensure "ensure" @close))
(begin (rescue "rescue" @open body: (then . (_)) @body) @block.catch . (comment)* . "end" @close)
(body_statement (rescue "rescue" @open body: (then . (_)) @body) @block.catch .)
(_ (rescue) . (comment)* . (else "else" @open . (_)) @block.else @body)
(_
  (rescue) . (comment)* . (else "else" @open . (_)) @block.else @body
  . (comment)* . (ensure "ensure" @close))
(begin (rescue) (else "else" @open . (_)) @block.else @body . (comment)* . "end" @close)
(ensure "ensure" @open . (_)) @block.finally @body
(begin (ensure "ensure" @open . (_)) @block.finally @body . (comment)* . "end" @close)

(hash) @block.object @body
(array) @block.array @body
(string_array "%w(" @open . (_) ")" @close) @block.array @body
(symbol_array "%i(" @open . (_) ")" @close) @block.array @body

; Words of a block that were read as names: an opening one is gone or misspelt, and the `end` of its
; block is then that of another. Methods can have these names.
([
  (program (identifier) @misread)
  (body_statement (identifier) @misread)
  (block_body (identifier) @misread)
  (then (identifier) @misread)
  (else (identifier) @misread)
  (ensure (identifier) @misread)
  (begin (identifier) @misread)
  (do (identifier) @misread)
  (parenthesized_statements (identifier) @misread)
  (argument_list (identifier) @misread)
  (array (identifier) @misread)
  (binary (identifier) @misread)
  (unary (identifier) @misread)
  (conditional (identifier) @misread)
  (range (identifier) @misread)
  (if_modifier (identifier) @misread)
  (unless_modifier (identifier) @misread)
  (while_modifier (identifier) @misread)
  (until_modifier (identifier) @misread)
  (rescue_modifier (identifier) @misread)
  (interpolation (identifier) @misread)
  (assignment right: (identifier) @misread)
  (operator_assignment right: (identifier) @misread)
  (call receiver: (identifier) @misread)
  (call !receiver method: (identifier) @misread)
]
  (#any-of? @misread
    "end" "do" "then" "if" "unless" "while" "until" "for" "case" "when" "def" "class" "module"
    "begin" "rescue" "ensure" "elsif" "else"))

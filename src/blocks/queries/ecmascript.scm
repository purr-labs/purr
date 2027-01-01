; What JavaScript and TypeScript share. The captures are in docs/language-support.md.

(arrow_function "=>" @open body: (_) @body) @block.callback
(function_expression body: (_) @body) @block.callback
(generator_function body: (_) @body) @block.callback

(function_expression name: (_) @name body: (_) @body) @block.function
(generator_function name: (_) @name body: (_) @body) @block.function
(function_declaration name: (_) @name body: (_) @body) @block.function
(generator_function_declaration name: (_) @name body: (_) @body) @block.function
(class_body (method_definition name: (_) @name body: (_) @body) @block.method)
; `if (a) { … }` reads as a method where an error turned the braces around it into an object.
((object (method_definition name: (_) @name body: (_) @body) @block.method)
  (#not-any-of? @name "if" "while" "switch" "with"))

; A function bound to a name starts at the name, or at `const` for the first one declared.
(variable_declarator
  name: (identifier) @name
  value: [
    (arrow_function "=>" @open body: (_) @body)
    (function_expression body: (_) @body)
    (generator_function body: (_) @body)
  ]) @block.function
(lexical_declaration
  .
  (variable_declarator
    name: (identifier) @name
    value: [
      (arrow_function "=>" @open body: (_) @body)
      (function_expression body: (_) @body)
      (generator_function body: (_) @body)
    ])) @block.function
(variable_declaration
  .
  (variable_declarator
    name: (identifier) @name
    value: [
      (arrow_function "=>" @open body: (_) @body)
      (function_expression body: (_) @body)
      (generator_function body: (_) @body)
    ])) @block.function
(assignment_expression
  left: (_) @name
  right: [
    (arrow_function "=>" @open body: (_) @body)
    (function_expression body: (_) @body)
    (generator_function body: (_) @body)
  ]) @block.function
(pair
  key: (_) @name
  value: [
    (arrow_function "=>" @open body: (_) @body)
    (function_expression body: (_) @body)
    (generator_function body: (_) @body)
  ]) @block.method

; A branch without braces is no block, but an `else` further on is the alternative to it too.
(if_statement consequence: (_) @body) @block.if
(if_statement
  alternative: (else_clause (statement_block) @body) @block.else) @else.in
(if_statement
  alternative: (else_clause (if_statement consequence: (_) @body)) @block.else) @else.in

(for_statement body: (statement_block) @body) @block.loop
(for_in_statement body: (statement_block) @body) @block.loop
(while_statement body: (statement_block) @body) @block.loop
(do_statement body: (statement_block) @body) @block.loop
; A labelled one starts at its label.
(labeled_statement body: (for_statement body: (statement_block) @body)) @block.loop
(labeled_statement body: (for_in_statement body: (statement_block) @body)) @block.loop
(labeled_statement body: (while_statement body: (statement_block) @body)) @block.loop
(labeled_statement body: (do_statement body: (statement_block) @body)) @block.loop

(try_statement body: (statement_block) @body) @block.try
(catch_clause body: (statement_block) @body) @block.catch
(finally_clause body: (statement_block) @body) @block.finally

(switch_statement body: (switch_body) @body) @block.switch
; The first ends with its last statement, the second with the braces that are all of it.
(switch_case ":" @open body: (_)) @block.case @body
(switch_default ":" @open body: (_)) @block.case @body
(switch_case
  ":" . (comment)* . (statement_block "{" @open "}" @close) .) @block.case @body
(switch_default
  ":" . (comment)* . (statement_block "{" @open "}" @close) .) @block.case @body

(labeled_statement body: (statement_block) @body) @block.block
(with_statement body: (statement_block) @body) @block.block
(class_static_block body: (statement_block) @body) @block.block
; Braces that are a statement: those of an `if` or a function are not children of these.
(program (statement_block) @block.scope @body)
(statement_block (statement_block) @block.scope @body)
(switch_case (statement_block) @block.scope @body)
(switch_default (statement_block) @block.scope @body)

(class_declaration body: (class_body) @body) @block.class
(class body: (class_body) @body) @block.class

(object) @block.object @body
(array) @block.array @body

; What a test suite is given: `describe("…", () => { … })`. It can be in
; parentheses. These come after the functions, to win over them. The lists are flat: with one inside
; another, some of the functions are not matched.
((call_expression
  function: (identifier) @_suite
  arguments: (arguments
    [
      (arrow_function "=>" @open body: (_) @body) @block.namespace
      (function_expression body: (_) @body) @block.namespace
      (generator_function body: (_) @body) @block.namespace
      (parenthesized_expression (arrow_function "=>" @open body: (_) @body) @block.namespace)
      (parenthesized_expression (function_expression body: (_) @body) @block.namespace)
      (parenthesized_expression (generator_function body: (_) @body) @block.namespace)
    ]))
  (#any-of? @_suite "describe" "suite"))
; `describe.only(…)`, `describe.concurrent.only(…)`
((call_expression
  function: (member_expression
    object: [
      (identifier) @_suite
      (member_expression object: (identifier) @_suite property: (_) @_mode)
    ]
    property: (_) @_mode)
  arguments: (arguments
    [
      (arrow_function "=>" @open body: (_) @body) @block.namespace
      (function_expression body: (_) @body) @block.namespace
      (generator_function body: (_) @body) @block.namespace
      (parenthesized_expression (arrow_function "=>" @open body: (_) @body) @block.namespace)
      (parenthesized_expression (function_expression body: (_) @body) @block.namespace)
      (parenthesized_expression (generator_function body: (_) @body) @block.namespace)
    ]))
  (#any-of? @_suite "describe" "suite")
  (#any-of? @_mode
    "only" "skip" "todo" "concurrent" "sequential" "serial" "parallel" "shuffle" "fixme"))
; `describe.each(…)(…)`, `describe.skipIf(…)(…)`
((call_expression
  function: (call_expression
    function: (member_expression object: (identifier) @_suite property: (_) @_with))
  arguments: (arguments
    [
      (arrow_function "=>" @open body: (_) @body) @block.namespace
      (function_expression body: (_) @body) @block.namespace
      (generator_function body: (_) @body) @block.namespace
      (parenthesized_expression (arrow_function "=>" @open body: (_) @body) @block.namespace)
      (parenthesized_expression (function_expression body: (_) @body) @block.namespace)
      (parenthesized_expression (generator_function body: (_) @body) @block.namespace)
    ]))
  (#any-of? @_suite "describe" "suite")
  (#any-of? @_with "each" "for" "if" "skipIf" "runIf" "todoIf"))
; `describe.only.each(…)(…)`, `describe.concurrent.only.each(…)(…)`
((call_expression
  function: (call_expression
    function: (member_expression
      object: (member_expression
        object: [
          (identifier) @_suite
          (member_expression object: (identifier) @_suite property: (_) @_mode)
        ]
        property: (_) @_mode)
      property: (_) @_with))
  arguments: (arguments
    [
      (arrow_function "=>" @open body: (_) @body) @block.namespace
      (function_expression body: (_) @body) @block.namespace
      (generator_function body: (_) @body) @block.namespace
      (parenthesized_expression (arrow_function "=>" @open body: (_) @body) @block.namespace)
      (parenthesized_expression (function_expression body: (_) @body) @block.namespace)
      (parenthesized_expression (generator_function body: (_) @body) @block.namespace)
    ]))
  (#any-of? @_suite "describe" "suite")
  (#any-of? @_mode
    "only" "skip" "todo" "concurrent" "sequential" "serial" "parallel" "shuffle" "fixme")
  (#any-of? @_with "each" "for" "if" "skipIf" "runIf" "todoIf"))
; `test.describe(…)`
((call_expression
  function: (member_expression object: (identifier) @_test property: (_) @_suite)
  arguments: (arguments
    [
      (arrow_function "=>" @open body: (_) @body) @block.namespace
      (function_expression body: (_) @body) @block.namespace
      (generator_function body: (_) @body) @block.namespace
      (parenthesized_expression (arrow_function "=>" @open body: (_) @body) @block.namespace)
      (parenthesized_expression (function_expression body: (_) @body) @block.namespace)
      (parenthesized_expression (generator_function body: (_) @body) @block.namespace)
    ]))
  (#eq? @_test "test")
  (#any-of? @_suite "describe" "suite"))
; `test.describe.only(…)`, `test.describe.serial.only(…)`
((call_expression
  function: (member_expression
    object: [
      (member_expression object: (identifier) @_test property: (_) @_suite)
      (member_expression
        object: (member_expression object: (identifier) @_test property: (_) @_suite)
        property: (_) @_mode)
    ]
    property: (_) @_mode)
  arguments: (arguments
    [
      (arrow_function "=>" @open body: (_) @body) @block.namespace
      (function_expression body: (_) @body) @block.namespace
      (generator_function body: (_) @body) @block.namespace
      (parenthesized_expression (arrow_function "=>" @open body: (_) @body) @block.namespace)
      (parenthesized_expression (function_expression body: (_) @body) @block.namespace)
      (parenthesized_expression (generator_function body: (_) @body) @block.namespace)
    ]))
  (#eq? @_test "test")
  (#any-of? @_suite "describe" "suite")
  (#any-of? @_mode
    "only" "skip" "todo" "concurrent" "sequential" "serial" "parallel" "shuffle" "fixme"))

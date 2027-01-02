; The captures are in docs/language-support.md. Many bodies have no node of their own here: their
; braces are children of the statement. An expression after `=` is the last child, as comments can
; come before it.

(function_declaration (simple_identifier) @name (function_body) @body) @block.function
(function_declaration
  (simple_identifier) @name (function_body "=" @open (_) @body .)) @block.function
(class_body
  (function_declaration (simple_identifier) @name (function_body) @body) @block.method)
(class_body
  (function_declaration
    (simple_identifier) @name (function_body "=" @open (_) @body .)) @block.method)
(enum_class_body
  (function_declaration (simple_identifier) @name (function_body) @body) @block.method)
(enum_class_body
  (function_declaration
    (simple_identifier) @name (function_body "=" @open (_) @body .)) @block.method)
(anonymous_function (function_body) @body) @block.callback
(anonymous_function (function_body "=" @open (_) @body .)) @block.callback
(secondary_constructor "constructor" @name "{" @open "}" @close) @block.method @body

; `get() {` says little without its property, which one on a line of its own is the next sibling of.
; The second of the two starts at itself, as the lines from the property to it are the first one's.
(property_declaration
  (variable_declaration (simple_identifier) @name)
  (getter (function_body) @body)) @block.method
(property_declaration
  (variable_declaration (simple_identifier) @name)
  (getter (function_body "=" @open (_) @body .))) @block.method
(_
  (property_declaration (variable_declaration (simple_identifier) @name)) @block.method
  .
  [(line_comment) (multiline_comment)]* .
  (getter (function_body) @body))
(_
  (property_declaration (variable_declaration (simple_identifier) @name)) @block.method
  .
  [(line_comment) (multiline_comment)]* .
  (getter (function_body "=" @open (_) @body .)))
(_
  (setter)
  .
  [(line_comment) (multiline_comment)]* .
  (getter (function_body) @body) @block.method)
(_
  (setter)
  .
  [(line_comment) (multiline_comment)]* .
  (getter (function_body "=" @open (_) @body .)) @block.method)
(property_declaration (setter (function_body) @body) @block.method)
(property_declaration (setter (function_body "=" @open (_) @body .)) @block.method)
(_
  (property_declaration (variable_declaration (simple_identifier) @name)) @block.method
  .
  [(line_comment) (multiline_comment)]* .
  (setter (function_body) @body))
(_
  (property_declaration (variable_declaration (simple_identifier) @name)) @block.method
  .
  [(line_comment) (multiline_comment)]* .
  (setter (function_body "=" @open (_) @body .)))
(_
  (getter)
  .
  [(line_comment) (multiline_comment)]* .
  (setter (function_body) @body) @block.method)
(_
  (getter)
  .
  [(line_comment) (multiline_comment)]* .
  (setter (function_body "=" @open (_) @body .)) @block.method)
; After one without a body, like `private set`, it starts at the property too.
(_
  (property_declaration (variable_declaration (simple_identifier) @name)) @block.method
  .
  [(line_comment) (multiline_comment)]* .
  (setter "set" .)
  .
  [(line_comment) (multiline_comment)]* .
  (getter (function_body) @body))
(_
  (property_declaration (variable_declaration (simple_identifier) @name)) @block.method
  .
  [(line_comment) (multiline_comment)]* .
  (setter "set" .)
  .
  [(line_comment) (multiline_comment)]* .
  (getter (function_body "=" @open (_) @body .)))
(_
  (property_declaration (variable_declaration (simple_identifier) @name)) @block.method
  .
  [(line_comment) (multiline_comment)]* .
  (getter "get" .)
  .
  [(line_comment) (multiline_comment)]* .
  (setter (function_body) @body))
(_
  (property_declaration (variable_declaration (simple_identifier) @name)) @block.method
  .
  [(line_comment) (multiline_comment)]* .
  (getter "get" .)
  .
  [(line_comment) (multiline_comment)]* .
  (setter (function_body "=" @open (_) @body .)))

; Braces that are a statement are left out: after an error they can be those of any statement.
([(annotated_lambda (lambda_literal) @body @block.callback)
  (value_argument (lambda_literal) @body @block.callback)
  (function_value_parameters (lambda_literal) @body @block.callback)
  (class_parameter (lambda_literal) @body @block.callback)
  (infix_expression (lambda_literal) @body @block.callback)
  (elvis_expression (lambda_literal) @body @block.callback)
  (jump_expression (lambda_literal) @body @block.callback)
  (prefix_expression (label) . (lambda_literal) @body @block.callback)])
(lambda_literal (lambda_parameters)) @block.callback @body
; A lambda after a call's arguments starts at the name of what is called: of `Column(…) {` over
; several lines, the last says only `) {`.
(call_expression
  . (simple_identifier) @block.callback
  (call_suffix (annotated_lambda (lambda_literal) @body)))
(call_expression
  . (navigation_expression (navigation_suffix) @block.callback .)
  (call_suffix (annotated_lambda (lambda_literal) @body)))
(property_declaration
  (variable_declaration (simple_identifier) @name) (lambda_literal) @body) @block.function
(property_declaration
  (variable_declaration (simple_identifier) @name)
  (anonymous_function (function_body) @body)) @block.function
(assignment (directly_assignable_expression) @name (lambda_literal) @body) @block.function
(assignment
  (directly_assignable_expression) @name
  (anonymous_function (function_body) @body)) @block.function
; What a test suite is given: `describe("…") { … }`.
((call_expression
  . (simple_identifier) @block.namespace @_suite
  (call_suffix
    (value_arguments . (value_argument (string_literal)))
    (annotated_lambda (lambda_literal) @body)))
  (#any-of? @_suite "describe" "context"))

; A branch without braces is no block, but an `else` further on is the alternative to it too.
(if_expression consequence: (_) @body) @block.if
(if_expression "else" @block.else alternative: (_) @body) @else.in
(if_expression
  "else" @block.else
  alternative: (control_structure_body . (if_expression consequence: (_) @body))) @else.in
; With conflict markers after it, `else if (a) { … }` is an operand of theirs, and not an `else` then.
(if_expression alternative: (control_structure_body
  . [
    (comparison_expression . (if_expression consequence: (_) @body) @block.if.silent)
    (equality_expression . (if_expression consequence: (_) @body) @block.if.silent)
  ]))

(for_statement (control_structure_body) @body) @block.loop
(while_statement (control_structure_body) @body) @block.loop
(do_while_statement (control_structure_body) @body) @block.loop
; A labelled one starts at its label.
(_ (label) @block.loop . (for_statement (control_structure_body) @body))
(_ (label) @block.loop . (while_statement (control_structure_body) @body))
(_ (label) @block.loop . (do_while_statement (control_structure_body) @body))

(try_expression "{" @open "}" @close) @block.try @body
(catch_block "{" @open "}" @close) @block.catch @body
(finally_block "{" @open "}" @close) @block.finally @body

(when_expression "{" @open "}" @close) @block.switch @body
(when_entry "->" @open (control_structure_body) @body) @block.case

(anonymous_initializer "{" @open "}" @close) @block.block @body

(class_declaration (class_body) @body) @block.class
(class_declaration (enum_class_body) @body) @block.class
(object_declaration (class_body) @body) @block.class
(companion_object (class_body) @body) @block.class
(object_literal (class_body) @body) @block.class
(enum_entry (class_body) @body) @block.class

(collection_literal) @block.array @body

; Broken code that parses. An `object` without braces has lost them to what comes after it, and after
; a `try` that is misspelt `catch` and `finally` are read as functions.
(infix_expression . (object_literal "object" .)) @misread
(call_expression . (object_literal) (call_suffix (annotated_lambda))) @misread
((infix_expression (simple_identifier) @misread) (#any-of? @misread "catch" "finally"))

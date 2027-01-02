; The captures are in docs/language-support.md. Most bodies have no node of their own here: their
; braces are children of the statement.

; A return type is in the field `name` too, so the name is what comes after `func`.
(function_declaration "func" . _ @name body: (function_body) @body) @block.function
(class_body (function_declaration "func" . _ @name body: (function_body) @body) @block.method)
(enum_class_body (function_declaration "func" . _ @name body: (function_body) @body) @block.method)
(protocol_function_declaration "func" . _ @name body: (function_body) @body) @block.method
(init_declaration name: _ @name body: (function_body) @body) @block.method
(deinit_declaration "deinit" @name body: (function_body) @body) @block.method
(subscript_declaration "subscript" @name (computed_property) @body) @block.method

; A property has the name its accessors are known by. Of `a, b: Int` the first will do: with an
; anchor, a long list is not looked through once for each of its names.
(property_declaration (value_binding_pattern) . [(comment) (multiline_comment)]* . name: _ @name computed_value: (computed_property) @body) @block.method
(property_declaration (value_binding_pattern) . [(comment) (multiline_comment)]* . name: _ @name (willset_didset_block) @body) @block.method
(computed_getter "{" @open "}" @close) @block.method @body
(computed_setter "{" @open "}" @close) @block.method @body
(computed_modify "{" @open "}" @close) @block.method @body
(willset_clause "{" @open "}" @close) @block.method @body
(didset_clause "{" @open "}" @close) @block.method @body

; Braces that are a statement are left out: after an error they can be those of any statement.
([(call_suffix (lambda_literal) @body @block.callback)
  (constructor_suffix (lambda_literal) @body @block.callback)
  (value_argument (lambda_literal) @body @block.callback)
  (control_transfer_statement (lambda_literal) @body @block.callback)
  (nil_coalescing_expression (lambda_literal) @body @block.callback)
  (ternary_expression (lambda_literal) @body @block.callback)
  (tuple_expression (lambda_literal) @body @block.callback)
  (array_literal (lambda_literal) @body @block.callback)
  (dictionary_literal (lambda_literal) @body @block.callback)
  (function_declaration (lambda_literal) @body @block.callback)
  (init_declaration (lambda_literal) @body @block.callback)])
(lambda_literal "in") @block.callback @body
; A closure after a call's arguments starts at the name of what is called: of `VStack(…) {` over
; several lines, the last says only `) {`. One more after it starts at its own label.
(call_expression
  . (simple_identifier) @block.callback
  (call_suffix . (lambda_literal) @body))
(call_expression
  . (simple_identifier) @block.callback
  (call_suffix . (value_arguments) . (lambda_literal) @body))
(call_expression
  . (navigation_expression suffix: (navigation_suffix) @block.callback)
  (call_suffix . (lambda_literal) @body))
(call_expression
  . (navigation_expression suffix: (navigation_suffix) @block.callback)
  (call_suffix . (value_arguments) . (lambda_literal) @body))
(constructor_expression (constructor_suffix . (lambda_literal) @body)) @block.callback
(constructor_expression
  (constructor_suffix . (value_arguments) . (lambda_literal) @body)) @block.callback
(macro_invocation (call_suffix . (lambda_literal) @body)) @block.callback
(macro_invocation (call_suffix . (value_arguments) . (lambda_literal) @body)) @block.callback
; `Lock<Int> {` is read as `(Lock < Int) > {`.
(comparison_expression
  op: "<" rhs: (comparison_expression op: ">" rhs: (lambda_literal) @body)) @block.callback
(call_suffix name: (_) @block.callback . ":" . (lambda_literal) @body)
(constructor_suffix name: (_) @block.callback . ":" . (lambda_literal) @body)
(property_declaration (value_binding_pattern) . [(comment) (multiline_comment)]* . name: _ @name value: (lambda_literal) @body) @block.function
(assignment target: (_) @name result: (lambda_literal) @body) @block.function
; One that is called at once: `let a: A = { … }()`.
(value_argument value: (call_expression . (lambda_literal) @body @block.callback))
(property_declaration value: (call_expression . (lambda_literal) @body @block.callback))
(assignment result: (call_expression . (lambda_literal) @body @block.callback))
; What a test suite is given: `describe("…") { … }`.
((call_expression
  . (simple_identifier) @block.namespace @_suite
  (call_suffix
    . (value_arguments . (value_argument value: (line_string_literal))) . (lambda_literal) @body))
  (#any-of? @_suite "describe" "context"))

; What is right before the brace tells the two branches apart. After a comment it can be either.
((if_statement
  (_) @_before . "{" @open . [(comment) (multiline_comment)]* .
  (statements) @body . [(comment) (multiline_comment)]* . "}" @close) @block.if
  (#not-match? @_before "^(else$|/[/*])"))
(if_statement
  (else) @block.else . [(comment) (multiline_comment)]* .
  "{" @open . [(comment) (multiline_comment)]* .
  (statements) @body . [(comment) (multiline_comment)]* . "}" @close) @else.in
((if_statement
  (else) @block.else . [(comment) (multiline_comment)]* .
  (if_statement
    (_) @_before . "{" @open . [(comment) (multiline_comment)]* .
    (statements) @body . [(comment) (multiline_comment)]* . "}" @close)) @else.in
  (#not-match? @_before "^(else$|/[/*])"))
(guard_statement "{" @open "}" @close) @block.if @body

(for_statement "{" @open "}" @close) @block.loop @body
(while_statement "{" @open "}" @close) @block.loop @body
(repeat_while_statement "{" @open "}" @close) @block.loop @body
(do_statement "{" @open "}" @close) @block.block @body
; A labelled one starts at its label.
(_ (statement_label) @block.loop . (for_statement "{" @open "}" @close) @body)
(_ (statement_label) @block.loop . (while_statement "{" @open "}" @close) @body)
(_ (statement_label) @block.loop . (repeat_while_statement "{" @open "}" @close) @body)
(_ (statement_label) @block.block . (do_statement "{" @open "}" @close) @body)
(catch_block "{" @open "}" @close) @block.catch @body

(switch_statement "{" @open "}" @close) @block.switch @body
(switch_entry ":" @open (statements)) @block.case @body

(class_declaration body: (class_body) @body) @block.class
(class_declaration body: (enum_class_body) @body) @block.class
(protocol_declaration body: (protocol_body) @body) @block.class

(array_literal) @block.array @body
(dictionary_literal) @block.object @body

(directive "#if" @directive.if) @head
(directive "#elseif" @directive.else) @head
(directive "#else" @directive.else) @head
(directive "#endif" @directive.if.end)

; The markers of a merge conflict, which can parse here: as operators.
((custom_operator) @misread (#any-of? @misread "<<<<<<<" "=======" ">>>>>>>"))

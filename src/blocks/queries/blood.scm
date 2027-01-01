; The captures are in docs/language-support.md.

; Braces that are a statement or a value, unless a pattern further down knows more of them. Any other
; `{ }` would be a second block in an arm, whose own braces they are.
([(statement . (block) @body @block.scope)
  (let_statement value: (block) @body @block.scope)
  (let_member value: (block) @body @block.scope)
  (const_item value: (block) @body @block.scope)
  (assignment_expr right: (block) @body @block.scope)
  (binary_expr right: (block) @body @block.scope)
  (return_expr (block) @body @block.scope)
  (field_initializer value: (block) @body @block.scope)])

(fn_item name: (_) @name body: (block) @body) @block.function
(fn_item name: (_) @name "=" @open body: (_) @body) @block.function
([(trait_item (fn_item name: (_) @name body: (block) @body) @block.method)
  (impl_item (fn_item name: (_) @name body: (block) @body) @block.method)
  (service_item (fn_item name: (_) @name body: (block) @body) @block.method)
  (layer_item (fn_item name: (_) @name body: (block) @body) @block.method)])
([(trait_item (fn_item name: (_) @name "=" @open body: (_) @body) @block.method)
  (impl_item (fn_item name: (_) @name "=" @open body: (_) @body) @block.method)
  (service_item (fn_item name: (_) @name "=" @open body: (_) @body) @block.method)
  (layer_item (fn_item name: (_) @name "=" @open body: (_) @body) @block.method)])
(test_item name: (_) @name body: (block) @body) @block.function

; The braces of these are children of the item.
(struct_item "{" @open "}" @close) @block.class @body
(enum_item "{" @open "}" @close) @block.class @body
(trait_item "{" @open "}" @close) @block.class @body
(impl_item "{" @open "}" @close) @block.class @body
(service_item "{" @open "}" @close) @block.class @body
(layer_item "{" @open "}" @close) @block.class @body
(variant "{" @open "}" @close) @block.object @body
(manifest_item "{" @open "}" @close) @block.object @body
(bundle_item items: (brace_list) @body) @block.object
(layer_item bundle: (brace_list) @body) @block.object

(closure body: (block) @body) @block.callback
(block "=>") @block.callback @body
(argument value: (block) @body @block.callback)
; A block after a call's arguments starts at the name of what is called: of `each(…) {` over several
; lines, the last says only `) {`.
(call_block_expr
  function: (_ function: (primary) @block.callback)
  body: (block) @body)
(call_block_expr
  function: (_ function: (member_expr property: (_) @block.callback))
  body: (block) @body)
(let_statement
  pattern: (primary (path . (path_segment) @name .))
  value: (closure body: (block) @body)) @block.function
(let_statement
  pattern: (primary (path . (path_segment) @name .))
  value: (block "=>") @body) @block.function

(if_expr then: (block) @body) @block.if
(if_expr "else" @block.else else: (block) @body) @else.in
(if_expr "else" @block.else (if_expr then: (block) @body)) @else.in
(let_statement "else" @block.if otherwise: (block) @body)

(for_expr body: (block) @body) @block.loop
(for_expr "else" @block.block else: (block) @body)
(while_expr body: (block) @body) @block.loop
(loop_expr body: (block) @body) @block.loop

(match_expr "{" @open "}" @close) @block.switch @body
(match_arm "=>" @open value: (_) @body) @block.case
(try_expr body: (block) @body) @block.try
(try_result_expr operand: (block) @body) @block.try
; What is caught can be long, and have blocks of its own.
(try_expr "catch" @block.catch "{" @open "}" @close) @body
(catch_expr "catch" @block.catch "{" @open "}" @close) @body
(catch_arm "=>" @open value: (_) @body) @block.case

(scope_expr body: (block) @body) @block.block
(fork_expr body: (block) @body) @block.block
(provide_expr body: (block) @body) @block.block
(with_timeout_expr body: (block) @body) @block.block
(quote_expr (block) @body) @block.block
(defer_statement (block) @body) @block.block
(all_expr "{" @open "}" @close) @block.block @body
(race_expr "{" @open "}" @close) @block.block @body

(construct_expr "{" @open "}" @close) @block.object @body
(list_expr "[" @open "]" @close) @block.array @body
(tuple_expr "(" @open ")" @close) @block.array @body

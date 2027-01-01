; The captures are in docs/language-support.md. What is given to a macro is only tokens here, and
; shows nothing but the braces of the macro itself.

; Braces that nothing else here claims are a block of their own.
(block) @block.scope @body

(function_item name: (_) @name body: (block) @body) @block.function
(impl_item
  body: (declaration_list (function_item name: (_) @name body: (block) @body) @block.method))
(trait_item
  body: (declaration_list (function_item name: (_) @name body: (block) @body) @block.method))
(closure_expression body: (block) @body) @block.callback
(closure_expression body: (_ (block) @body .)) @block.callback
; A closure bound to a name starts at its `let`.
(let_declaration
  pattern: (_) @name value: (closure_expression body: (block) @body)) @block.function
(let_declaration
  pattern: (_) @name value: (closure_expression body: (_ (block) @body .))) @block.function
(assignment_expression
  left: (_) @name right: (closure_expression body: (block) @body)) @block.function

(if_expression consequence: (block) @body) @block.if
(if_expression alternative: (else_clause (block) @body) @block.else) @else.in
(if_expression
  alternative: (else_clause (if_expression consequence: (block) @body)) @block.else) @else.in
; `let Some(a) = b else {`
(let_declaration alternative: (block) @body) @block.if

(loop_expression body: (block) @body) @block.loop
(while_expression body: (block) @body) @block.loop
(for_expression body: (block) @body) @block.loop

(match_expression body: (match_block) @body) @block.switch
(match_arm "=>" @open value: (_) @body) @block.case
; With braces it is those that are marked, and `=>` opens nothing.
(match_arm "=>" @open value: (block) @body) @block.case.silent
(match_arm value: (block) @body) @block.case
; After an error it can be the end of a longer pattern.
((ERROR) . (match_arm "=>" @open value: (_) @body) @block.case.silent)
((ERROR) . (match_arm value: (block) @body) @block.case.silent)

(block (label) "{" @open "}" @close) @block.block @body
(unsafe_block (block) @body) @block.block
(async_block (block) @body) @block.block
(gen_block (block) @body) @block.block
(try_block (block) @body) @block.block
(const_block body: (block) @body) @block.block

(struct_item body: (field_declaration_list) @body) @block.class
(union_item body: (field_declaration_list) @body) @block.class
(enum_item body: (enum_variant_list) @body) @block.class
(enum_variant body: (field_declaration_list) @body) @block.class
(impl_item body: (declaration_list) @body) @block.class
(trait_item body: (declaration_list) @body) @block.class
(mod_item body: (declaration_list) @body) @block.namespace
(foreign_mod_item body: (declaration_list) @body) @block.namespace

(struct_expression body: (field_initializer_list) @body) @block.object
(array_expression) @block.array @body

(macro_invocation (token_tree . "{" @open "}" @close .) @body) @block.block
; `test!(name, |a, b| {`: the braces of a closure that is the last thing given to a macro.
(macro_invocation (token_tree "|" . (token_tree . "{") @body . ")")) @block.callback
(macro_invocation (token_tree "||" . (token_tree . "{") @body . ")")) @block.callback
(macro_definition "{" @open "}" @close) @block.block @body
(macro_rule "=>" @open right: (_) @body) @block.case

; The captures are in docs/language-support.md.

(method_declaration name: (_) @name body: (block) @body) @block.method
(method_declaration
  name: (_) @name body: (arrow_expression_clause "=>" @open (_) @body .)) @block.method
(constructor_declaration name: (_) @name body: (block) @body) @block.method
(constructor_declaration
  name: (_) @name body: (arrow_expression_clause "=>" @open (_) @body .)) @block.method
(destructor_declaration name: (_) @name body: (block) @body) @block.method
(destructor_declaration
  name: (_) @name body: (arrow_expression_clause "=>" @open (_) @body .)) @block.method
(operator_declaration operator: _ @name body: (block) @body) @block.method
(operator_declaration
  operator: _ @name body: (arrow_expression_clause "=>" @open (_) @body .)) @block.method
(conversion_operator_declaration type: (_) @name body: (block) @body) @block.method
(conversion_operator_declaration
  type: (_) @name body: (arrow_expression_clause "=>" @open (_) @body .)) @block.method
(local_function_statement name: (_) @name body: (block) @body) @block.function
(local_function_statement
  name: (_) @name body: (arrow_expression_clause "=>" @open (_) @body .)) @block.function

; A property has the name its accessors are known by.
(property_declaration name: (_) @name accessors: (accessor_list) @body) @block.method
(property_declaration
  name: (_) @name value: (arrow_expression_clause "=>" @open (_) @body .)) @block.method
(indexer_declaration "this" @name accessors: (accessor_list) @body) @block.method
(indexer_declaration
  "this" @name value: (arrow_expression_clause "=>" @open (_) @body .)) @block.method
(event_declaration name: (_) @name accessors: (accessor_list) @body) @block.method
(accessor_declaration body: (block) @body) @block.method
(accessor_declaration body: (arrow_expression_clause "=>" @open (_) @body .)) @block.method

(lambda_expression "=>" @open body: (_) @body) @block.callback
(anonymous_method_expression (block) @body) @block.callback
; A function bound to a name starts at the name, or at the type for the first one declared.
(variable_declarator
  name: (_) @name (lambda_expression "=>" @open body: (_) @body)) @block.function
(variable_declarator
  name: (_) @name (anonymous_method_expression (block) @body)) @block.function
(variable_declaration
  type: (_)
  .
  (variable_declarator
    name: (_) @name (lambda_expression "=>" @open body: (_) @body))) @block.function
(variable_declaration
  type: (_)
  .
  (variable_declarator
    name: (_) @name (anonymous_method_expression (block) @body))) @block.function
(field_declaration
  (variable_declaration
    type: (_)
    .
    (variable_declarator
      name: (_) @name (lambda_expression "=>" @open body: (_) @body)))) @block.function
(field_declaration
  (variable_declaration
    type: (_)
    .
    (variable_declarator
      name: (_) @name (anonymous_method_expression (block) @body)))) @block.function
(assignment_expression
  left: (_) @name
  right: (lambda_expression "=>" @open body: (_) @body)) @block.function
(assignment_expression
  left: (_) @name
  right: (anonymous_method_expression (block) @body)) @block.function

; A branch without braces is no block, but an `else` further on is the alternative to it too.
(if_statement consequence: (_) @body) @block.if
(if_statement "else" @block.else alternative: (block) @body) @else.in
(if_statement
  "else" @block.else
  alternative: (if_statement consequence: (_) @body)) @else.in
; An `else` inside `#if`, whose conditions before it are not all there.
(preproc_if "else" @block.else (block) @body)
(preproc_if "else" @block.else (if_statement consequence: (block) @body))
(preproc_elif "else" @block.else (block) @body)
(preproc_elif "else" @block.else (if_statement consequence: (block) @body))
(preproc_else "else" @block.else (block) @body)
(preproc_else "else" @block.else (if_statement consequence: (block) @body))

(for_statement body: (block) @body) @block.loop
(foreach_statement body: (block) @body) @block.loop
(while_statement body: (block) @body) @block.loop
(do_statement body: (block) @body) @block.loop
; A labelled one starts at its label.
(labeled_statement (for_statement body: (block) @body)) @block.loop
(labeled_statement (foreach_statement body: (block) @body)) @block.loop
(labeled_statement (while_statement body: (block) @body)) @block.loop
(labeled_statement (do_statement body: (block) @body)) @block.loop

(try_statement body: (block) @body) @block.try
(catch_clause body: (block) @body) @block.catch
(finally_clause (block) @body) @block.finally

(switch_statement body: (switch_body) @body) @block.switch
; The first ends with its last statement, the second with the braces that are all of it.
(switch_section ":" @open (statement)) @block.case @body
(switch_section ":" . (comment)* . (block "{" @open "}" @close) .) @block.case @body
(switch_expression "{" @open "}" @close) @block.switch @body
(switch_expression_arm "=>" @open (_) @body .) @block.case

(using_statement body: (block) @body) @block.block
; `using (a) using (b) {` has one pair of braces for both.
(using_statement body: (using_statement body: (block) @body)) @block.block
(using_statement
  body: (using_statement body: (using_statement body: (block) @body))) @block.block
(lock_statement (block) @body) @block.block
(fixed_statement (block) @body) @block.block
(unsafe_statement (block) @body) @block.block
(checked_statement (block) @body) @block.block
(labeled_statement (block) @body) @block.block
; Braces that are a statement: those of an `if` or a method are not children of these.
(block (block) @block.scope @body)
(global_statement (block) @block.scope @body)
(switch_section (block) @block.scope @body)
(preproc_if . "#if" (block) @block.scope @body)

(class_declaration body: (declaration_list) @body) @block.class
(struct_declaration body: (declaration_list) @body) @block.class
(interface_declaration body: (declaration_list) @body) @block.class
(record_declaration body: (declaration_list) @body) @block.class
(enum_declaration body: (enum_member_declaration_list) @body) @block.class
(extension_declaration (extension_body "{" @open "}" @close) @body) @block.class
(namespace_declaration body: (declaration_list) @body) @block.namespace

(initializer_expression) @block.object @body
(array_creation_expression (initializer_expression) @body @block.array)
(implicit_array_creation_expression (initializer_expression) @body @block.array)
(stackalloc_expression (initializer_expression) @body @block.array)
(implicit_stackalloc_expression (initializer_expression) @body @block.array)
(collection_expression) @block.array @body
(anonymous_object_creation_expression "{" @open "}" @close) @block.object @body
(with_expression "{" @open "}" @close) @block.object @body

"#if" @directive.if.silent
[
  (preproc_if "#if" @directive.if condition: (_) @head)
  (preproc_if_in_attribute_list "#if" @directive.if condition: (_) @head)
]
(preproc_elif "#elif" @directive.else condition: (_) @head)
(preproc_else "#else" @directive.else)
"#endif" @directive.if.end
(preproc_region "#region" @directive.namespace) @head
(preproc_endregion "#endregion" @directive.namespace.end)

; Broken code that parses: in `() => { a() }`, without its semicolon, a lambda's body is read as a list.
(lambda_expression body: (initializer_expression)) @misread

; The captures are in docs/language-support.md.

(method_declaration name: (_) @name body: (block) @body) @block.method
(constructor_declaration name: (_) @name body: (constructor_body) @body) @block.method
(record_declaration
  body: (class_body
    (compact_constructor_declaration name: (_) @name body: (block) @body) @block.method))
(lambda_expression "->" @open body: (_) @body) @block.callback
; A lambda bound to a name starts at the name, or at the type for the first one declared.
(variable_declarator
  name: (_) @name
  value: (lambda_expression "->" @open body: (_) @body)) @block.function
(local_variable_declaration
  type: (_)
  .
  declarator: (variable_declarator
    name: (_) @name
    value: (lambda_expression "->" @open body: (_) @body))) @block.function
(field_declaration
  type: (_)
  .
  declarator: (variable_declarator
    name: (_) @name
    value: (lambda_expression "->" @open body: (_) @body))) @block.function
(assignment_expression
  left: (_) @name
  right: (lambda_expression "->" @open body: (_) @body)) @block.function

; A branch without braces is no block, but an `else` further on is the alternative to it too.
(if_statement consequence: (_) @body) @block.if
(if_statement "else" @block.else alternative: (block) @body) @else.in
(if_statement
  "else" @block.else
  alternative: (if_statement consequence: (_) @body)) @else.in

(for_statement body: (block) @body) @block.loop
(enhanced_for_statement body: (block) @body) @block.loop
(while_statement body: (block) @body) @block.loop
(do_statement body: (block) @body) @block.loop
; A labelled one starts at its label.
(labeled_statement (for_statement body: (block) @body)) @block.loop
(labeled_statement (enhanced_for_statement body: (block) @body)) @block.loop
(labeled_statement (while_statement body: (block) @body)) @block.loop
(labeled_statement (do_statement body: (block) @body)) @block.loop

(try_statement body: (block) @body) @block.try
(try_with_resources_statement body: (block) @body) @block.try
(catch_clause body: (block) @body) @block.catch
(finally_clause (block) @body) @block.finally

(switch_expression body: (switch_block) @body) @block.switch
(switch_rule "->" @open [(block) (expression_statement) (throw_statement)] @body) @block.case
; The first ends with its last statement, the second with the braces that are all of it.
(switch_block_statement_group ":" @open (statement)) @block.case @body
(switch_block_statement_group
  ":" . [(line_comment) (block_comment)]* . (block "{" @open "}" @close) .) @block.case @body

(synchronized_statement body: (block) @body) @block.block
(static_initializer (block) @body) @block.block
(labeled_statement (block) @body) @block.block
; Braces that are a statement, or an initializer: those of an `if` or a method are not children of
; these.
(block (block) @block.scope @body)
(constructor_body (block) @block.scope @body)
(switch_block_statement_group (block) @block.scope @body)
(class_body (block) @block.scope @body)
(enum_body_declarations (block) @block.scope @body)

(class_declaration body: (class_body) @body) @block.class
(interface_declaration body: (interface_body) @body) @block.class
(enum_declaration body: (enum_body) @body) @block.class
(record_declaration body: (class_body) @body) @block.class
(annotation_type_declaration body: (annotation_type_body) @body) @block.class
(enum_constant body: (class_body) @body) @block.class
(object_creation_expression (class_body) @body) @block.class
(module_declaration body: (module_body) @body) @block.namespace

(array_initializer) @block.array @body
(element_value_array_initializer) @block.array @body

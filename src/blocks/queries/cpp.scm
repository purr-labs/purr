; What C++ has besides cfamily.scm, which comes before this.

; What is returned, `int *`, is around the name and its parameters. For `INLINE int *f() {` the macro
; is read as the type, and the type as the class of `f`.
(function_definition
  declarator: [
    (function_declarator declarator: (_) @name)
    (pointer_declarator declarator: (function_declarator declarator: (_) @name))
    (pointer_declarator
      declarator: (pointer_declarator declarator: (function_declarator declarator: (_) @name)))
    (reference_declarator (function_declarator declarator: (_) @name))
    (operator_cast) @name
    (qualified_identifier name: (operator_cast)) @name
    (qualified_identifier
      name: (pointer_type_declarator declarator: (function_declarator declarator: (_) @name)))
  ]
  body: (compound_statement) @body) @block.function
; `f() try {`
(function_definition
  declarator: (function_declarator declarator: (_) @name)
  (try_statement body: (compound_statement) @body)) @block.function

; A name and parentheses with no type before them are a constructor, a macro or a misspelt `if`.
(function_definition
  !type
  declarator: (function_declarator declarator: (identifier))
  body: (compound_statement) @body) @block.scope
; `FOREACH(a) {` and `TEST(a, b) {`, with names in the parentheses.
((function_definition
  !type
  declarator: (function_declarator declarator: (identifier) @_macro)
  .
  body: (compound_statement) @body) @block.block
  (#match? @_macro "^[A-Z][A-Z0-9_]*$|[Ff][Oo][Rr]_?[Ee][Aa][Cc][Hh]"))
; A constructor is right inside a class, or a template in one.
(template_declaration
  (function_definition
    declarator: (function_declarator declarator: (_) @name)
    body: (compound_statement) @body) @block.function)
(field_declaration_list
  (function_definition
    declarator: [
      (function_declarator declarator: (_) @name)
      (pointer_declarator declarator: (function_declarator declarator: (_) @name))
      (reference_declarator (function_declarator declarator: (_) @name))
      (operator_cast) @name
    ]
    body: (compound_statement) @body) @block.method)
(field_declaration_list
  (template_declaration
    (function_definition
      declarator: [
        (function_declarator declarator: (_) @name)
        (pointer_declarator declarator: (function_declarator declarator: (_) @name))
        (reference_declarator (function_declarator declarator: (_) @name))
        (operator_cast) @name
      ]
      body: (compound_statement) @body) @block.method))
; `class EXPORT A {` is read as a function that returns an EXPORT.
(function_definition
  type: [(class_specifier !body) (struct_specifier !body) (union_specifier !body)]
  declarator: (identifier)
  body: (compound_statement) @body) @block.class
(function_definition
  type: [(class_specifier !body) (struct_specifier !body)]
  declarator: (identifier)
  body: (compound_statement
    (function_definition
      !type
      declarator: (function_declarator declarator: (identifier) @name)
      body: (compound_statement) @body) @block.method))
; `NAMESPACE_BEGIN namespace a {`: the macro is read as a type, and the rest as a name.
((function_definition
  declarator: [
    (qualified_identifier scope: (_) @block.namespace)
    (identifier) @block.namespace
  ]
  body: (compound_statement) @body)
  (#eq? @block.namespace "namespace"))

(lambda_expression body: (compound_statement) @body) @block.callback
; A lambda bound to a name starts at the name, or at the type for the first one declared.
(init_declarator
  declarator: (_) @name
  value: (lambda_expression body: (compound_statement) @body)) @block.function
(declaration
  type: (_)
  .
  declarator: (init_declarator
    declarator: (_) @name
    value: (lambda_expression body: (compound_statement) @body))) @block.function
(assignment_expression
  left: (_) @name
  right: (lambda_expression body: (compound_statement) @body)) @block.function

; `if (a) [[likely]] {`. What holds the braces is the branch, as an `else` further on has it.
(if_statement
  consequence: (attributed_statement (compound_statement "{" @open "}" @close)) @body) @block.if
(if_statement
  alternative: (else_clause
    (attributed_statement (compound_statement "{" @open "}" @close)) @body) @block.else) @else.in
(if_statement
  alternative: (else_clause
    (if_statement
      consequence: (attributed_statement (compound_statement "{" @open "}" @close)) @body))
  @block.else) @else.in
(for_statement body: (attributed_statement (compound_statement) @body)) @block.loop
(while_statement body: (attributed_statement (compound_statement) @body)) @block.loop

(for_range_loop body: (compound_statement) @body) @block.loop
(labeled_statement (for_range_loop body: (compound_statement) @body)) @block.loop

(try_statement body: (compound_statement) @body) @block.try
(catch_clause body: (compound_statement) @body) @block.catch

(class_specifier body: (field_declaration_list) @body) @block.class
(namespace_definition body: (declaration_list) @body) @block.namespace
(requires_expression requirements: (requirement_seq) @body) @block.block
(concept_definition
  (requires_expression requirements: (requirement_seq) @body)) @block.block

; `struct a { … } int f() {`, without its `;`: where the function starts is not known.
(function_definition
  type: [
    (class_specifier body: (_))
    (struct_specifier body: (_))
    (union_specifier body: (_))
    (enum_specifier body: (_))
  ]
  body: (compound_statement) @body) @block.function.silent
; The same for a declaration and the macro after it, among statements: `int a FOREACH(b) {`.
(compound_statement
  (function_definition
    [(ERROR) (pointer_declarator (ERROR))]
    body: (compound_statement) @body) @block.function.silent)
; A misspelt word before an `if` is read as what a function called `if` returns.
((function_definition
  declarator: (function_declarator declarator: (identifier) @_name)
  body: (compound_statement) @body) @block.function.silent
  (#any-of? @_name "if" "for" "while" "switch"))
; `void f() LOCKS(a) {`: the macro is read as a statement after the function, or as another one.
([
  (declaration
    declarator: [
      (function_declarator declarator: (_) @name)
      (pointer_declarator declarator: (function_declarator declarator: (_) @name))
      (reference_declarator (function_declarator declarator: (_) @name))
    ] (MISSING ";")) @block.function
  (field_declaration
    declarator: [
      (function_declarator declarator: (_) @name)
      (pointer_declarator declarator: (function_declarator declarator: (_) @name))
      (reference_declarator (function_declarator declarator: (_) @name))
    ] (MISSING ";")) @block.method
  (template_declaration
    (declaration
      declarator: [
        (function_declarator declarator: (_) @name)
        (pointer_declarator declarator: (function_declarator declarator: (_) @name))
        (reference_declarator (function_declarator declarator: (_) @name))
      ] (MISSING ";")) @block.function)
  (expression_statement
    (call_expression function: (qualified_identifier) @name) (MISSING ";")) @block.function
]
  . [
    ((expression_statement (call_expression function: (identifier) @_macro) (MISSING ";"))
      . (compound_statement) @body)
    (function_definition
      !type
      declarator: (function_declarator declarator: (identifier) @_macro)
      body: (compound_statement) @body)
    (function_definition
      type: (type_identifier) @_macro
      declarator: (parenthesized_declarator)
      body: (compound_statement) @body)
  ]
  (#match? @_macro "^[A-Z][A-Z0-9_]*$"))
; `A(int a) LOCKS(a) : b(a) {`
([
  (expression_statement
    (call_expression function: (identifier) @name) (MISSING ";")) @block.function
  (labeled_statement
    (expression_statement
      (call_expression function: (identifier) @name) (MISSING ";")) @block.function)
]
  . (function_definition
    !type
    declarator: (function_declarator declarator: (identifier) @_macro)
    (field_initializer_list)
    body: (compound_statement) @body)
  (#match? @_macro "^[A-Z][A-Z0-9_]*$"))
; `void f() { go() }`, which without its `;` is read as a name and its value.
(declaration
  declarator: (init_declarator
    declarator: (function_declarator declarator: (_) @name)
    value: (initializer_list) @body)) @block.function
; `void f(char *restrict_ a, int b) {`: with a macro among them, the parameters are arguments.
((declaration
  declarator: (init_declarator
    declarator: (_) @name value: (argument_list)) (MISSING ";")) @block.function
  . (compound_statement) @body)
; In a class they are methods.
(field_declaration_list
  [
    (declaration
      declarator: (function_declarator declarator: (_) @name) (MISSING ";")) @block.method
    (template_declaration
      (declaration
        declarator: [
          (function_declarator declarator: (_) @name)
          (pointer_declarator declarator: (function_declarator declarator: (_) @name))
          (reference_declarator (function_declarator declarator: (_) @name))
        ] (MISSING ";")) @block.method)
  ]
  . (function_definition
    !type
    declarator: (function_declarator declarator: (identifier) @_macro)
    body: (compound_statement) @body)
  (#match? @_macro "^[A-Z][A-Z0-9_]*$"))
; Functions are not nested. Among statements these are a declaration or a call without its `;`, as in
; `Lock a(b) { … }`. Only what holds statements for certain is here: the grammar reads the braces of
; `MACRO namespace a {` as statements too.
(function_definition
  declarator: [(function_declarator) (pointer_declarator) (reference_declarator) (operator_cast)]
  body: (compound_statement
    [
      (function_definition
        type: (_)
        declarator: [(function_declarator) (pointer_declarator) (reference_declarator)]
        body: (compound_statement) @body) @block.function.silent
      ((declaration (MISSING ";")) @block.function.silent . (compound_statement) @body)
      ([
        (declaration (MISSING ";"))
        (expression_statement
          (call_expression function: (qualified_identifier)) (MISSING ";"))
      ] @block.function.silent
        . [
          (function_definition body: (compound_statement) @body)
          ((expression_statement (MISSING ";")) . (compound_statement) @body)
        ])
    ]))
(lambda_expression body: (compound_statement
    [
      (function_definition
        type: (_)
        declarator: [(function_declarator) (pointer_declarator) (reference_declarator)]
        body: (compound_statement) @body) @block.function.silent
      ((declaration (MISSING ";")) @block.function.silent . (compound_statement) @body)
      ([
        (declaration (MISSING ";"))
        (expression_statement
          (call_expression function: (qualified_identifier)) (MISSING ";"))
      ] @block.function.silent
        . [
          (function_definition body: (compound_statement) @body)
          ((expression_statement (MISSING ";")) . (compound_statement) @body)
        ])
    ]))
(if_statement consequence: (compound_statement
    [
      (function_definition
        type: (_)
        declarator: [(function_declarator) (pointer_declarator) (reference_declarator)]
        body: (compound_statement) @body) @block.function.silent
      ((declaration (MISSING ";")) @block.function.silent . (compound_statement) @body)
      ([
        (declaration (MISSING ";"))
        (expression_statement
          (call_expression function: (qualified_identifier)) (MISSING ";"))
      ] @block.function.silent
        . [
          (function_definition body: (compound_statement) @body)
          ((expression_statement (MISSING ";")) . (compound_statement) @body)
        ])
    ]))
(else_clause (compound_statement
    [
      (function_definition
        type: (_)
        declarator: [(function_declarator) (pointer_declarator) (reference_declarator)]
        body: (compound_statement) @body) @block.function.silent
      ((declaration (MISSING ";")) @block.function.silent . (compound_statement) @body)
      ([
        (declaration (MISSING ";"))
        (expression_statement
          (call_expression function: (qualified_identifier)) (MISSING ";"))
      ] @block.function.silent
        . [
          (function_definition body: (compound_statement) @body)
          ((expression_statement (MISSING ";")) . (compound_statement) @body)
        ])
    ]))
(for_statement body: (compound_statement
    [
      (function_definition
        type: (_)
        declarator: [(function_declarator) (pointer_declarator) (reference_declarator)]
        body: (compound_statement) @body) @block.function.silent
      ((declaration (MISSING ";")) @block.function.silent . (compound_statement) @body)
      ([
        (declaration (MISSING ";"))
        (expression_statement
          (call_expression function: (qualified_identifier)) (MISSING ";"))
      ] @block.function.silent
        . [
          (function_definition body: (compound_statement) @body)
          ((expression_statement (MISSING ";")) . (compound_statement) @body)
        ])
    ]))
(for_range_loop body: (compound_statement
    [
      (function_definition
        type: (_)
        declarator: [(function_declarator) (pointer_declarator) (reference_declarator)]
        body: (compound_statement) @body) @block.function.silent
      ((declaration (MISSING ";")) @block.function.silent . (compound_statement) @body)
      ([
        (declaration (MISSING ";"))
        (expression_statement
          (call_expression function: (qualified_identifier)) (MISSING ";"))
      ] @block.function.silent
        . [
          (function_definition body: (compound_statement) @body)
          ((expression_statement (MISSING ";")) . (compound_statement) @body)
        ])
    ]))
(while_statement body: (compound_statement
    [
      (function_definition
        type: (_)
        declarator: [(function_declarator) (pointer_declarator) (reference_declarator)]
        body: (compound_statement) @body) @block.function.silent
      ((declaration (MISSING ";")) @block.function.silent . (compound_statement) @body)
      ([
        (declaration (MISSING ";"))
        (expression_statement
          (call_expression function: (qualified_identifier)) (MISSING ";"))
      ] @block.function.silent
        . [
          (function_definition body: (compound_statement) @body)
          ((expression_statement (MISSING ";")) . (compound_statement) @body)
        ])
    ]))
; `#ifdef A else if (b) { … } #endif`, read as a function called `if`.
((function_definition
  type: (type_identifier) @_else
  declarator: (function_declarator declarator: (identifier) @_if)
  body: (compound_statement) @body) @block.else
  (#eq? @_else "else")
  (#eq? @_if "if"))

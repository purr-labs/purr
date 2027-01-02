; What C has besides cfamily.scm, which comes before this.

; What is returned, `int *`, is around the name and its parameters.
(function_definition
  declarator: [
    (function_declarator declarator: (_) @name)
    (pointer_declarator declarator: (function_declarator declarator: (_) @name))
    (pointer_declarator
      declarator: (pointer_declarator declarator: (function_declarator declarator: (_) @name)))
  ]
  body: (compound_statement) @body) @block.function
; `main(argc) {` has no type, and is read as if its name was one.
(translation_unit
  (function_definition
    type: (type_identifier) @name
    declarator: (parenthesized_declarator)
    body: (compound_statement) @body) @block.function)

; `EXPORT struct a *f() {`: the macro is read as the type of something called `struct`. With anchors
; after the name, a long list of them is not looked through once for each.
((declaration
  type: (type_identifier) declarator: (identifier) @_struct . (comment)* . (MISSING ";")) @block.function
  . (function_definition
    declarator: [
      (function_declarator declarator: (_) @name)
      (pointer_declarator declarator: (function_declarator declarator: (_) @name))
    ]
    body: (compound_statement) @body)
  (#any-of? @_struct "struct" "union" "enum"))

; `struct a { … } int f() {`, without its `;`: where the function starts is not known.
(function_definition
  type: [
    (struct_specifier body: (_))
    (union_specifier body: (_))
    (enum_specifier body: (_))
  ]
  body: (compound_statement) @body) @block.function.silent
; The same for `void f(void) int g(void) {`.
(function_definition
  declarator: (function_declarator (parameter_list) (identifier) . (call_expression))
  body: (compound_statement) @body) @block.function.silent
; Functions are not nested in C. This is a declaration without its `;` and the macro after it:
; `int a FOREACH(b) {`.
(compound_statement
  (function_definition body: (compound_statement) @body) @block.function.silent)
; A misspelt word before an `if` is read as what a function called `if` returns.
((function_definition
  declarator: (function_declarator declarator: (identifier) @_name)
  body: (compound_statement) @body) @block.function.silent
  (#any-of? @_name "if" "for" "while" "switch"))
; `#ifdef A else if (b) { … } #endif`, read the same way.
((function_definition
  type: (type_identifier) @_else
  declarator: (function_declarator declarator: (identifier) @_if)
  body: (compound_statement) @body) @block.else
  (#eq? @_else "else")
  (#eq? @_if "if"))

; `FOREACH(a) {`, with one name in the parentheses.
((function_definition
  type: (type_identifier) @_macro
  declarator: (parenthesized_declarator)
  body: (compound_statement) @body) @block.block
  (#match? @_macro "^[A-Z][A-Z0-9_]*$|[Ff][Oo][Rr]_?[Ee][Aa][Cc][Hh]"))

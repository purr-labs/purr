; A dotted name (`fn Pool.grow`, `struct db.Row`) is a run of sibling `name`
; nodes. Each kind has two patterns: a plain name, and the last name of a dotted
; one with the name before it as its receiver. The `name` field is left out: with
; it, a query stops at the first dot of a longer name.

(fn_item
  "fn" . [(identifier) (raw_identifier)] @name . [(type_parameters) (parameters)]
  (#set! outline.methodLike)) @definition.function

(fn_item
  [(identifier) (raw_identifier)] @receiver . "." . [(identifier) (raw_identifier)] @name . [(type_parameters) (parameters)]
  (#match? @receiver "^[A-Z]")) @definition.method

(fn_item
  [(identifier) (raw_identifier)] @receiver . "." . [(identifier) (raw_identifier)] @name . [(type_parameters) (parameters)]
  (#not-match? @receiver "^[A-Z]")) @definition.function

(struct_item
  "struct" . [(identifier) (raw_identifier)] @name . [(type_parameters) "{"]) @definition.class

(struct_item
  [(identifier) (raw_identifier)] @receiver . "." . [(identifier) (raw_identifier)] @name . [(type_parameters) "{"]) @definition.class

(enum_item
  "enum" . [(identifier) (raw_identifier)] @name . [(type_parameters) "{"]) @definition.enum

(enum_item
  [(identifier) (raw_identifier)] @receiver . "." . [(identifier) (raw_identifier)] @name . [(type_parameters) "{"]) @definition.enum

(trait_item
  "trait" . [(identifier) (raw_identifier)] @name . [(type_parameters) "{"]) @definition.interface

(trait_item
  [(identifier) (raw_identifier)] @receiver . "." . [(identifier) (raw_identifier)] @name . [(type_parameters) "{"]) @definition.interface

(service_item
  "service" . [(identifier) (raw_identifier)] @name . [(type_parameters) "default" "{"]) @definition.interface

(service_item
  [(identifier) (raw_identifier)] @receiver . "." . [(identifier) (raw_identifier)] @name
  . [(type_parameters) "default" "{"]) @definition.interface

(layer_item
  "layer" . [(identifier) (raw_identifier)] @name . [(parameters) ":" "="]) @definition.class

(layer_item
  [(identifier) (raw_identifier)] @receiver . "." . [(identifier) (raw_identifier)] @name . [(parameters) ":" "="]) @definition.class

(type_item
  "type" . [(identifier) (raw_identifier)] @name . [(type_parameters) "="]) @definition.type

(type_item
  [(identifier) (raw_identifier)] @receiver . "." . [(identifier) (raw_identifier)] @name . [(type_parameters) "="]) @definition.type

(const_item
  "const" . [(identifier) (raw_identifier)] @name . ":") @definition.constant

(const_item
  [(identifier) (raw_identifier)] @receiver . "." . [(identifier) (raw_identifier)] @name . ":") @definition.constant

(bundle_item
  "bundle" . [(identifier) (raw_identifier)] @name . "=") @definition.constant

(bundle_item
  [(identifier) (raw_identifier)] @receiver . "." . [(identifier) (raw_identifier)] @name . "=") @definition.constant

(impl_item
  type: (_) @name) @definition.class

(field
  name: (_) @name) @definition.field

(let_member
  name: (_) @name) @definition.field

(variant
  name: (_) @name) @definition.enumMember

(test_item
  name: (string) @name) @definition.test

; `linear`, `extern` and `shareable` change meaning, so they are not modifiers.
(visibility) @modifier

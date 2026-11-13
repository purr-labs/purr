(mod_item
  name: (identifier) @name) @definition.module

(struct_item
  name: (type_identifier) @name) @definition.class

(field_declaration
  name: (field_identifier) @name) @definition.field

(enum_item
  name: (type_identifier) @name) @definition.enum

(enum_variant
  name: (identifier) @name) @definition.enumMember

(trait_item
  name: (type_identifier) @name) @definition.interface

(type_item
  name: (type_identifier) @name) @definition.type

(impl_item
  type: (_) @name) @definition.class

(source_file
  [
    (const_item
      name: (identifier) @name) @definition.constant
    (static_item
      name: (identifier) @name) @definition.constant
  ])

(declaration_list
  [
    (const_item
      name: (identifier) @name) @definition.constant
    (static_item
      name: (identifier) @name) @definition.constant
  ])

(function_item
  name: (identifier) @name
  (#set! outline.methodLike)) @definition.function

(function_signature_item
  name: (identifier) @name) @definition.method

(visibility_modifier) @modifier

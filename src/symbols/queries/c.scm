(struct_specifier
  name: (type_identifier) @name
  body: (field_declaration_list)) @definition.class

(union_specifier
  name: (type_identifier) @name
  body: (field_declaration_list)) @definition.class

(field_declaration
  declarator: (_) @name) @definition.field

(enum_specifier
  name: (type_identifier) @name
  body: (enumerator_list)) @definition.enum

(enumerator
  name: (identifier) @name) @definition.enumMember

(type_definition
  declarator: (_) @name) @definition.type

(preproc_def
  name: (identifier) @name) @definition.constant

(translation_unit
  (declaration
    declarator: (_) @name) @definition.constant)

(function_definition
  declarator: (function_declarator
    declarator: (identifier) @name)) @definition.function

(function_definition
  declarator: (pointer_declarator
    declarator: (function_declarator
      declarator: (identifier) @name))) @definition.function

((storage_class_specifier) @modifier
  (#match? @modifier "^(static|extern)$"))

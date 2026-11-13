(namespace_definition
  name: (namespace_identifier) @name) @definition.namespace

(class_specifier
  name: (type_identifier) @name
  body: (field_declaration_list)) @definition.class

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

(alias_declaration
  name: (type_identifier) @name) @definition.type

(preproc_def
  name: (identifier) @name) @definition.constant

(translation_unit
  (declaration
    declarator: (_) @name) @definition.constant)

(namespace_definition
  body: (declaration_list
    (declaration
      declarator: (_) @name) @definition.constant))

(function_definition
  declarator: (function_declarator
    declarator: [(identifier) (field_identifier) (qualified_identifier) (destructor_name) (operator_name)] @name)
  (#set! outline.methodLike)) @definition.function

(function_definition
  declarator: (pointer_declarator
    declarator: (function_declarator
      declarator: [(identifier) (field_identifier) (qualified_identifier)] @name))
  (#set! outline.methodLike)) @definition.function

(function_definition
  declarator: (reference_declarator
    (function_declarator
      declarator: [(identifier) (field_identifier) (qualified_identifier)] @name))
  (#set! outline.methodLike)) @definition.function

((storage_class_specifier) @modifier
  (#match? @modifier "^(static|extern)$"))

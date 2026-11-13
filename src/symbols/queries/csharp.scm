(namespace_declaration
  name: [(identifier) (qualified_name)] @name) @definition.namespace

(file_scoped_namespace_declaration
  name: [(identifier) (qualified_name)] @name) @definition.namespace

(class_declaration
  name: (identifier) @name) @definition.class

(struct_declaration
  name: (identifier) @name) @definition.class

(record_declaration
  name: (identifier) @name) @definition.class

(interface_declaration
  name: (identifier) @name) @definition.interface

(enum_declaration
  name: (identifier) @name) @definition.enum

(enum_member_declaration
  name: (identifier) @name) @definition.enumMember

(field_declaration
  (modifier) @_mod
  (#eq? @_mod "const")
  (variable_declaration
    (variable_declarator
      name: (identifier) @name) @definition.constant))

(field_declaration
  (variable_declaration
    (variable_declarator
      name: (identifier) @name) @definition.field))

(property_declaration
  name: (identifier) @name) @definition.field

(constructor_declaration
  name: (identifier) @name) @definition.method

(method_declaration
  name: (identifier) @name) @definition.method

((modifier) @modifier
  (#match? @modifier "^(public|private|protected|internal)$"))

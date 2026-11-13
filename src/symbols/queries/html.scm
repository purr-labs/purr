(element
  (start_tag
    (attribute
      (attribute_name) @_attr
      (#eq? @_attr "id")
      [
        (quoted_attribute_value
          (attribute_value) @name)
        (attribute_value) @name
      ])) @outline.end
  .) @definition.element

(element
  (start_tag
    (attribute
      (attribute_name) @_attr
      (#eq? @_attr "id")
      [
        (quoted_attribute_value
          (attribute_value) @name)
        (attribute_value) @name
      ]))
  (_) @outline.end
  .) @definition.element

(element
  (self_closing_tag
    (attribute
      (attribute_name) @_attr
      (#eq? @_attr "id")
      [
        (quoted_attribute_value
          (attribute_value) @name)
        (attribute_value) @name
      ])) @outline.end) @definition.element

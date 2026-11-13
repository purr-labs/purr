(document
  (pair
    .
    [(bare_key) (quoted_key) (dotted_key)] @name) @definition.key)

(table
  .
  [(bare_key) (quoted_key) (dotted_key)] @name) @definition.section

(table
  (pair
    .
    [(bare_key) (quoted_key) (dotted_key)] @name) @definition.key)

(document
  (pair
    (inline_table
      (pair
        .
        [(bare_key) (quoted_key) (dotted_key)] @name) @definition.key)))

(table
  (pair
    (inline_table
      (pair
        .
        [(bare_key) (quoted_key) (dotted_key)] @name) @definition.key)))

(document
  (pair
    (inline_table
      (pair
        (inline_table
          (pair
            .
            [(bare_key) (quoted_key) (dotted_key)] @name) @definition.key)))))

(table
  (pair
    (inline_table
      (pair
        (inline_table
          (pair
            .
            [(bare_key) (quoted_key) (dotted_key)] @name) @definition.key)))))

(document
  (pair
    (inline_table
      (pair
        (inline_table
          (pair
            (inline_table
              (pair
                .
                [(bare_key) (quoted_key) (dotted_key)] @name) @definition.key)))))))

(table_array_element
  .
  [(bare_key) (quoted_key) (dotted_key)] @outline.exclude_prefix)

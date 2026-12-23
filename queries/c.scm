; C·C++ 공통 보충 쿼리 (기본 지원, DEC-089): 문법 패키지의 tags.scm 뒤에 이어 붙는다.
; tags.scm에 없는 상수·매크로·타입 이름을 더한다. 문서가 값을 인용한 상수를 연결하려면 색인에 있어야 한다.
; 함수 안의 선언은 엔진이 버린다. const가 아닌 전역 변수와 enum 값은 뽑지 않는다.

; 상수는 첫 줄만 (값이 길 수 있다). 포인터·배열은 이름이 선언자 안에 있다
((declaration
  (type_qualifier) @_const
  declarator: (init_declarator declarator: [
    (identifier) @name
    (array_declarator declarator: [(identifier) @name (array_declarator declarator: (identifier) @name)])
    (pointer_declarator declarator: [
      (identifier) @name
      (array_declarator declarator: (identifier) @name)
      (pointer_declarator declarator: (identifier) @name)
    ])
  ])) @definition.variable
  (#any-of? @_const "const" "constexpr")
  (#set! signature "line") (#set! trim ";"))

; 값이 있는 #define만 (include guard는 값이 없다). 인자 없는 것은 상수, 인자 있는 것은 매크로다
((preproc_def name: (identifier) @name value: (_)) @definition.variable (#set! signature "line"))
((preproc_function_def name: (identifier) @name) @definition.macro (#set! signature "line"))

(union_specifier name: (type_identifier) @name body: (_)) @definition.class

; 포인터·배열·함수 포인터 typedef
(type_definition declarator: [
  (pointer_declarator declarator: (type_identifier) @name)
  (array_declarator declarator: (type_identifier) @name)
  (function_declarator declarator: (type_identifier) @name)
  (function_declarator declarator: (parenthesized_declarator (pointer_declarator declarator: (type_identifier) @name)))
  (pointer_declarator declarator: (function_declarator declarator: (parenthesized_declarator (pointer_declarator declarator: (type_identifier) @name))))
]) @definition.type

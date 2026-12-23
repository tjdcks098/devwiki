; C++ 보충 쿼리 (기본 지원, DEC-089): 문법 패키지의 tags.scm 뒤에 이어 붙는다.
; tags.scm이 놓치는 함수를 더한다: 소속이 둘 이상인 정의('a::B::f'), 템플릿 소속('Pool<T>::get'), 특수화('f<int>'), 소멸자와 연산자.
; 소속 이름과 선언 전체의 범위는 언어 모듈이 정한다 (cfamily.ts의 declarationOf).
(function_declarator declarator: (template_function name: (identifier) @name)) @definition.function
(function_declarator declarator: [(destructor_name) (operator_name)] @name) @definition.function
(function_declarator
  declarator: (qualified_identifier
    name: [
      (identifier) @name
      (destructor_name) @name
      (operator_name) @name
      (template_function name: (identifier) @name)
      (qualified_identifier name: [
        (identifier) @name
        (destructor_name) @name
        (operator_name) @name
        (qualified_identifier name: [(identifier) (destructor_name) (operator_name)] @name)
      ])
    ])) @definition.method

; 클래스 상수
((field_declaration (type_qualifier) @_const declarator: (field_identifier) @name default_value: (_)) @definition.variable
  (#any-of? @_const "const" "constexpr")
  (#set! signature "line") (#set! trim ";"))

((alias_declaration name: (type_identifier) @name) @definition.type (#set! signature "text") (#set! trim ";"))
(concept_definition name: (identifier) @name) @definition.type

; 특수화('struct hash<Vec2>')와 밖에서 정의한 중첩 타입('class Outer::Inner')
[
  (class_specifier name: (_ name: [(type_identifier) @name (template_type name: (type_identifier) @name)]) body: (_))
  (struct_specifier name: (_ name: [(type_identifier) @name (template_type name: (type_identifier) @name)]) body: (_))
] @definition.class

; C# 보충 쿼리 (기본 지원, DEC-089): 문법 패키지의 tags.scm 뒤에 이어 붙는다.
; tags.scm은 점 없는 namespace만 잡는다. 'namespace A.B'도 module 심볼로 남긴다: using 해석이 선언한 namespace로 파일을 찾는다 (declared.ts).
(namespace_declaration name: (qualified_name) @name) @definition.module
(file_scoped_namespace_declaration name: (qualified_name) @name) @definition.module

; tags.scm에 없는 타입 선언. struct·record가 빠지면 그 안의 메서드가 소속 없이 최상위 이름으로 남는다
(enum_declaration name: (identifier) @name) @definition.enum
(struct_declaration name: (identifier) @name) @definition.struct
(record_declaration name: (identifier) @name) @definition.class
(delegate_declaration name: (identifier) @name) @definition.type

(constructor_declaration name: (identifier) @name) @definition.method
; 최상위 문장 파일(Program.cs)의 함수
(global_statement (local_function_statement name: (identifier) @name) @definition.function)

; 내용이 있는 프로퍼티만. { get; set; }은 필드와 같아 뽑지 않는다
((property_declaration name: (identifier) @name value: (arrow_expression_clause) @body) @definition.variable)
((property_declaration name: (identifier) @name accessors: (accessor_list (accessor_declaration body: (_))) @body) @definition.variable)

; 상수: const와 static readonly. 문서가 값을 인용한 상수를 연결하려면 색인에 있어야 한다
((field_declaration (modifier) @_const (variable_declaration (variable_declarator name: (identifier) @name))) @definition.variable
  (#eq? @_const "const")
  (#set! signature "line") (#set! trim ";"))
((field_declaration (modifier) @_a (modifier) @_b (variable_declaration (variable_declarator name: (identifier) @name))) @definition.variable
  (#any-of? @_a "static" "readonly") (#any-of? @_b "static" "readonly")
  (#set! signature "line") (#set! trim ";"))

; using 자리 (global using, using static, 별칭 포함)
(using_directive) @import

; C# 보충 쿼리 (기본 지원, DEC-089): 문법 패키지의 tags.scm 뒤에 이어 붙는다.
; tags.scm은 점 없는 namespace만 잡는다. 'namespace A.B'도 module 심볼로 남긴다: using 해석이 선언한 namespace로 파일을 찾는다 (declared.ts).
(namespace_declaration name: (qualified_name) @name) @definition.module
(file_scoped_namespace_declaration name: (qualified_name) @name) @definition.module

; using 자리 (global using, using static, 별칭 포함)
(using_directive) @import

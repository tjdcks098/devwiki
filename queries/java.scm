; Java 보충 쿼리 (기본 지원, DEC-089): 문법 패키지의 tags.scm 뒤에 이어 붙는다.
; package 선언은 module 심볼로 남긴다: import 해석이 선언한 package로 파일을 찾는다 (declared.ts).
(package_declaration [(scoped_identifier) (identifier)] @name) @definition.module

; import 자리
(import_declaration) @import

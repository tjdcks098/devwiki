; Python 심볼과 import 자리 (DEC-089, 캡처 규칙은 src/core/code/languages/query.ts).
; 최상위 def·class, 클래스 안 def('Class.method'), 대문자꼴 모듈 상수만 뽑는다. 함수 안과 if 블록 안 정의는 뽑지 않는다.
; 데코레이터가 붙으면 decorated_definition이 선언 범위다: 데코레이터가 바뀌어도 연결된 결정이 stale이 된다.
; 시그니처는 데코레이터를 뺀 'def 이름(인자) -> 반환'이다. 본문 앞 주석이 섞이지 않게 ":"에서 자른다.
; 공개 여부(__all__, 밑줄 이름)는 언어 모듈(python.ts)이 정한다.

((module
  [
    (function_definition name: (identifier) @name ":" @body) @definition.function
    (decorated_definition definition: (function_definition name: (identifier) @name ":" @body) @signature) @definition.function
  ]))

((module
  [
    (class_definition name: (identifier) @name ":" @body) @definition.class
    (decorated_definition definition: (class_definition name: (identifier) @name ":" @body) @signature) @definition.class
  ]))

((module
  [
    (class_definition
      name: (identifier) @owner
      body: (block
        [
          (function_definition name: (identifier) @name ":" @body) @definition.method
          (decorated_definition definition: (function_definition name: (identifier) @name ":" @body) @signature) @definition.method
        ]))
    (decorated_definition
      definition: (class_definition
        name: (identifier) @owner
        body: (block
          [
            (function_definition name: (identifier) @name ":" @body) @definition.method
            (decorated_definition definition: (function_definition name: (identifier) @name ":" @body) @signature) @definition.method
          ])))
  ]))

; 대문자꼴 모듈 상수 (문서가 값을 인용하는 대상). TypeScript와 같은 꼴이다
((module (expression_statement (assignment left: (identifier) @name) @signature) @definition.variable)
  (#match? @name "^[A-Z][A-Z0-9_]*[A-Z0-9]$")
  (#set! signature "line"))

; import 자리 (함수 안 포함). 대상 풀이는 언어 모듈이 한다
(import_statement) @import
(import_from_statement) @import

# C Step — 한 걸음씩 배우는 C

*Beej's Guide to C Programming* 2~13장의 주제 순서를 따라가는 한국어 C 학습 앱입니다. 정적 웹(GitHub Pages)으로 동작하며, 브라우저 안의 clang(WebAssembly)으로 C 코드를 실제로 컴파일·실행합니다.

## 로컬에서 열기
웹 워커와 WebAssembly 때문에 파일을 직접 열면(file://) 실행이 안 됩니다. 로컬 서버로 여세요.
```
python3 -m http.server 8000
# http://localhost:8000/            일반
# http://localhost:8000/?preview    검수용: 모든 Step 잠금 해제 (localhost에서만)
```

## 콘텐츠 작업
`AUTHORING.md` 참고. `tools/`는 배포에서 제외합니다.
```
node tools/build.js        # 원본 → 정답 인코딩
node tools/validate.js     # 자동 검수 (코드 실제 실행)
node tools/engine-test.js  # 컴파일러 엔진 단위 테스트
```

## 실행 환경의 한계
- clang 8.0.1, C11, `-O0 -Wall -Wextra`, UBSan trap 모드 (NULL 역참조·배열 범위·signed 오버플로·0 나누기 감지)
- 32비트 wasm: `sizeof(long) == sizeof(void*) == 4`
- stdin은 실행 전에 미리 입력한 값만 (대화형 입력 불가), 실행 제한 3초
- 정답 인코딩·진도 서명은 난독화 수준입니다. 서버 없이 완전히 막을 수는 없습니다.

## 라이선스·출처
- 원문: Beej's Guide to C Programming © Brian “Beej Jorgensen” Hall, CC BY-NC-ND 3.0 (예제 코드는 퍼블릭 도메인). 이 앱의 해설·문제는 새로 쓴 것입니다.
- vendor/wasm-clang: Ben Smith, Apache-2.0 (vendor/wasm-clang/LICENSE)
- vendor/codemirror: MIT · vendor/pretendard: SIL OFL 1.1

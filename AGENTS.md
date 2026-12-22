# AGENTS.md — inferd 개발/수정 가이드

에이전트와 개발자가 `inferd.js`를 고치거나 확장할 때 참고하는 문서입니다. 플레이어용 설명은 `README.md`에 있습니다.

## 1. 무엇인가

- **방치형(idle) 게임**입니다. 겉모습은 "LLM 서빙 클러스터 모니터"(k9s/htop 같은 터미널 대시보드)로 위장했습니다. 회사에서 IDE 터미널에 띄워 두고 하는 용도입니다.
- 파일은 **`inferd.js` 하나**입니다.
  - 의존성은 없고 Node 14 이상, CommonJS입니다. Node 14가 하한인 이유는 `fs.rmSync`와 `Atomics.wait`를 쓰기 때문입니다.
  - 일부러 단일 파일로 유지합니다. 회사 PC에 파일 하나만 복사해서 실행할 수 있어야 하므로, 파일을 나누거나 npm 의존성을 추가하지 마세요.
- 실행 방법
  - `node inferd.js`
  - 자체 점검: `node inferd.js --selftest`
  - Git Bash(mintty)에서는 `winpty node inferd.js`
- 터미널은 최소 73x18이어야 합니다. stdin과 stdout이 모두 TTY가 아니면 오류 메시지를 내고 종료합니다.

## 2. 위장 원칙 (수정할 때 반드시 지킬 것)

1. **게임 화면은 전부 영어 인프라 용어로 씁니다.**

   | 게임 개념 | 화면 용어 |
   |---|---|
   | 돈 | tokens |
   | 초당 수입 | throughput |
   | 건물 | pool / replica |
   | 구매 | scale / install |
   | 상점 | plugins |
   | 아이템 레벨 | version `N.0.0` |
   | 환생 | retrain |
   | 환생 포인트 | params |
   | 회차 | gen |

   "game", "level", "shop", "buy", "gold" 같은 단어는 화면에 쓰지 않습니다.
2. **한국어는 두 곳에만 씁니다.** 도움말(`?`)과 퀵스타트 패널입니다. 둘 다 사용자가 끌 수 있거나 잠깐만 보입니다.
3. **보스 키**는 `` ` ``와 Esc입니다. 누르면 가짜 `./gradlew test` 화면으로 바뀌고, 그동안에도 게임은 계속 진행됩니다. 위장 화면에는 게임 흔적(복귀 방법 안내 포함)을 절대 표시하지 않습니다.
4. 새 로그와 메시지는 진짜 서버 로그 형식을 따릅니다: `시각 레벨 [컴포넌트] 메시지`.

## 3. 파일 구조 (`inferd.js`의 `// ----` 구획 순서)

| 구획 | 내용 |
|---|---|
| 수치 | log10 수 체계: `ZERO`, `lg`, `add`, `sub`, `gte`, `fmt`, `fx`, `cnt` |
| 콘텐츠 | `POOLS`(건물 10종), `STEPS`(구매 단위), `PLUGINS`(상점 6종), `BURST_*` |
| 규칙 | 아래 목록 참고 |
| 저장 | `save`, `load`, `valid`, `slotFile` |
| 터미널 | ANSI 색, `wide`, `fit`, `paint`, `width`, `padW`, `wrap`, `dur`, `bar` |
| 로그 | `log()`(실제 이벤트), `noise()`(위장 잡음) |
| 위장 화면 | `SUITES`, `CASES`, `boss`, `bossStep`, `bossView` |
| `HELP` | 한국어 도움말 화면 (정적 배열) |
| 퀵스타트 | `TUT`(튜토리얼 단계), `tutCheck`, `guide` |
| 화면 구성 | 전역 상태(`S`, `slot`, `ui`, `M`), `menuView`, `poolTable`, `pluginTable`, `gameView`, `render` |
| 동작 | `startGame`, `persist`, `scale`, `install`, `batch`, `askRetrain` |
| 입력 | `KEYS`(이스케이프 시퀀스 → 이름), `JAMO`(한글 자모 → 영문 키), `onKey`, `menuKey`, `gameKey` |
| 메인 루프 | `loop`(200ms 간격), `exit`, `main` |
| `selftest` | assert 기반 자체 점검 |

규칙 구획에 있는 것:
- 상태와 마일스톤: `newState`, `milestones`, `nextMilestone`
- 생산량: `poolRate`, `baseRate`, `mult`, `tps`
- 비용과 구매: `costOf`, `maxBuy`, `buyPool`, `buyPlugin`, `autoscale`
- 재학습: `paramsTarget`, `paramsGain`, `nextParamAt`, `retrain`
- 진행: `tick`, `backfill`

파일 끝의 `module.exports`는 직접 실행하지 않고 `require`했을 때만 내보냅니다.

## 4. 핵심 규칙: 모든 양은 log10입니다

- `tokens`, `total`, `params`, 가격, 생산량은 전부 **log10(실제값)**으로 저장합니다. 이렇게 하면 double의 상한(1.8e308)이 없어져서 끝없이 커질 수 있습니다.
- 0은 `ZERO = -1e300`으로 나타냅니다. 유한값이라 JSON에 그대로 들어가고, `10 ** ZERO === 0`입니다.
- 연산 규칙
  - 곱셈은 `+`로 씁니다 (`lg(a) + lg(b)`).
  - 덧셈과 뺄셈은 `add(a, b)`와 `sub(a, b)`로 씁니다. `sub`는 결과가 음수면 `ZERO`를 돌려줍니다.
  - 비교는 `gte(a, b)`로 합니다 (1e-9 허용 오차).
  - 표시는 `fmt()`(SI 접미사, e33 이상은 `1.23e45`)와 `fx()`(배수와 정수용)로 합니다.
- **예외**: 건물 개수 `s.pools[i]`와 플러그인 레벨 `s.lv.*`는 일반 정수입니다.
- 새 수치를 추가하면 같은 규칙을 지키세요. `10 ** x`로 실제값을 꺼내는 것은 표시용이나 작은 값에만 씁니다.

## 5. 게임 상태 (`newState()`, 저장 파일 형식 그대로)

```js
{ v: 1, saved: 저장시각ms, gen: 회차, played: 누적플레이초,
  tokens: log10, total: log10(누적 획득, 재학습해도 유지), params: log10,
  pools: [정수 x10], lv: { flash, spot, hpa, sync, distill }, auto: hpa켜짐,
  burst: 남은초, tut: 퀵스타트 단계 인덱스 }
```

- 저장 파일은 `~/.inferd/slot-{1..3}.json`입니다. `save()`는 `.tmp`에 먼저 쓰고 rename합니다. Windows에서 백신 때문에 EPERM/EBUSY가 나면 25ms 간격으로 최대 20번 다시 시도합니다.
- `load()`가 기본값을 채워 주므로 **필드를 추가해도 예전 저장과 호환됩니다**.
  - 최상위 필드는 `Object.assign(newState(), d)`로, `lv`는 따로 병합합니다.
  - `pools` 길이는 `POOLS` 수에 맞게 0으로 채웁니다.
  - 그러니 새 필드는 `newState()`에 기본값과 함께 넣으면 됩니다. 중첩 객체를 추가하면 `lv`처럼 병합 코드도 추가해야 합니다.
- `valid()`는 핵심 숫자가 유한한지 검사합니다. 실패하면 저장을 거부하고, 불러올 때는 "corrupt" 오류를 냅니다.
- `POOLS` 순서를 바꾸거나 중간에 끼워 넣으면 **기존 저장의 개수가 다른 건물로 밀립니다**. 새 건물은 끝에만 추가하세요.

## 6. 게임 메커니즘 (실제 로직)

### 생산
`tps = Σ 건물별(개수 × 대당생산 × 2^마일스톤) × 2^flash × (1 + 0.02·params) × (burst ? 3 : 1)`

- 마일스톤은 개수 10, 25, 50 그리고 이후 50개마다 하나씩 붙습니다: `milestones = (n>=10)+(n>=25)+floor(n/50)`.
- `tick(s, dt)`는 burst 구간만 3배로 계산합니다. 루프의 dt는 음수가 되지 않게 0으로 자릅니다.

### 건물 비용
- n개를 가진 상태에서 k개를 더 사는 비용은 등비급수의 닫힌 식입니다: `c · r^n · (r^k − 1)/(r − 1) · 0.9^spot` (`costOf`).
- `maxBuy`는 닫힌 식으로 k를 구한 뒤 하나씩 줄여 가며 보정합니다.
- 화면에는 가진 건물 중 가장 높은 단계 + 2종까지만 보입니다 (`visiblePools`).

### 플러그인 (`PLUGINS`)
- 각 항목은 `{id, name, scope, desc, price(s,l), more(s,l), max?}`입니다. 레벨은 `s.lv[id]`에 저장됩니다.

| id | 효과 | 가격(실제값) | scope |
|---|---|---|---|
| flash | 생산 ×2^l | 1e3 × 100^l | ephemeral |
| spot | 건물 비용 ×0.9^l | 5e3 × 150^l | ephemeral |
| burst | 300초 동안 ×3 (`s.burst` 타이머) | max(100, 기본 tps × 150초) | 5m |
| hpa | 1초마다 `autoscale` | 5e4, max 1 | persistent |
| sync | 오프라인 효율 50% + 10%·l | 1e5 × 100^l, max 5 | persistent |
| distill | params ×1.25^l | 1e12 × 1000^l | persistent |

- `autoscale`은 건물과 ephemeral 플러그인 중 **가장 싼 것부터** 한 번 호출에 최대 500개까지 삽니다. burst와 persistent 플러그인은 사지 않습니다.

### 재학습 (`retrain`)
- 목표 params는 `10 · sqrt(total / 1e10) · 1.25^distill`입니다 (내림). 첫 param은 누적 1e8 토큰에서 생깁니다.
- 얻는 양은 `paramsGain = target − 현재 params`입니다.
- 재학습하면 tokens, pools(cpu-worker 1개로), flash, spot, burst를 초기화합니다. params는 `max(현재, 목표)`가 되고 gen이 1 올라갑니다. `total`은 초기화하지 않습니다.

### 오프라인 (`backfill`)
- 마지막 저장 후 10초 이상 지났으면 `기본 tps(burst 제외) × 지난 초 × (0.5 + 0.1·sync)`를 받습니다.
- 이어하기로 시작할 때 한 번만 적용합니다.

### 수동 배치 (Space, `batch`)
- 한 번에 `max(5, 현재 tps × 1초)`를 받습니다. 1초 쿨다운이 있고, 그 안에 다시 누르면 429 로그만 남습니다.

### 밸런스 기준
POOLS 가격 간격은 시뮬레이션으로 맞췄습니다. 하루 9시간 켜 두는 패턴 기준 결과는 이렇습니다.
- 1일차: hpa 약 2~3분, gpu-a100 약 13분, gpu-h100 약 46분, 6종까지 열림
- 2일차: 나머지 4종이 열림
- 이후: 하루에 약 0.5자릿수(약 3배)씩 느리게 성장
- 상시 켜 두면 약 21시간에 모든 건물이 열림

가격이나 배율을 바꾸면 이 곡선이 크게 흔들립니다. 바꾸기 전에 아래 9장의 방법으로 시뮬레이션하세요.

## 7. 실제 기능 vs 위장용 장식

**실제 (게임 상태를 반영하거나 바꿈)**

| 위치 | 항목 |
|---|---|
| 상단 제목줄 | `slot-N`, `gen-N`, `hpa on/off/n/a`, `burst m:ss` |
| 지표줄 | TOKENS, THROUGHPUT, PARAMS(+%), RETRAIN(+획득량) |
| 건물 표 | 전부: READY, TOK/S, SHARE, SCALE(초록 = 살 수 있음), STATUS(Running = 보유) |
| 플러그인 표 | 전부 (VERSION = 레벨, latest = 최대) |
| 표 아래 한 줄 | 선택 항목 설명 또는 `ui.note`(오류/안내) |
| 퀵스타트 패널, 메뉴/슬롯 요약, 확인 질문(y/N) | 전부 |

실제 이벤트를 남기는 로그:

| 로그 | 발생 시점 |
|---|---|
| `[scheduler] scaled ...` | 수동 구매 |
| `[hpa] scaled ...` | 자동 구매 |
| `[<건물>] tensor-parallel degree up` | 마일스톤 달성 |
| `[plugins] installed ...` / `burst-capacity on` | 플러그인 구매 |
| `[gateway] POST /v1/batch 200/429` | Space |
| `[checkpoint] saved / restored ... backfilled / save failed` | 저장, 이어하기, 저장 실패 |
| `[trainer] model gen-N deployed` | 재학습 |
| `[hpa] autoscaling enabled/disabled` | `a` 키 |
| `[quickstart] step N/9 done ...` | 퀵스타트 단계 완료 |
| `[inferd] control plane ... started / workspace slot-N attached` | 게임 시작 |

**장식 (진행과 무관)**

| 항목 | 설명 |
|---|---|
| 버전 `3.8.1`, `prod-apne2`, `up`, 시계 | 고정 문자열이거나 세션 시간과 현재 시각일 뿐 |
| CPU / MEM / GPU / NET 막대 | `M` 객체가 무작위로 오르내림. **예외: burst 중에는 GPU가 99%로 고정** |
| `noise()` 로그 | `scheduler batch #`, `chat/completions`, `kv-cache`, `router`, `healthz`, `p99 SLO WARN`, `embeddings 429`, `CUDA OOM ERROR`. 매 루프 35% 확률로 생깁니다. `[metrics] throughput=`만 실제 tps를 보여 줍니다 |
| pod 이름 | 보유한 건물 이름 + 무작위 hex |
| 보스 화면 | gradle 출력, 진행 막대, 테스트 수(1284개를 채우면 BUILD SUCCESSFUL 후 반복) 전부 가짜. 게임 진행은 그대로 계속 |
| 메뉴 상단 | `node 버전 / 플랫폼`은 실제 값이지만 꾸밈용 |

## 8. UI와 렌더링 제약

- **ASCII만 씁니다** (한국어 문장은 예외). 한국어 터미널에서는 박스 문자(`─│┌`), 화살표(`↑↓→`), `·` 같은 East-Asian Ambiguous 폭 문자가 2칸으로 그려져 레이아웃이 깨집니다. 구분선은 `-`, 화살표는 `->`로 씁니다.
- 폭 계산
  - 한글과 CJK는 2칸으로 셉니다 (`wide`, `width`).
  - 색 코드가 섞인 문자열은 `fit(s, w)`로 자릅니다. 색은 보존하고 폭을 정확히 w로 맞춥니다.
  - 한국어 표 정렬은 `padW`, 줄바꿈은 `wrap(text, w)`(띄어쓰기 단위)를 씁니다.
  - `String.padEnd`는 한글 폭을 모르므로 영어에만 씁니다.
- `dims()`는 실제 너비보다 1 작은 값을 돌려줍니다. 마지막 칸을 비워 자동 줄바꿈을 막기 위해서입니다.
- `paint()`는 바뀐 줄만 다시 그립니다(diff 렌더링). 화면은 항상 "H줄짜리 문자열 배열"로 만들면 됩니다.
- 게임 화면(`gameView`) 줄 순서:

  | 순서 | 줄 |
  |---|---|
  | 1 | 제목줄(반전 색) |
  | 2 | 지표줄 |
  | 3 | CPU/MEM/GPU 막대 (H ≥ 24일 때만) |
  | 4 | 빈 줄 |
  | 5 | 표 머리 |
  | 6 | 표 행 |
  | 7 | 설명/노트 한 줄 |
  | 8 | 퀵스타트 패널 (남은 자리 안에서) |
  | 9 | 구분선 |
  | 10 | 로그 (남는 줄 전부) |
  | 11 | 하단 키 안내 |

  줄을 추가할 때는 H=18, W=72에서도 하단 안내가 밀려나지 않는지 확인하세요.
- 하단 키 안내는 폭이 좁으면 오른쪽부터 잘립니다. 81칸에서 `` <`> tests ``까지 보이도록 순서를 정해 두었습니다.

## 9. 입력

- stdin은 raw 모드로 받습니다. 정규식 `/\x1b\[[\d;]*[A-Za-z~]|\x1bO.|[\s\S]/gu`로 토큰을 나누고, `KEYS` → `JAMO` → 원래 문자 순서로 변환해서 `onKey`에 넘깁니다.
- `JAMO`는 한/영 키가 한글 상태일 때 눌린 자모를 두벌식 영문 키로 바꿉니다 (`ㅌ` → `x`). 새 영문 키를 추가해도 자동으로 대응됩니다.
- 게임 키

  | 키 | 기능 |
  |---|---|
  | up/down/j/k | 선택 |
  | enter, 1~0 | 구매 |
  | tab/p | 화면 전환 |
  | x | 구매 단위 |
  | a | hpa 켜기/끄기 |
  | r | 재학습 |
  | space | 수동 배치 |
  | w | 저장 |
  | t | 퀵스타트 |
  | ? | 도움말 |
  | `` ` ``/esc | 보스 화면 |
  | q | 저장 후 메뉴 |
  | ctrl-c | 저장 후 종료 |

  비어 있는 키 예: `s`, `d`, `f`, `g`, `h`, `l`, `n`, `m`, `b`, `c`, `v`, `z`, `e`, `i`, `o`, `u`, `y`. `y`는 확인 질문에서 쓰므로 피하세요.
- 키 처리 우선순위:
  - `ui.ask`(y/N 질문)가 가장 먼저입니다.
  - 그다음 보스 화면입니다. 보스 화면에서는 `` ` ``와 Esc만 받습니다.
  - 그다음 도움말입니다. 아무 키나 누르면 닫힙니다.
  - 마지막으로 일반 키입니다.
- 새 키를 추가하면 `gameKey`, `HELP` 표, `README.md` 키 표를 함께 고치세요.

## 10. 퀵스타트 (`TUT`)

- 각 단계는 `[제목, 설명, goal(s) => 목표 문자열, done(s) => bool]`입니다.
- `s.tut`가 현재 단계 인덱스이고 저장됩니다. `TUT.length` 이상이거나 잘못된 값이면 가이드를 숨깁니다.
- `tutCheck(s)`는 `loop`와 `startGame`에서 호출됩니다. 현재 단계가 완료됐으면 다음으로 넘기고, **이미 충족된 단계는 연속으로 건너뜁니다**. 그래서 예전 저장도 맞는 단계로 이어집니다.
- 행동 이벤트(보스 화면에 들어갔다 나오기, 수동 저장)는 `ui.seen`에 기록합니다. 저장되지 않고 게임을 시작할 때마다 초기화됩니다.
- `t` 키는 단계가 남아 있으면 끝으로 보내 가이드를 숨기고, 끝났으면 0으로 되돌려 다시 시작합니다.
- 단계를 추가하거나 바꿀 때 확인할 것:
  - 설명이 81칸에서 2~3줄 안에 들어가는지
  - goal 문자열이 W=72에서 잘리지 않는지
  - selftest의 `assert.strictEqual(g.tut, 3)`가 여전히 맞는지

## 11. 확장 레시피

- **건물 추가**: `POOLS` **끝에** `[이름, 기본가격, 대당 tok/s, 가격증가율]`을 추가합니다. 이전 건물과 가격 간격을 비슷하게 맞추세요 (가격은 약 300~1000배, 생산은 약 15~20배). 표 높이가 늘어나므로 H=18에서 화면을 확인하세요.
- **플러그인 추가**: `PLUGINS`에 객체를 추가하고 `newState().lv`에 id를 넣습니다. 효과는 `mult`, `discount`, `paramsTarget`, `backfill` 중 맞는 곳에 반영합니다. ephemeral이면 `retrain()`에서 0으로 초기화합니다. 숫자키 1~0이 행 번호이므로 10개를 넘기면 일부는 키로 바로 살 수 없습니다.
- **새 저장 필드**: `newState()`에 기본값을 넣으면 됩니다. 호환성은 5장을 참고하세요.
- **2차 환생(prestige 2층)** 같은 큰 확장: `retrain`과 같은 구조로 함수를 하나 만들고, 유지할 것과 초기화할 것을 명시하세요. 상단 지표줄은 거의 가득 차 있으니 표시할 자리부터 정하세요.
- **새 위장 로그**: `noise()`의 확률 구간에 끼워 넣으면 됩니다. 실제 이벤트는 반드시 `log()`로 남깁니다.

## 12. 테스트

- `node inferd.js --selftest`는 수학, `fmt`, 마일스톤, `maxBuy` 경계, burst tick, 재학습, 퀵스타트 단계 건너뛰기, `wrap`, 저장·불러오기 왕복을 검사합니다. 저장은 30번 연속으로 덮어써서 Windows 파일 잠금 문제도 확인합니다. 임시 폴더를 쓰므로 실제 저장은 건드리지 않습니다. **수정 후 반드시 실행하세요.**
- 화면과 키 흐름 확인
  - TTY가 없는 환경에서는 소스를 읽어 아래처럼 내부 스코프에서 실행합니다.
    ```js
    new Function('require', 'process', src + body)
    ```
  - `process.stdout`은 `{columns, rows, isTTY: true, write(){}, on(){}}` 같은 가짜 객체로 바꿉니다.
  - 그 상태에서 `onKey()`를 호출해 키 입력을 흉내 내고, `gameView()`, `menuView()`, `bossView()`의 결과를 `fit` 기준 폭으로 검사합니다. 73x18, 81x24, 101x30 크기를 모두 보세요.
  - 단, `saveDir`를 임시 폴더로 바꾼 뒤 실행해야 합니다.
- 밸런스: 같은 방식으로 `tick(s, 1)`, `autoscale`, `retrain`을 몇 시간에서 며칠 치 반복하면서 건물이 처음 열리는 시각과 재학습 시각을 출력해 비교합니다.
- 아직 실제 대화형 터미널에서 눈으로 검증한 기록은 없습니다. 렌더링을 크게 바꾸면 실제 터미널에서도 확인하세요.

# oxlens-demo

OxLENS 홈페이지 겸 데모 사이트. 홈 · 데모(에코(음성 · 영상) · 음성무전 · 화상회의 · 쿵쿵따) · 게임(링크)를 한 사이트로 둔다.

## 저장소 지도

| 폴더 | 내용 |
|---|---|
| `site/` | 정적 페이지(TypeScript · 프레임워크 없음). `index.html` 홈 · `demo/` 데모 목록과 데모마다 한 페이지 · `play/` 게임 카드 목록. `src/catalog.ts` 가 데모 · 게임 목록의 단일 출처, `src/dash/` 가 모든 데모 공통의 성능 계기판(상태 띠 · 상세 · 공식 기준 판정) |
| `server/` | 앱 서버 `server.mjs`(Node 18 이상 · 의존성 없음). 정적 파일 · `POST /token`(토큰 발급 · 방 만들기 — 에코는 봇 방 `bot:"echo"` · 채팅 공간 마련) · `--https`(폰용 · hub 접속점 중계). API 비밀은 여기에만 둔다 |

## SDK 들여오기

웹 SDK 는 공개 배포본(`oxlens-sdk-web/dist`)만 쓴다. 들여오는 길은 **경로 의존** 하나다.

```json
"dependencies": { "@oxlens/sdk": "file:../oxlens-sdk-web" }
```

- `npm install` 이 `node_modules/@oxlens/sdk` 를 형제 저장소 `../oxlens-sdk-web` 로 잇는다. SDK 의 `package.json` 이 `main` · `types` 를 `dist/` 로 가리키므로 페이지는 `import { createClient } from '@oxlens/sdk'` 로 공개 표면만 본다. SDK 내부 경로(`src/` · `dist/domain/…`)는 쓰지 않는다.
- SDK 는 npm 에 올라가 있지 않고(`private`) `dist/` 는 SDK 저장소에서 git 에 들지 않는다. 그래서 먼저 SDK 를 짓는다 — `cd ../oxlens-sdk-web && npm run build`.
- 짓기(`vite build`)가 SDK 를 페이지 묶음에 넣는다. 배치하는 곳(Pi 등)에는 `build/` 와 `server/` 만 있으면 되고 SDK 저장소는 없어도 된다.

## 로컬에서 한 벌 띄우기(PC · 폰 확인용)

hub(+ sfud · 봇 유닛 oxbotd) · 앱 서버를 명령 하나로 띄우고 내린다(`scripts/local.mjs` · 의존성 없음). 설정 · 로그는 `.local/`(git 밖)에 둔다.

**처음 한 번 — 짓기**(형제 저장소 셋이 `~/repository/oxlens/` 아래 나란히 있다고 본다)

```bash
cd ../oxlens-sdk-web && npm install && npm run build
```

```bash
cd ../oxlens-sfu && cargo build -p oxhubd -p oxsfud
```

`oxhubd` 를 지으면 채팅 공간을 만드는 시험 도구 `chat_seed` 도 같이 생긴다(`target/debug/chat_seed`). 없으면 화상회의가 채팅 없이 뜬다.

```bash
npm install
```

폰으로 볼 때만(https 인증서):

```bash
brew install mkcert && mkcert -install
```

**띄우기** — 띄운 창에 붙어 있다. 사이트(`vite build`)는 매번 짓는다(빠름 · 건너뛰려면 `node scripts/local.mjs up --no-build`). hub · sfud · oxbotd 는 짓지 않고 `../oxlens-sfu/target/debug/` 의 것을 쓴다(`cargo build -p oxhubd -p oxsfud -p oxbotd`).

PC 만:

```bash
npm run local
```

PC + 폰(https · LAN IP):

```bash
npm run local:https
```

**내리기** — 띄운 창에서 Ctrl+C. 다른 창에서는:

```bash
npm run local:down
```

| 무엇 | 포트 · 주소 | 바꾸기 |
|---|---|---|
| 앱 서버(사이트) | `5590` — `npm run local` 은 `http://localhost:5590` · `local:https` 는 `https://<LAN IP>:5590`(띄우면 화면에 찍힌다) | `PORT` |
| hub | `127.0.0.1:1984` · 접속점 `/media` — 2층 시험(oxe2epy · 1974~1976)과 겹치지 않게 | `LOCAL_HUB_PORT` |
| sfud | 제어 `127.0.0.1:50091` · 미디어 UDP `20031`(LAN IP 로 연다) | `LOCAL_SFU_GRPC_PORT` · `LOCAL_SFU_MEDIA_PORT` |
| hub 내부 버스 | `127.0.0.1:7491` | `LOCAL_BUS_PORT` |
| 봇 유닛(oxbotd · 에코 데모) | 제어 `127.0.0.1:50291` | `LOCAL_BOT_GRPC_PORT` |
| 채팅 저장소 | `.local/data/chat.db`(sqlite) — hub `[chat] db` 와 앱 서버 `chat_seed` 가 같은 파일을 쓴다 | — |
| 로그 | `.local/log/hub.out` · `app.out`(띄울 때마다 새로 · 직전 실행은 `*.prev.out`) | — |

**폰에서 보기**(`npm run local:https`)
- PC 와 같은 와이파이에서 띄운 화면에 찍힌 `https://<LAN IP>:5590` 으로 들어간다(공유기가 IP 를 바꾸면 달라진다).
- 인증서 경고가 뜨면 한 번 넘기거나, CA 인증서 `https://<LAN IP>:5590/ca.crt` 를 받아 깐다.
  - iPhone: 받은 뒤 설정 › 일반 › VPN 및 기기 관리에서 프로파일 설치 → 설정 › 일반 › 정보 › 인증서 신뢰 설정에서 켠다.
  - Android: 설정의 보안(암호화 및 사용자 인증 정보) › 인증서 설치 › CA 인증서(기종마다 메뉴 이름이 다르다).
- 맥 방화벽을 켜 두었으면 `node`(5590)와 `oxsfud`(UDP 20031)의 들어오는 연결을 허용해야 소리가 오간다.
- 마이크 · 카메라는 https 에서만 열린다 — 폰은 `local:https` 로만 된다.
- 음성무전 · 화상회의는 방에 들어간 뒤 「초대하기」를 펴면 링크와 QR 이 있다. 다른 폰으로 QR 을 비추거나 링크를 보내면 같은 방에 든다.

## 말끝 처리(에코 · 음성무전)

부장님 Android Chrome 판(20261129 · 31회 · `.local/log/diag.boss-1.jsonl` · `echo-ogg/boss-1/`) 실측으로 두 곳을 고쳤다.

| 증상 | 실측 | 고친 것 |
|---|---|---|
| 마지막 음절 잘림 | 봇이 받은 말 31 중 25 가 말 도중에 끝남(마지막 20ms 가 최대의 −20dB 안) · 폰은 놓기 8~72ms 앞까지 보냄 · 보낸 = 봇 받음 = 받은 → 망 손실 아님. SDK 가 놓는 순간 마이크를 끊는다(`replaceTrack(null)` · 의도된 계약) | SDK 가 손을 뗀 뒤 말끝 300ms(`pttTailMs`)를 보내고 놓는다(SDK:RULE-FLR-TALK-TAIL · 20261130 — 그동안 발언권은 `has_permission` · 다시 누르면 말을 잇는다). 데모 쪽 이어 보내기(`tail.ts` · 마이크 크기 기준 · 20261129)는 걷었고 페이지는 `ptt.release()` 만 부른다 |
| 끝의 코맹맹이 · 쇠소리 | 되울림이 끝난 뒤 1초 안에 듣는 쪽이 소리 있는 메움을 160~530ms(가운데 430ms) 냄 — 스트림이 말 도중 끊기면 NetEQ 가 마지막 소리를 늘여 메운다 | 봇이 되울림 끝에 Opus 무음 프레임(0xF8 0xFF 0xFE) 다섯을 붙인다 — 맥 측정 가운데 436 → 32ms. 선례: Discord 음성 봇 규약(멈추기 전 무음 다섯 프레임 — Opus 보간 방지) |

음성무전 페이지도 같다(half duplex 만 — full duplex 는 놓을 발언권이 없다). 회수 · 퇴장이면 SDK 가 말끝 없이 곧바로 놓는다. 말끝 300ms 뒤에도 말이 이어지던 판은 듣는 쪽 끝 메움이 남을 수 있다(무전에는 무음 프레임을 붙일 봇이 없다).

음성무전 버튼 · 상태 글자는 SDK 발언권 상태를 그대로 보인다 — 손을 뗐는데 아직 `has_permission`(SDK 가 말끝을 보내는 중)이면 「말하는 중 · 마무리」, 놓는 중(`pending_release`)은 「놓는 중」. 놓는 중에 누르면 SDK 가 그 누름을 버리므로(규격 `press_drop`) 페이지가 손이 눌린 채면 쉬는 상태로 돌아온 즉시 누름을 넣는다(「놓는 중 · 이어서 요청」). 거절 · 회수로 끝났는데 손이 눌려 있으면 「손을 떼고 다시 누르세요」. 손가락 눌림은 버튼 테두리로만 보인다. 진단 판은 버튼 사건 · 발언권 상태 · 화면 상태를 ms 시각으로 `diag.jsonl` 에 남긴다(`kind: ptt-ui`).
듣는 쪽은 발언권이 늘 `no_permission` 이라 SDK `speaker` 사건(방의 지금 화자)을 함께 본다 — 남이 말하는 중이면 「듣는 중 · 이름」 · 버튼 「누르면 대기」, 아무도 안 말하면 「말할 수 있음」 · 「누르고 말하기」.

## 에코 품질 확인(`npm run check:echo`)

로컬 한 벌(`npm run local` 또는 `local:https`)을 띄운 상태에서 돈다. 주소는 `.local/log/app.out` 에서 읽는다(다른 곳이면 `-- --app <URL>`). 판정은 듣는 브라우저 끝에서 한다.

```bash
npm run check:echo
```

- 재료 둘(`-- --material tone|speech|both`, 기본 both — 재료마다 브라우저를 따로 띄운다): 연속 음(440Hz · DTX 안 탐) 1 · 3 · 8 초(`--lengths`) · 쉼이 든 말소리(맥 `say` 한국어 · 말 사이 0.8~1.5s 쉼 · 없으면 음절 꼴 음 묶음) 3 · 8 초(`--speech-lengths`). 무전 프로필은 DTX(`usedtx=1`)라 말소리 재료가 실제 말과 같은 쉼 길을 탄다.
- 페이지의 송신 · 수신 오디오에 인코딩 프레임 통과 변환(`RTCRtpScriptTransform` — 프레임은 그대로 넘기고 RTP 시각 · seq · 크기만 읽는다)을 걸어, 누르는 동안 보낸 프레임과 돌아온 되울림 프레임을 견준다.
- 기준 — 하나라도 넘으면 종료 코드 1: 길이(RTP 시각 범위) 차 ≤ 20ms · 프레임 수 같음(처음 · 끝 잘림 없음) · 되울림 안 seq 끊김 0 · RTP 시각 역행 · 제자리 0 · 빈 프레임(페이로드 0 바이트) 0 · 쉼(seq 는 이어지고 RTP 시각만 > 40ms 뛴 곳 = DTX)은 보낸 쪽 쉼과 하나씩 맞음(수 같음 · 쉼마다 차 ≤ 20ms) · 콘솔 오류 0. 연속 음 재료인데 보낸 쪽에 쉼이 있으면 재료가 틀린 것으로 실패.
- 보낸 쪽은 변환이 인코더 출력을 다 보므로 DTX 동안의 0 바이트 프레임(망에 안 나감)은 뺀다.

## AI 대화(`/demo/talk/` · `npm run check:talk`)

탭해서 한국어로 말하면 AI 가 발언권을 잡고 답한다(context `202612/20261205a`). 코어 소스는 건드리지 않고 에이전트 브리지(`oxbridge-ai`)와 aidemo 모델 감싸개만 쓴다.

| 조각 | 위치 | 하는 일 |
|---|---|---|
| 대화 서비스 | `talk/agent/` · `../oxlens-labs/aidemo/.venv` | 페이지 SSE(`/talk/events` — 열린 동안 그 방에 브리지를 띄우고 닫히면 10초 뒤 내림) · 브리지 이음매 WS(턴 → Qwen3-ASR 0.6B → LLM → Supertonic 3(첫 조각 쉼표 · 문장 앞 무음 잘라냄 · `TALK_TTS=qwen` 이면 Qwen3-TTS) · 진단 판은 턴 · 답 소리를 `.local/talk-wav/` 에) · 한 방씩(다른 방은 줄을 선다) |
| LLM | aidemo `llm.sh qwen35` → llama.cpp `llama-server` | Qwen3.5-4B Q4_K_M · 한 슬롯 |
| 브리지 | `../oxlens-sdk-peer/target/debug/oxbridge-ai` | 방마다 하나(계정 `ox_k_bot` · participant_type 2 · 오디오만 · 발언 요청 허용) |
| 페이지 | `site/src/demo/talk.ts` · `talk.css` | 탭 PTT · 상태 · 주고받은 글 줄 · 지연(허가 · 멈춤 → AI 첫 음성 · 서버 몫 ASR · LLM 첫 문장 · TTS 첫 조각) |

- `npm run local` 이 aidemo venv · 브리지 · `llama-server` · Qwen3.5-4B GGUF 가 다 있으면 LLM 서버(`llm.out` · 8092)와 대화 서비스(`talk.out` · 5592 · WS 8767)를 띄운다. 설치는 `../oxlens-labs/aidemo/README.md` 「설치」.
- 메모리 — 세 모델을 함께 올리면 약 7GB 를 더 쓴다(context `202611/20261112h` §4).
- `npm run check:talk` — 가짜 마이크(맥 `say -v Yuna` 문장)로 ①AAA 세 턴(둘째 턴은 앞 말을 묻는다) ②BBB 가 줄을 서고 AAA 가 나가면 차례가 오는지 ③BBB 가 나간 뒤 차례인 방 · 브리지 프로세스 0. `-- --shots <폴더>` 로 장면 사진.
- 로그: `.local/log/talk.out`(들은 말 · 답 · 지연 — JSON 줄) · `talk-bridge-<방>.out`.

## 쿵쿵따(`/demo/kkt/` · `npm run check:kkt` · 20261205 보류)

목록에서 내렸다(페이지는 주소로 열린다). 띄우려면 `node scripts/local.mjs up --kkt`.

KBS 「공포의 쿵쿵따」 꼴의 「낱말 + 쿵쿵따」 네 박자 끝말잇기다(설계 context `202612/20261204a` · 진행 `20261204b`). 코어(서버 · SDK) 소스는 건드리지 않고 확장 영역만 쓴다.

| 조각 | 위치 | 하는 일 |
|---|---|---|
| 심판(3rd) | `kkt/referee/` · `kkt/.venv`(eclipse-zenoh 1.10.1) | HOOK 입구(zenoh · mTLS)로 입퇴장 · 발언권 사실 구독, 차례마다 `floor_request` 권한 ctl, 박자 시계 · 판정(사전 · 끝말 · 글자 수 · 두음법칙 · ASR 근사), 화면용 SSE, 방마다 브리지 띄우기 |
| AI 서비스 | `kkt/ai/` · `../oxlens-labs/aidemo/.venv` | 브리지 이음매 WS — 사람 턴 받아쓰기(Qwen3-ASR 0.6B) → 심판 · AI 차례에 사전에서 낱말을 골라 말하기(Supertonic 3 — 합성 음성임을 화면에 밝힌다) |
| 브리지 | `../oxlens-sdk-peer/target/debug/oxbridge-ai` | 방마다 하나(심판이 띄우고 내림) |
| 사전 | `kkt/data/words.tsv` | 표준국어대사전 표제어 두 · 세 글자 명사 17만 9천(`kkt/tools/build_words.py`) · 둘째 칸 친숙도(`kkt/tools/rank_words.py`) |
| 페이지 | `site/src/demo/kkt.ts` · `kkt.css` | 반원 좌석(사람마다 색 방석) · 지휘봉 · 북(WebAudio · 심판 시각 맞춤) · 낱말 칸 줄 · 제 마디 자동 누름/놓음 |

- `node scripts/local.mjs up --kkt` 가 `kkt/.venv` 가 있으면 심판을, aidemo venv · 브리지까지 있으면 AI 서비스도 띄운다. 처음 한 번: `python3.12 -m venv kkt/.venv && kkt/.venv/bin/pip install eclipse-zenoh==1.10.1`. 사전 원본(`kkt/data/raw/kr_korean.csv`)은 git 밖 — 다시 지을 때만 필요하다.
- 시험 PKI(CA · hub · `ox_k_kkt`)는 `.local/pki/` 에 openssl 로 짓는다(있으면 그대로).
- 심판 판정 시험: `kkt/.venv/bin/python -m unittest discover -s kkt/tests`.
- `npm run check:kkt` — 브라우저 둘(1280 · 375)의 마이크를 WebAudio 로 바꿔 끼우고 맥 `say -v Yuna` 로 지은 낱말을 제 마디에 흘린다. ①사람 둘 — 셋째 마디까지 잇고 BBB 가 일부러 끝말을 어기면 chain 으로 걸리는지 · 다음 판을 BBB 가 여는지 ②사람 둘 + AI — 여섯 마디가 이어지는지 · 가로 넘침 0 · 콘솔 오류 0. `-- --shots <폴더>` 로 장면 사진.
- 로그: `.local/log/kkt-referee.out`(판정 · ctl · 사실 · 브리지 — JSON 줄) · `kkt-ai.out`(받아쓰기 · AI 낱말) · `kkt-bridge-<방>.out`.

## 영상 칸 확인(`npm run check:tiles`)

로컬 한 벌이 떠 있는 상태에서 돈다(주소는 `.local/log/app.out` · 다른 주소는 `-- --app <URL>`). 보내는 쪽 영상은 세로 720×1280 캔버스(폰 대신), 판정은 받는 브라우저의 칸에서 한다.

| 경우 | 기준 |
|---|---|
| 화상회의 · 375×600 · 셋째가 늦게 들어 칸 하나가 화면 밖 | 그 칸은 「영상 불러오는 중」(「카메라 꺼짐」 아님 · 칸 크기 그대로) → 스크롤해 보이면 다시 돈다 → 밖으로 갔다 와도 돈다 |
| 같은 형상, 칸이 다 보임(대조군) | 처음부터 다 돈다 |
| 칸 모양 · 세로 원본 | 칸 모양은 원본과 무관하게 한 가지(375 폭 3:4 · 넓은 화면 16:9) · 세로 원본 잘림 없음(contain · 보이는 몫 1) · 남는 곳은 같은 영상 흐린 바탕 |
| 상대가 카메라 끄고 켜기 | 끄면 「카메라 꺼짐」(이때만) · 켜면 돈다 — 그사이 칸이 화면 밖으로 밀려 쉬었다 와도 |
| 칸이 다 보일 때 카메라 끄고 켜기 | 꺼짐 동안 「카메라 꺼짐」이 칸을 덮고 줄을 내리지 않는다(같은 트랙) · 켜면 그림(밝기)이 1500 ms 안에 — 걸린 ms 를 찍는다 |
| 음성무전 영상 줄 | 화면 밖으로 밀어도 칸을 지우지 않고, 돌아오면 다시 돈다 |
| 공통 | 콘솔 오류 0 · 가로 넘침 0 |

영상 칸 모양: 원본과 무관하게 한 가지(좁은 화면 3:4 두 칸씩 · 넓은 화면 16:9 · 음성무전 줄도 같다). 원본은 잘라 채우지 않고 맞춰 넣고(contain — 잘라 채우면 세로 원본이 가운데 4 할만 2 배 넘게 확대돼 뭉개져 보였다), 원본과 칸 모양이 다르면 남는 곳에 같은 MediaStream 을 흐리게 깐다(`.tile-bg` — 받는 디코딩은 하나 그대로 · 맥 실측 디코딩 프레임/초 같음). 주소에 `?blur=0` 이면 흐린 바탕 대신 검은 띠(그리기 비용 A/B — `npm run diag:video` 의 「그리기 비용」 표). 칸을 누르면 그 칸만 원본 모양 그대로 크게(다시 누르면 돌아간다). 다시 받아 첫 프레임 전까지는 「영상 불러오는 중」.

화면 밖 칸: SDK `adaptiveStream` 은 안 보이는 칸을 `paused` 로 요청하고 서버는 그 줄을 내린다. SDK 는 내가 멈춘 줄을 잃어도 핸들 · 보기 관찰을 남기고 다시 보이면 같은 핸들로 받는다(SDK:RULE-TRK-RECV-PAUSE · 20261130) — 그동안 칸은 「영상 불러오는 중」이다. 그래서 데모의 「다시 받는 중」 · 자체 IntersectionObserver · `setLayer({ paused: false })` 재시도는 걷었다(20261130 · 걷은 판 `check:tiles` 20/20 세 번). 줄 경쟁에서 밀린 영상(`trackUnreachable`)은 「영상 없음」으로 두고, 서버가 줄을 다시 주면 새 핸들로 붙는다. `tiles.ts` 는 video 요소를 숨기지 않는다(숨기면 SDK 가 「안 보임」으로 보고 쉬게 한다) — 꺼짐 · 불러오는 중은 불투명한 얼굴 칸이 덮는다. 덮기를 남긴 까닭: 숨기면 다시 켤 때 줄을 다시 받고 키프레임을 기다려 그림이 늦다(`check:tiles` ⑦ A/B — 숨김 673 · 717 ms ↔ 덮기 112 ~ 114 ms).

## 영상 진단 · 코덱 A/B(로컬 판만)

로컬 판(`npm run local` · `local:https` — 진단 켜짐)의 화상회의는 5초마다 영상 기록(`kind:'video'`)을 `.local/log/diag.jsonl` 에 남긴다(`site/src/diag/video.ts`): 보내는 층마다 인코더 이름 · kbps 대 target · fps · 평균 QP · 프레임당 인코딩 ms · qualityLimitationReason 과 그 5초 중 cpu · bandwidth 제한 몫, 받는 쪽은 디코더 이름 · 받은 해상도 · freeze · 손실 · 그린 크기(원본 1px 당 장치 px · 보이는 몫).

- **코덱 고르기** — 방 코드 끝을 `-vp8` 또는 `-h264` 로 하면 앱 서버가 그 영상 코덱으로 방을 만든다(방 만들기 `media_codecs` · 방 속성이라 방이 사는 동안 그대로). 화면 위에 `Video codec VP8 · room … (local diagnostics)` 가 보인다. 진단 판이 아니면 이름만 다르고 기본(H264) 방이다.
- **표로 보기** — `npm run diag:video`(지난 30분) · `npm run diag:video -- --since 10 --room meet-<코드>`. 방(= 코덱)마다 보내는 쪽 · 받는 쪽 표를 낸다(값은 5초 줄들의 중앙값).
- ★평균 QP 는 코덱마다 척도가 다르다 — H264 0~51 · VP8 0~127. 두 코덱의 QP 를 서로 견주지 말고 같은 방 안에서만 읽는다.
- **초 단위 · 구간** — 같은 진단이 1초 표본(`kind:'video-sec'` — 보내는 층마다 그 1초의 평균 QP · kbps · fps · 제한 사유, 받는 쪽마다 디코딩 fps · freeze · 디코더 이름)도 남긴다. 화면 위 코덱 줄 끝의 **Mark** 버튼을 「가만히 → 흔들기 → 가만히」 바뀔 때마다 누르면(`kind:'video-mark'`) `npm run diag:video -- --timeline --room meet-<코드>` 가 구간마다 QP 중앙 / 최대 · kbps · fps · 제한 사유와 받는 쪽 freeze · 디코더 바뀜(하드웨어 → FFmpeg 대체)을 표로 낸다(`--secs` 면 초마다 줄도). 첫 Mark 전은 구간 0(시작 몫)이다.

## 실기 오디오 진단(로컬 판만)

`npm run local` · `local:https` 로 띄우면 앱 서버가 `OXLENS_DEMO_DIAG_FILE=.local/log/diag.jsonl` 로 떠서 토큰 응답에 `diag: true` 를 싣는다. 그때만 데모 페이지(에코 · 음성무전 · 화상회의)가 받는 오디오를 재서 `POST /diag` 로 보내고, 앱 서버가 `.local/log/diag.jsonl` 에 한 줄씩 적는다. 화면은 바뀌지 않는다. 배치 판(환경 변수 없음)에서는 `/diag` 가 404 이고 페이지도 재지 않는다.

| `kind` | 언제 | 무엇 |
|---|---|---|
| `device` | 입장 | UA · 입출력 장치 이름 · AudioContext 표본율 · 출력 지연 |
| `tx` | 내가 말한 한 번(허가 ~ 놓기) | 보낸 프레임 수 · 길이 · 간격 분포 · 마이크 설정 |
| `rx-talk` | 남(에코 봇 포함)이 말한 한 번(무전 슬롯) | 받은 프레임 수 · 길이 · 도착 간격(p50 · p95 · max · >40 · >100ms) · RTP 시각 빈틈 · seq 끊김 · 빈 프레임 · `body`(말하는 동안 inbound-rtp 차분 — 메움 · 조용한 메움 · 감속 · 가속 % · jitter buffer · 목표 · 손실 · 지터) · `tail`(마지막 프레임 500ms 앞 ~ 1000ms 뒤 — 발화 끝 메움) · 직전 내 발언 |
| `rx-window` | 개인 오디오(전이중 · 회의) 10초마다 | 같은 수치 |

- 프레임은 `RTCRtpScriptTransform` 통과 변환으로 읽는다(그대로 넘긴다). 송신 변환은 트랜시버가 생길 때 걸어야 해서 SDK 가 연결하기 전에 `RTCPeerConnection` 을 감싼다(`site/src/diag/probe.ts`).
- 기기 지원: `device` 줄의 `support`(RTCRtpScriptTransform · 인코딩 오디오 프레임 · 옛 createEncodedStreams)와 `support` 줄의 `missingStatsFields` · 변환을 건 수. 변환이 없는 기기는 프레임 없이 getStats 만 잰다(Android Chrome 은 141 부터 변환이 있다).
- **진단 손잡이(A/B)** — 진단 판의 입장 화면에 `Diagnostics (local)` 칸이 보인다: Opus DTX(`createClient({ opusFmtpDefault: { usedtx } })`) · Echo cancellation · Noise suppression · Auto gain control(마이크 `capture` 제약). · Frame tap(`createClient({ frameTap })` — 끄면 SDK 프레임 단위 측정이 없어 probe `frames` 칸 · 말 단위 결과(`talk`)가 비고 에코 계기판의 말 앞뒤 손실이 「—」) · 에코만 Video codec(Auto · H264 · VP8 — 앱 서버가 봇 방을 만들 때 `media_codecs` 로 넘긴다 · Auto 는 싣지 않아 서버 기본). 모두 SDK 공개 옵션 · 방 만들기 칸이다. 고른 조합은 브라우저에 기억하고 기록마다 `ab` 로 싣는다(`frameTap` · 에코면 `codec` 포함 · 실제 마이크 설정은 `tx.mic` 의 getSettings). 화상회의의 코덱은 여전히 방 코드 끝(`-vp8` · `-h264` — 초대받은 사람도 같은 코덱 방에 든다).

```bash
tail -f .local/log/diag.jsonl
```

## 띄우기(따로따로)

준비: Node 20.19 이상(Vite 8) · 형제 저장소 `oxlens-sdk-web` 을 짓고 · hub · sfud 가 떠 있을 것(맥은 `oxlens-sfu` 에서 `./target/debug/oxhubd --system system.toml --policy policy.toml`) · 에코를 쓰려면 그 hub 시스템 파일에 봇 유닛(`role = "bot"` · oxbotd)과 봇 계정.

```bash
npm install
npm start
```

`npm start` = `vite build`(→ `build/`) + 앱 서버. 기본 주소 `http://localhost:5590`.

| 환경 변수 | 기본값 | 뜻 |
|---|---|---|
| `OXLENS_BASE` | `http://127.0.0.1:1974/media` | hub 접속점 |
| `OXLENS_API_KEY` · `OXLENS_API_SECRET` | `ox_k_demo` · `ox_s_demo` | 토큰 발급 계정(hub `system.toml` 의 시연 계정) |
| `PORT` | `5590` | 앱 서버 포트 |
| `OXLENS_CHAT_SEED` · `OXLENS_CHAT_DB` | 없음 | 채팅 — 둘 다 있으면 화상회의 방의 채팅 공간을 `chat_seed` 로 만든다(아래 「채팅」). `OXLENS_CHAT_DB` 는 hub 시스템 파일 `[chat] db` 와 같은 `sqlite:<경로>` |
| `OXLENS_DEMO_STATIC` | `build/` | 내보낼 정적 파일 폴더 |
| `OXLENS_TLS_CERT` · `OXLENS_TLS_KEY` | 없음(mkcert 로 만든다) | `--https` 인증서 |

- 폰에서: `npm run build && npm run serve:https` — LAN IP 인증서로 https 를 열고 hub 접속점 중 SDK 가 부르는 경로만 중계한다(WS `/media/ws` 업그레이드 · `GET /media/rooms` · `GET /media/rooms/<방>` · `POST /media/rooms/<방>/bot` 봇 명령). 나머지와 `admin` 이 든 경로는 404 — hub 는 loopback 요청을 인증 없이 통과시키므로 접두 밑을 통째 넘기면 운영 API 가 망에 열린다.
- 페이지만 고칠 때: 앱 서버를 띄워 둔 채 `npm run dev`(Vite 개발 서버 · `/token` 은 `OXLENS_DEMO_APP`(기본 `http://127.0.0.1:5590`)으로 넘긴다).
- 타입 검사: `npm run typecheck`.

## 방과 토큰

`POST /token { demo, userId, code? }` → `{ token, base, roomId, code, chat? }`. 나눠 드는 방의 id 는 앱 서버가 `<데모>-<코드>` 로 짓고 방 코드를 받는다. 에코는 방문자마다 봇 방 하나라 방 id 를 hub 가 짓고(받은 코드는 쓰지 않는다) 그 id 가 곧 `code` 다. 데모 이름 · 이름 · 코드 글자는 앱 서버가 거른다. 방문자 이름(user-id)은 영문 대문자 + 숫자 3자(`[A-Z0-9]{3}`) — 이름 칸에 직접 고쳐 넣을 수 있다(소문자는 대문자로). 기본값은 이 탭에서 쓰던 값(`sessionStorage` — 탭마다 따로 · 같은 탭에서 데모를 옮겨 다녀도 그대로) → 마지막으로 입장에 쓴 값(`localStorage` `oxlens-demo.userId`) → 무작위 차례. 들어갈 때 쓴 값을 둘 다에 적는다 — 그래서 한 브라우저 탭 여럿으로 시험할 때 탭마다 다른 이름을 쓸 수 있다(저장소를 못 쓰면 그 페이지 동안만). 같은 이름으로 다른 탭 · 기기에서 들어오면 서버가 앞 연결을 내보내고(`DUPLICATE_SESSION`) 앞 화면은 일반어로 알린 뒤 입장 화면으로 돌아간다. 토큰 재발급은 `{ demo, userId, code, refresh: true }` — 에코 방 · 봇은 그대로 두고 토큰만 낸다. 에코에서 「카메라 켜기」를 누르면 에코 봇이 내 카메라 영상을 받아 제 트랙으로 되돌리고 같은 연결이 그것을 받는다(한 사람 = 연결 하나). 받는 층을 고르면 페이지가 SDK 봇 명령 `room.botCommand('set_layer', { spatial })` 으로 봇이 받는 층의 상한을 건다. 옛 주소 `/demo/video-echo/` 는 `/demo/echo/` 로 보낸다(앱 서버 301 · 정적 페이지는 meta refresh).

에코 입장 차례: 방문자 토큰으로 hub `POST /rooms { name: "echo", bot: "echo" }`(room_id · 정원 · 수명을 싣지 않는다 — 실으면 `1002` · 정원 사람 하나 · 사람이 나가면 닫힘 · 아무도 안 오면 60초는 hub 가 정한다) → 응답의 `room_id` 와 방문자 토큰을 낸다. 봇은 hub 의 봇 유닛이 스스로 들인다 — 페이지는 명단에 봇(`participantType: 'bot'`)이 보이면 말하기를 켠다(그 전엔 「Waiting for the echo bot」).

나눠 드는 방(음성무전 · 화상회의)은 수명 `unused_ttl_secs` 120 · `departure_ttl_secs` 30 으로 만든다 — 초대받은 사람이 들어올 틈을 두고, 다 나가면 30초 뒤 거둔다. 페이지는 들어간 뒤 주소창에 `?code=<방 코드>` 를 실어 그 주소가 곧 초대 링크가 되고, 그 링크로 오면 방 코드 칸이 채워져 있다.

## 음성무전 · 화상회의

| | 음성무전 `/demo/ptt/` | 화상회의 `/demo/meet/` |
|---|---|---|
| 마이크 | `room.ptt.enable()` 로 반이중 발행 → `LocalTrack.setDuplex('full'·'half')` 로 같은 마이크를 바꾼다(다시 발행 · 재협상 없음 — SDK 정의서 §8-1-1). full 에서는 PTT 버튼이 꺼지고 「마이크 끄기」(`setMuted`)가 나온다 | `client.media.enableMicrophone()` · 끄고 켜기는 `setMuted` |
| 영상 | 「영상 켜기」 = `client.media.enableCamera({ simulcast: false })` · 끄기 = `stop()`. 작은 칸 가로 한 줄로 PTT 버튼 위에 둔다(화면 밖 영상은 SDK 가 받기를 멈추므로) | `enableCamera({ simulcast: true })` · 끄고 켜기는 `setMuted`. 사람마다 칸 하나(375 폭 두 칸씩) · 상대가 끄면 칸에 「마이크 꺼짐 · 카메라 꺼짐」 |
| 보이는 것 | 지금 말하는 사람 · 내 상태(듣는 중 · 요청 중 · 대기 중 n번째 · 말하는 중 · 통화 중) · full duplex 로 말하는 사람 · 말하기 허가까지 ms | 영상 격자 · 채팅 |
| 영상무전(반이중 영상) | 넣지 않는다(20260624 보류) | — |

## 채팅(화상회의)

채팅 공간을 만드는 관리 입구가 서버에 아직 없다(연동규격 CAND-CHAT-SPACE-ADMIN). 그래서 앱 서버가 서버의 **개발 · 시험 도구** `chat_seed` 로 방 id 와 같은 이름의 공간(space_id = room_id)을 만들고 들어오는 사람을 멤버로 넣는다(sdk-web `examples/web/server.mjs` 와 같은 길). 이미 있는 공간 · 이미 멤버여도 성공이다. 실패해도 입장은 되고 채팅 칸만 안 보인다.

- 조건: hub 시스템 파일 `[chat] db = "sqlite:<경로>"` 와 앱 서버 `OXLENS_CHAT_DB` 가 **같은 파일** · 같은 기계. `memory:` 는 hub 프로세스 안에만 있어 도구가 못 닿는다. `npm run local` 은 둘을 맞춰 띄운다.
- 멤버는 나가도 빼지 않고 공간도 지우지 않는다 — sqlite 파일이 방 수만큼 자란다(`.local/` 은 띄울 때마다 남는다 · 지우려면 `.local/data/chat.db` 를 지운다).
- 공간 관리 입구가 서버에 생기면 `seedChat`(server/server.mjs)을 그것으로 바꾼다.

## 성능 계기판

모양 — 조작을 가리지 않는다.

- 상태 띠: 데모 칸 맨 위에 붙어 있는 한 줄(sticky · 흐름 안에 자리를 차지해 PTT 버튼 · 영상 · 입력칸을 덮지 않는다). 그 데모의 핵심 판정 셋만 — 에코 `Access · Clipping · Loss` · 음성무전 `Access · Late entry · Loss` · 화상회의 `Voice loss · Video loss · Video`.
- 상세: 띠를 누르면 펴진다. 좁은 화면은 페이지 아래로 흘러가는 절, 넓은 화면(960px~)은 오른쪽 칸(본문이 비켜선다). 펼침 여부는 브라우저 저장소에 기억하고, 못 쓰면 접힌 채로 동작한다.

판정 — 공개 표준 원문에서 대조한 기준만 쓴다(`src/dash/standards.ts` · context `202611/20261129a` §10). 지표마다 측정값 · 기준 · 출처 · 판정(기준 충족 / 기준 미달 / 표본 부족 / 측정 전 / 측정 불가).

| 지표 | 기준 · 출처 | 재는 법 |
|---|---|---|
| PTT access time | p95 < 300 ms · 3GPP TS 22.179 KPI 1 | `room.ptt` 의 `state` 가 움직인 때(마이크 준비 또는 요청)부터 `has_permission` 까지. 차례를 기다린 것은 빼고 p95. 20회 앞은 「표본 부족」 |
| Late call entry time(음성무전) | p95 < 150 ms · 3GPP TS 22.179 KPI 4a | 남이 말하는 중에 들어왔을 때만 — 방 입장 요청부터 그 말의 첫 패킷 도착까지 |
| Initial / trailing voice loss(에코) | 0 ms · 3GPP TS 22.179 R-6.15.3.2-016 · -017 | 말할 때마다 보낸 음성 프레임과 돌아온 되울림 프레임을 내용(페이로드 지문)으로 맞대어 앞 · 끝에서 빠진 길이(RTP 시각). 맞대기는 SDK 가 한다(말 단위 결과 `client.diagnostics.on('talk')` 의 `loopback` — SDK 정의서 RULE-DIAG-FRAMES) · 페이지는 그 값을 그린다 — 통과 변환을 못 걸면(기기 미지원 · 다른 계측이 먼저) 「측정 불가」. 인코더 앞(마이크 · 음성 처리)에서 잘린 말은 이 값에 들지 않는다 |
| Packet loss (voice) · (video) | < 3 % · < 1 % · ITU-T G.1010 Table I.1 | 받는 쪽 inbound-rtp `packetsLost` · 보내는 쪽 `LocalTrack.getStats()` 의 remote-inbound-rtp — 들어온 뒤 누계, 둘 중 나쁜 쪽 |

기준이 없는 지표는 값만 두고 「표준 기준 없음」 — RTT · Jitter · Jitter buffer · Concealment · Bitrate · FPS · 받는 해상도 · Simulcast layers · Freezes. 입에서 귀까지(KPI 3)는 브라우저가 캡처 · 재생 시각을 주지 않아 재지 않는다.

연결 상태(`src/dash/conn.ts`) — 재접속한 뒤 정상인지 보려고 둔다. 표준 합격 기준이 없어 판정 없이 값 · 사건만 둔다.

- 띠 맨 앞 표지 둘: `Signaling` · `Media` — `●` 연결됨 · `◐` 다시 붙는 중 · `○` 끊김. 좁은 화면은 띠 윗줄, 넓은 화면(720px~)은 한 줄 맨 앞.
- 상세 상태 표: Signaling(WebSocket) = `client.session.state`(사람 말 + 원값 괄호) · 재접속 횟수 · 마지막 재접속에 걸린 ms(이 화면이 `active` 를 벗어난 때부터 다시 `active` 까지) · Media = SFU 마다 `client.on('link')` 의 `state · rung · attempt · cause · since` · 복구 횟수와 걸린 ms · PC = 트랙 `getStats()` 의 transport `iceState · dtlsState` 와 고른 candidate-pair `state`(2pc 면 Publish · Subscribe 따로) · Room = `room.state · link · rebuilding` · 지난 1초 보낸 · 받은 RTP 패킷 수(음성 · 영상 따로)와 디코드한 받는 영상 프레임 수.
- 연결 사건 시간줄(최근이 위 · 벽시계): Signaling connected · lost · reconnected(걸린 ms) · Media connected · 상태 바뀜 · recovered(걸린 ms) · Room 상태 · Session rebuilt · 복구 뒤 처음 패킷이 오간 1초 검사에 「Media flowing after recovery」(그때 받은 · 보낸 패킷 수) · 복구 전에 받는 영상을 디코드했으면 디코드가 다시 오른 검사에 「Video decoding after recovery」(패킷이 와도 키프레임이 없으면 영상은 멈춰 있으므로 따로 본다). 기다리는 동안 상태 표에 「waiting for media / video N s」. 음성무전 · 에코는 아무도 말하지 않으면 패킷이 없으니 말할 때 뜬다.

그래프는 데모마다 하나 — 에코 = 말할 때마다 한 줄(길이 · 앞 · 끝 손실 · 접근 시간) · 음성무전 = 누를 때마다 접근 시간 막대(300 ms 선) · 화상회의 = 받는 영상 높이 · FPS 최근 60초(해상도가 바뀐 때 표시).

값은 SDK 가 이미 주는 것만 쓴다 — `client.diagnostics.on('stats')` 의 서버별 `{ pub, sub, network }`(stats 주기 `createClient({ statsIntervalMs: 1000 })` 1초) · `client.session.quality` · `room.ptt` 사건 · `LocalTrack` · `RemoteTrack.getStats()`. Jitter · Jitter buffer · Concealment 는 그 1초에 패킷을 받은 줄만 센다(반이중 침묵을 메움으로 세지 않게).

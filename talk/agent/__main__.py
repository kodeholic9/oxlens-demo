# author: kodeholic (powered by Claude)
"""AI 대화 서비스(고객 AI 쪽) — context 202612/20261205a.

    PYTHONPATH=talk:../oxlens-labs/aidemo ../oxlens-labs/aidemo/.venv/bin/python -m agent \
        --hub http://127.0.0.1:1984/media --bridge ../oxlens-sdk-peer/target/debug/oxbridge-ai --llm http://127.0.0.1:8092

HTTP(loopback 만 · 데모 앱 서버가 `GET /talk/events` 하나만 중계한다):
  GET /talk/events?room&user&ticket   SSE — 페이지가 여는 동안 그 방에 브리지(oxbridge-ai)를 띄운다 · 닫히고 10초 뒤 내린다(A3)
                                       알림: state · heard · reply · reply_done · skip
WS(`--ws-port` · 브리지만): 이음매 SDK:RULE-PLAT-AGENT-* — 턴 → ASR → LLM(문장으로 끊음) → TTS(문장마다 흘림) → reply.
턴 → ASR → LLM → TTS(Supertonic 3 · 첫 조각은 첫 쉼표에서 끊음 · 문장 앞 무음 잘라냄 — A/B 20261205a).
대화는 한 방씩만(A4 — llama-server 한 슬롯) · 다른 방은 줄을 서고(state busy · 순번) 앞 방이 나가면 차례가 온다.
표(ticket) = HMAC-SHA256(비밀, "room\\nuser") 앞 32자 — 앱 서버가 토큰과 함께 낸다.
로그 = 표준 출력 JSON 한 줄.
"""
from __future__ import annotations

import argparse
import asyncio
import hashlib
import hmac
import itertools
import json
import os
import re
import signal
import subprocess
import sys
import time
import urllib.request
import wave
from concurrent.futures import ThreadPoolExecutor
from difflib import SequenceMatcher
from pathlib import Path
from urllib.parse import parse_qs, urlsplit

import numpy as np
import websockets
from aidemo.asr import resample
from aidemo.brain import Brain, Timing

ROOM_PREFIX = "talk-"
PERSONA = ("너는 OxLENS 다. 실시간 음성과 영상을 중계하는 미디어 서버이고, 지금 방문자와 네 무전 방에서 직접 이야기하고 있다. "
           "1인칭으로 말한다. 예를 들어 OxLENS 는 서버다 가 아니라 저는 서버예요 라고 말한다. 방문자는 무전 버튼을 탭해서 한 번씩 말한다. "
           "한국어 해요체로 짧고 친근하게, 두 문장을 넘지 않게 답한다. 목록 · 기호 · 이모지 · 한자는 쓰지 않는다. "
           "앞에서 한 답을 그대로 되풀이하지 않는다. 같은 것을 다시 물으면 다른 말로 짧게 답하거나 무엇이 더 궁금한지 묻는다. 이 대화에서 앞서 오간 말은 기억한다.\n\n"
           + Path(__file__).with_name("about_ko.md").read_text(encoding="utf-8"))  # 너 = OxLENS(20261205a 페르소나 절) · 사실은 소개 자료(공개 README · 학습 문서에서 추림)
HISTORY_MAX = 24             # 이력이 이만큼 넘으면 앞을 잘라 HISTORY_KEEP 개로(A/B AB1 — 한 칸씩 밀면 프롬프트 앞부분이 바뀌어 llama-server 접두 캐시를 못 쓴다)
HISTORY_KEEP = 12
WARM_IDLE_S = 60              # 이만큼 쉬었으면 페이지가 열릴 때 모델을 미리 데운다(실기 첫 턴 LLM 4.8초)
TRANSCRIPT = 30
KILL_AFTER_S = 10
MIN_VOICED_FRAMES = 5          # 20ms 틀 중 소리가 있는 틀이 이만큼(0.1초) 안 되면 말이 없던 턴으로 본다
VOICED_RMS = 0.01              # 약 -40 dBFS
LEAD_KEEP_S = 0.05            # 답 문장 앞 무음을 잘라낼 때 소리 시작 앞에 남기는 길이(여린 첫소리 보호)
SENTENCE_GAP_S = 0.15         # 둘째 문장부터 앞에 두는 쉼
MAX_TOKENS = 90               # 답 길이 상한(두 문장 남짓) — 상한에 걸려 끊긴 끝 조각은 말하지 않는다
SAMPLING = {"temperature": 0.7, "top_p": 0.8, "top_k": 20, "presence_penalty": 1.5}  # 반복 억제 A/B(실기 29턴 + 22문항 × 2): 앞 답과 0.7 이상 닮은 답 11 → 5 · 첫 구 p50 +60 ms
RETRY_SAMPLING = {"temperature": 0.9, "presence_penalty": 2.0}  # 첫 조각이 앞 답과 같으면 이 값으로 한 번 다시 짓는다
DUP_RATIO = 0.85              # 첫 조각이 최근 답 첫 조각과 이만큼 닮으면 같은 답으로 본다
DUP_LOOKBACK = 4              # 최근 답 몇 개와 견주나
GREETING = "안녕하세요, 저는 OxLENS 예요. 무전 발언권, 여러 방 동시 듣기, AI 연결 중에 뭐부터 이야기해 볼까요?"
GREET_DELAY_S = 1.5           # 방문자가 방에 든 뒤 이만큼 기다렸다 인사한다(받는 길이 설 틈)
TOPICS = [  # 먼저 꺼낼 화제(차례대로) — (설명, 다뤘다고 볼 낱말)
    ("무전 녹음과 발언 기록", ("녹음", "기록", "채팅")),
    ("연결이 끊겨도 소리가 이어지는 까닭", ("끊", "복구")),
    ("화상회의 기능", ("화상", "시뮬캐스트", "화질")),
    ("AI 가 규격서를 보고 저를 짓는 방식", ("규격", "만들", "만든", "TLA", "개발")),
    ("서버를 여러 대로 늘리는 방법", ("분산", "여러 대", "확장", "늘리")),
    ("무전에서 말할 차례를 제가 정하는 방식", ("발언권", "차례", "선점", "대기")),
    ("여러 무전 방을 한꺼번에 듣는 것", ("여러 방", "동시에", "채널")),
    ("AI 가 무전 방에 참가자로 들어오는 방식", ("에이전트", "브리지", "참가자")),
]
SUGGEST_FORMS = ["{d} 이야기도 해 볼까요?", "혹시 {d}도 궁금하세요?", "다음으로 {d} 이야기해 드릴까요?"]
SUGGEST_EVERY = 5             # 제안 없이 이만큼 턴이 지나면 하나 권한다(답이 SUGGEST_MIN_REPLY 자 넘을 때만 — 끝말잇기 같은 짧은 주고받기는 끊지 않는다)
SUGGEST_MIN_REPLY = 15
SUGGEST_GAP = 2               # 제안 사이 최소 턴
_ACK = re.compile(r"^(응|어|네|예|그래|그렇구나|알겠|좋아|오케이|음|아하|맞아|고마워|ㅇㅋ)")


def now_ms() -> int:
    return int(time.time() * 1000)


def log(**kw) -> None:
    print(json.dumps({"wall_ms": now_ms(), **kw}, ensure_ascii=False), flush=True)


def pcm16(x: np.ndarray) -> bytes:
    return (np.clip(x, -1.0, 1.0) * 32767).astype("<i2").tobytes()


def save_wav(d: str, name: str, pcm: bytes, rate: int) -> str | None:
    """진단 판(--wav-dir)만 — 받은 턴 · 보낸 답 소리를 남긴다(A/B AB4: 앞 잘림 · ASR 판별을 같은 소리로)."""
    if not d or not pcm:
        return None
    os.makedirs(d, exist_ok=True)
    path = os.path.join(d, name)
    with wave.open(path, "wb") as w:
        w.setnchannels(1)
        w.setsampwidth(2)
        w.setframerate(rate)
        w.writeframes(pcm)
    return path


def trim(history: list[dict]) -> None:
    if len(history) > HISTORY_MAX:
        del history[:-HISTORY_KEEP]


_JUNK = re.compile("[\u4e00-\u9fff\U0001F000-\U0001FAFF\u2600-\u27BF\uFE0F]")  # 한자 · 이모지 — 지시해도 4B 가 섞는다(TTS 가 이상하게 읽음)
_CLAUSE = re.compile(r"[,.?!。](\s|$)")
_SENT = re.compile(r"[.?!。](\s|$)")
FIRST_PIECE_MIN = 6           # 첫 조각을 쉼표에서 끊을 때 최소 글자 수


def llm_stream(url: str, messages: list[dict], sampling: dict | None = None, max_tokens: int = MAX_TOKENS):
    """llama-server /v1/chat/completions 흘려 받기 — 글 조각을 내고, 길이 상한에 걸려 끝났으면 마지막에 None 을 낸다."""
    body = {"messages": messages, "stream": True, "max_tokens": max_tokens, **SAMPLING, **(sampling or {}),
            "chat_template_kwargs": {"enable_thinking": False}}
    req = urllib.request.Request(f"{url}/v1/chat/completions", data=json.dumps(body).encode(), headers={"Content-Type": "application/json"})
    with urllib.request.urlopen(req, timeout=60) as r:
        for line in r:
            line = line.strip()
            if not line.startswith(b"data:") or line[5:].strip() == b"[DONE]":
                continue
            ch = (json.loads(line[5:]).get("choices") or [{}])[0]
            delta = (ch.get("delta") or {}).get("content") or ""
            if delta:
                yield delta
            if ch.get("finish_reason") == "length":
                yield None


def pieces(chunks) -> "Iterator[str]":
    """흘러오는 LLM 글을 TTS 조각으로 — 첫 조각만 첫 쉼표(또는 문장 끝)에서, 그 뒤는 문장 끝에서 끊는다.
    Supertonic 은 조각을 통째로 합성해 합성 시간이 길이에 비례한다 — 첫 조각을 짧게 해 첫 음성을 당긴다(A/B 20261205a AB2)."""
    buf, first, cut = "", True, False
    for c in chunks:
        if c is None:
            cut = True
            break
        buf += c
        while True:
            pat = _CLAUSE if first else _SENT
            m = next((x for x in pat.finditer(buf) if not first or x.start() + 1 >= FIRST_PIECE_MIN), None)
            if not m:
                break
            piece, buf = clean(buf[: m.start() + 1]), buf[m.end():]
            if piece:
                first = False
                yield piece
    if clean(buf) and (not cut or first):
        yield clean(buf)


def clean(s: str) -> str:
    return " ".join(_JUNK.sub("", s).split())


_PARTICLE = r"(?: +(?=(?:은|는|이|가|을|를|의|에|에서|에는|로|으로|와|과|도|만|랑|이랑|예요|이에요|입니다|이죠|라고|이라고)(?![가-힣])))?"
READ = [(re.compile(term + _PARTICLE, re.I), say) for term, say in
        [(r"ox\s*lens", "옥스 렌즈"), (r"livekit", "라이브킷"), (r"mediasoup", "미디어수프"), (r"TLA\+", "티엘에이 플러스"), (r"anthropic", "앤트로픽")]]
# TTS 에 넘길 때만 바꾼다 · 화면 글자는 그대로 · 바꾼 말 바로 뒤 조사 앞 띄어쓰기만 붙인다(합성 → 받아쓰기 되짚기 20261205a 페르소나 절)


def readable(s: str) -> str:
    for pat, say in READ:
        s = pat.sub(say, s)
    return s


def first_piece(text: str) -> str:
    return next(pieces([text]), "")


def speak(brain: Brain, history: list[dict], out_rate: int, timing: Timing, cancelled, avoid: list[str] = (), tail=None):
    """aidemo Brain.speak 와 같은 일 — 끊는 곳만 pieces() 로(첫 조각 쉼표).
    첫 조각이 최근 답 첫 조각과 같으면(작은 모델이 제 앞 답을 베낌 — 실기 3회차) 버리고 RETRY_SAMPLING 으로 한 번 다시 짓는다.
    tail(지은 답) 이 글을 내면 답 끝에 덧붙여 말한다(화제 제안)."""
    msgs = [{"role": "system", "content": PERSONA}, *history]
    for attempt in (0, 1):
        gen = pieces(llm_stream(brain.llm_url, msgs, RETRY_SAMPLING if attempt else None))
        head = next(gen, None)
        if head is None:
            return
        same = max((SequenceMatcher(None, head, a).ratio() for a in avoid), default=0.0)
        if attempt == 0 and same >= DUP_RATIO:
            gen.close()
            log(ev="dup_retry", text=head, ratio=round(same, 2))
            continue
        break
    said = []
    for s in itertools.chain([head], gen):
        if cancelled():
            return
        said.append(s)
        yield from say(brain, s, out_rate, timing, cancelled)
    extra = tail(" ".join(said)) if tail else None
    if extra and not cancelled():
        yield from say(brain, extra, out_rate, timing, cancelled)


def say(brain: Brain, s: str, out_rate: int, timing: Timing, cancelled):
    """조각 하나 — 글을 먼저 내고(화면) 소리를 흘린다(TTS 에는 읽기 치환을 거친 글)."""
    if timing.llm_first_sentence_ms is None:
        timing.llm_first_sentence_ms = timing.mark()
    yield s, None
    t_tts = time.perf_counter()
    for pcm, rate in brain.tts.stream(readable(s)):
        if cancelled():
            return
        if timing.tts_first_ms is None:
            timing.tts_first_ms = round((time.perf_counter() - t_tts) * 1000, 1)
            timing.first_audio_ms = timing.mark()
        yield "", resample(pcm, rate, out_rate)


def voiced_at(x: np.ndarray, rate: int) -> int | None:
    """10ms 틀 중 처음으로 소리(RMS ≥ VOICED_RMS)가 있는 틀의 시작 표본 — 없으면 None."""
    n = rate // 100
    for i in range(len(x) // n):
        if float(np.sqrt(np.mean(np.square(x[i * n:(i + 1) * n])))) >= VOICED_RMS:
            return i * n
    return None


def voiced_frames(x: np.ndarray, rate: int) -> int:
    n = rate // 50
    k = len(x) // n
    if k == 0:
        return 0
    rms = np.sqrt(np.mean(np.square(x[: k * n].reshape(k, n)), axis=1))
    return int(np.sum(rms >= VOICED_RMS))


class Room:
    """방 하나 — 페이지 구독 · 브리지 프로세스 · 이음매 연결 · 대화 이력 · 글 줄."""

    def __init__(self, rid: str):
        self.id = rid
        self.subs: set[asyncio.Queue] = set()
        self.bridge: subprocess.Popen | None = None
        self.kill: asyncio.TimerHandle | None = None
        self.session: Session | None = None
        self.history: list[dict] = []
        self.transcript: list[dict] = []
        self.state = "idle"
        self.greeted = False
        self.covered: set[int] = set()
        self.suggested: set[int] = set()
        self.since_suggest = 0


class Service:
    def __init__(self, a, brain: Brain, pool: ThreadPoolExecutor, loop: asyncio.AbstractEventLoop):
        self.a, self.brain, self.pool, self.loop = a, brain, pool, loop
        self.rooms: dict[str, Room] = {}
        self.active: str | None = None
        self.secret = a.ticket_secret.encode()
        self.last_use = time.monotonic()
        self.warming = False

    # ── 페이지 알림 ─────────────────────────────────────────────────
    def emit(self, room: Room, ev: dict, keep: bool = False) -> None:
        msg = json.dumps(ev, ensure_ascii=False)
        if keep:
            room.transcript.append(ev)
            del room.transcript[:-TRANSCRIPT]
        for q in room.subs:
            q.put_nowait(msg)

    def set_state(self, room: Room, state: str, **kw) -> None:
        room.state = state
        self.emit(room, {"type": "state", "state": state, **kw})

    def waiting(self) -> list[Room]:
        return [r for r in self.rooms.values() if r.subs and r.id != self.active]

    def tell_queue(self) -> None:
        for i, r in enumerate(self.waiting()):
            self.set_state(r, "busy", position=i + 1)

    # ── 차례(한 방씩) · 브리지 ──────────────────────────────────────
    def claim(self, room: Room) -> None:
        if self.active is None:
            self.active = room.id
            log(ev="active", room=room.id)
        if self.active == room.id:
            self.ensure_bridge(room)
            self.warm()
        self.tell_queue()

    def warm(self) -> None:
        """오래 쉰 뒤 첫 턴이 느리다(가중치 · 그래프가 식음) — 차례가 온 방의 페이지가 열리면 ASR · LLM · TTS 를 한 번 돌려 둔다."""
        if self.warming or time.monotonic() - self.last_use < WARM_IDLE_S:
            return
        self.warming = True
        t = time.perf_counter()

        def done(_f) -> None:
            self.warming = False
            self.last_use = time.monotonic()
            log(ev="warm", ms=round((time.perf_counter() - t) * 1000))
        self.loop.run_in_executor(self.pool, self.brain.warm).add_done_callback(lambda f: self.loop.call_soon_threadsafe(done, f))

    def release(self, room: Room) -> None:
        """구독이 모두 닫힌 방 — 10초 뒤 브리지를 내리고 다음 방에 차례를 넘긴다(그 사이 다시 열면 그대로)."""
        if room.kill:
            return
        room.kill = self.loop.call_later(KILL_AFTER_S, self.drop, room)

    def drop(self, room: Room) -> None:
        room.kill = None
        if room.subs:
            return
        self.kill_bridge(room)
        self.rooms.pop(room.id, None)
        if self.active == room.id:
            self.active = None
            log(ev="inactive", room=room.id)
            nxt = self.waiting()
            if nxt:
                self.claim(nxt[0])

    def mint(self, user: str) -> str:
        body = json.dumps({"api_key": self.a.bot_key, "api_secret": self.a.bot_secret, "user_id": user, "participant_type": 2,
                           "metadata": {"name": "AI"},
                           "permission": {"publish_audio": True, "publish_video": False, "publish_screen": False,
                                          "floor_request": True}}).encode()
        req = urllib.request.Request(f"{self.a.hub}/auth/token", data=body, headers={"Content-Type": "application/json"})
        with urllib.request.urlopen(req, timeout=5) as r:
            return json.loads(r.read())["token"]

    def ensure_bridge(self, room: Room) -> None:
        if room.bridge and room.bridge.poll() is None:
            return
        if not self.a.bridge or not os.path.exists(self.a.bridge):
            log(ev="bridge_skip", room=room.id, why="no binary")
            self.set_state(room, "unavailable")
            return
        user = "AI-" + room.id[len(ROOM_PREFIX):][:6]
        try:
            tok = self.mint(user)
        except Exception as e:  # noqa: BLE001 — hub 가 거절하면 그 사유를 그대로 남긴다
            log(ev="bridge_token_fail", room=room.id, err=str(e))
            self.set_state(room, "unavailable")
            return
        out = open(Path(self.a.log_dir) / f"talk-bridge-{room.id}.out", "ab") if self.a.log_dir else subprocess.DEVNULL
        args = [self.a.bridge, "--base", self.a.hub, "--room", room.id, "--ai-url", f"ws://127.0.0.1:{self.a.ws_port}/agent",
                "--token", tok, "--user", user, "--rate", str(self.a.rate)]
        room.bridge = subprocess.Popen(args, stdout=out, stderr=subprocess.STDOUT, start_new_session=True)
        log(ev="bridge_start", room=room.id, user=user, pid=room.bridge.pid)
        self.set_state(room, "starting")

    def kill_bridge(self, room: Room) -> None:
        p, room.bridge = room.bridge, None
        if p and p.poll() is None:
            p.terminate()
            log(ev="bridge_stop", room=room.id, pid=p.pid)

    async def watchdog(self) -> None:
        """차례인 방의 브리지가 죽었는데 페이지가 아직 열려 있으면 다시 띄운다."""
        while True:
            await asyncio.sleep(2)
            r = self.rooms.get(self.active or "")
            if r and r.subs and r.bridge and r.bridge.poll() is not None:
                log(ev="bridge_died", room=r.id, code=r.bridge.returncode)
                r.bridge = None
                self.ensure_bridge(r)

    def close(self) -> None:
        for r in list(self.rooms.values()):
            self.kill_bridge(r)

    # ── HTTP ────────────────────────────────────────────────────────
    def ticket_ok(self, room: str, user: str, ticket: str) -> bool:
        want = hmac.new(self.secret, f"{room}\n{user}".encode(), hashlib.sha256).hexdigest()[:32]
        return isinstance(ticket, str) and hmac.compare_digest(want, ticket)

    async def handle(self, reader: asyncio.StreamReader, writer: asyncio.StreamWriter) -> None:
        try:
            head = await asyncio.wait_for(reader.readuntil(b"\r\n\r\n"), 10)
        except (asyncio.IncompleteReadError, asyncio.LimitOverrunError, asyncio.TimeoutError):
            writer.close()
            return
        method, target = (head.decode("latin-1").split("\r\n")[0].split(" ") + ["", ""])[:2]
        u = urlsplit(target)
        qs = {k: v[0] for k, v in parse_qs(u.query).items()}
        if method == "GET" and u.path == "/talk/health":
            return await reply(writer, 200, {"ok": True, "active": self.active, "rooms": len(self.rooms)})
        if method == "GET" and u.path == "/talk/events":
            rid, user = qs.get("room", ""), qs.get("user", "")
            if not rid.startswith(ROOM_PREFIX) or not self.ticket_ok(rid, user, qs.get("ticket", "")):
                return await reply(writer, 403, {"error": "ticket"})
            room = self.rooms.get(rid) or self.rooms.setdefault(rid, Room(rid))
            if room.kill:
                room.kill.cancel()
                room.kill = None
            q: asyncio.Queue = asyncio.Queue()
            room.subs.add(q)
            log(ev="page_open", room=rid, user=user, subs=len(room.subs))
            for ev in room.transcript:
                q.put_nowait(json.dumps(ev, ensure_ascii=False))
            q.put_nowait(json.dumps({"type": "state", "state": room.state}, ensure_ascii=False))
            self.claim(room)

            def done() -> None:
                room.subs.discard(q)
                log(ev="page_close", room=rid, user=user, subs=len(room.subs))
                if not room.subs:
                    self.release(room)
            return await sse(reader, writer, q, done)
        return await reply(writer, 404, {"error": "path"})


class Session:
    """브리지 연결 하나(방 하나)."""

    def __init__(self, svc: Service, ws):
        self.svc, self.ws = svc, ws
        self.room: Room | None = None
        self.rate = svc.a.rate
        self.turn_pcm: dict[int, bytearray] = {}
        self.turn_who: dict[int, str] = {}
        self.open_turn: int | None = None
        self.pending: dict[str, str] = {}
        self.reply_n = 0
        self.cancel: set[str] = set()
        self.cleared: set[str] = set()
        self.busy = False
        self.greet_rid: str | None = None
        self.greet_live = False

    async def send(self, ev: dict) -> None:
        await self.ws.send(json.dumps(ev, ensure_ascii=False))

    async def run(self) -> None:
        try:
            async for m in self.ws:
                if isinstance(m, (bytes, bytearray)):
                    if self.open_turn is not None and len(m) > 8 and m[0] == 1:
                        self.turn_pcm.setdefault(self.open_turn, bytearray()).extend(m[8:])
                    continue
                self.on_event(json.loads(m))
        finally:
            if self.room and self.room.session is self:
                self.room.session = None
                if self.room.subs:
                    self.svc.set_state(self.room, "starting")

    def on_event(self, ev: dict) -> None:
        t = ev.get("type")
        svc = self.svc
        if t == "start":
            rid = ev.get("room") or ""
            self.rate = int(ev["audio"]["rate"])
            self.room = svc.rooms.get(rid) or svc.rooms.setdefault(rid, Room(rid))
            self.room.session = self
            log(ev="bridge_ws", room=rid, agent=(ev.get("agent") or {}).get("user_id"), rate=self.rate, resumed=ev.get("resumed"))
            svc.set_state(self.room, "ready")
            if ev.get("participants"):
                self.greet_soon()
        elif t == "turn.start":
            if self.greet_rid and not self.greet_live:
                self.drop_greeting()
            self.open_turn = ev["turn"]
            self.turn_who[ev["turn"]] = (ev.get("speaker") or {}).get("user_id", "?")
            if self.room and not self.busy:
                svc.set_state(self.room, "listening", user=self.turn_who[ev["turn"]])
        elif t == "turn.end":
            self.open_turn = None
            asyncio.create_task(self.on_turn(ev["turn"], time.perf_counter(), now_ms()))
        elif t == "reply.state":
            st = ev.get("state")
            if st not in ("floor_granted", "floor_queued", "done"):
                self.cancel.add(ev.get("reply"))
            if self.room and st == "floor_granted":
                svc.set_state(self.room, "speaking")
                if ev.get("reply") == self.greet_rid:
                    self.greet_live = True
            log(ev="reply.state", room=self.room and self.room.id, **{k: v for k, v in ev.items() if k != "type"})
        elif t == "mark":
            said = self.pending.pop(ev["name"], None)
            if said and ev.get("status") == "played" and self.room:
                self.room.history.append({"role": "assistant", "content": said})
                trim(self.room.history)
            log(ev="mark", room=self.room and self.room.id, name=ev["name"], status=ev.get("status"))
        elif t in ("gap", "stop", "participant"):
            if t == "participant" and ev.get("action") == "joined":
                self.greet_soon()
            if t != "gap":
                log(ev=t, room=self.room and self.room.id, **{k: v for k, v in ev.items() if k != "type"})

    def greet_soon(self) -> None:
        """방문자가 들어오면 먼저 인사하며 화제를 권한다(부장님 실기 3회차 「먼저 이런 이야기를 나눠볼까요?」) — 방마다 한 번 · 이력이 비었을 때만."""
        room = self.room
        if not room or room.greeted or room.history:
            return
        room.greeted = True

        async def go() -> None:
            await asyncio.sleep(GREET_DELAY_S)
            if self.room is not room or self.busy or room.history or self.open_turn is not None:
                return
            self.busy = True
            self.greet_rid, self.greet_live = f"r{self.reply_n + 1}", False
            self.svc.set_state(room, "thinking")
            try:
                await self.answer(0, Timing(t0=time.perf_counter()), now_ms(), asyncio.get_running_loop(), fixed=GREETING)
            finally:
                self.busy = False
                self.greet_rid = None
                if self.room and self.room.state == "speaking":
                    self.svc.set_state(self.room, "ready")
        asyncio.create_task(go())

    def drop_greeting(self) -> None:
        """방문자가 먼저 눌러 말하면 아직 발언권을 못 받은 인사는 거둔다(브리지 clear) — 방문자 말이 먼저다."""
        rid = self.greet_rid
        self.cancel.add(rid)
        self.cleared.add(rid)
        self.greet_rid = None
        log(ev="greet_drop", room=self.room and self.room.id, reply=rid)
        asyncio.create_task(self.send({"type": "clear"}))

    def topic_tail(self, heard: str):
        """답을 다 지은 뒤 화제 하나를 덧붙일지 — 방문자 말이 맞장구이거나, 답이 모른다였거나, SUGGEST_EVERY 턴 동안 권하지 않았으면."""
        room = self.room

        def tail(reply: str) -> str | None:
            for i, (_d, words) in enumerate(TOPICS):
                if any(w in heard or w in reply for w in words):
                    room.covered.add(i)
            room.since_suggest += 1
            stalled = bool(_ACK.match(heard.strip())) or "몰라" in reply or "모르" in reply
            due = room.since_suggest >= SUGGEST_EVERY and len(reply) >= SUGGEST_MIN_REPLY
            if room.since_suggest < SUGGEST_GAP or not (stalled or due):
                return None
            todo = [i for i in range(len(TOPICS)) if i not in room.covered and i not in room.suggested]
            if not todo:
                return None
            i = todo[0]
            room.suggested.add(i)
            form = SUGGEST_FORMS[len(room.suggested) % len(SUGGEST_FORMS)]
            room.since_suggest = 0
            return form.format(d=TOPICS[i][0])
        return tail

    def skip(self, turn: int, why: str, **kw) -> None:
        log(ev="turn_skip", room=self.room and self.room.id, turn=turn, why=why, **kw)
        if self.room:
            self.svc.emit(self.room, {"type": "skip", "turn": turn, "why": why})
            if not self.busy:
                self.svc.set_state(self.room, "ready")

    async def on_turn(self, turn: int, t_end: float, wall_end: int) -> None:
        pcm = bytes(self.turn_pcm.pop(turn, b""))
        who = self.turn_who.pop(turn, "?")
        if not self.room:
            return
        for _ in range(30):
            if not self.busy:
                break
            await asyncio.sleep(0.1)
        if self.busy:
            return self.skip(turn, "busy")
        save_wav(self.svc.a.wav_dir, f"{self.room.id}-t{turn:03d}-in.wav", pcm, self.rate)
        x = np.frombuffer(pcm, dtype="<i2").astype(np.float32) / 32768
        voiced = voiced_frames(x, self.rate)
        if voiced < MIN_VOICED_FRAMES:
            return self.skip(turn, "silent", turn_ms=round(len(x) / self.rate * 1000), voiced_ms=voiced * 20)
        self.busy = True
        svc, room = self.svc, self.room
        loop = asyncio.get_running_loop()
        try:
            svc.set_state(room, "thinking")
            tm = Timing(t0=t_end)
            heard = (await loop.run_in_executor(svc.pool, svc.brain.hear, x, self.rate)).strip()
            tm.asr_ms = tm.mark()
            log(ev="heard", room=room.id, turn=turn, user=who, turn_ms=round(len(x) / self.rate * 1000), voiced_ms=voiced * 20,
                asr_ms=tm.asr_ms, text=heard)
            if not heard:
                self.busy = False
                return self.skip(turn, "empty")
            svc.emit(room, {"type": "heard", "turn": turn, "user": who, "text": heard, "asr_ms": tm.asr_ms}, keep=True)
            room.history.append({"role": "user", "content": heard})
            trim(room.history)
            await self.answer(turn, tm, wall_end, loop, tail=self.topic_tail(heard))
        finally:
            self.busy = False
            svc.last_use = time.monotonic()
            if self.room and self.room.state in ("thinking", "speaking"):
                svc.set_state(self.room, "ready")

    async def answer(self, turn: int, tm: Timing, wall_end: int, loop, fixed: str | None = None, tail=None) -> None:
        svc, room = self.svc, self.room
        self.reply_n += 1
        rid = f"r{self.reply_n}"
        q: asyncio.Queue = asyncio.Queue()
        hist = list(room.history)
        avoid = [first_piece(h["content"]) for h in hist if h["role"] == "assistant"][-DUP_LOOKBACK:]
        done = object()

        def work() -> None:
            stop = lambda: rid in self.cancel  # noqa: E731
            try:
                gen = say(svc.brain, fixed, self.rate, tm, stop) if fixed else speak(svc.brain, hist, self.rate, tm, stop, avoid, tail)
                for s, pcm in gen:
                    loop.call_soon_threadsafe(q.put_nowait, (s, pcm))
            except Exception as e:  # noqa: BLE001 — LLM · TTS 실패는 그 턴만 버린다
                loop.call_soon_threadsafe(q.put_nowait, ("!", str(e)))
            finally:
                loop.call_soon_threadsafe(q.put_nowait, done)

        fut = loop.run_in_executor(svc.pool, work)
        started = False
        said: list[str] = []
        first_sent_ms = None
        err = None
        sent_pcm: list[bytes] = []
        # Qwen3-TTS 는 문장마다 앞에 무음(실측 p50 0.74초 · 문장 사이 p50 0.97초)을 붙여 낸다 — 실시간으로 보내면 그만큼 목소리가 늦다(A/B 20261205a).
        # 문장 앞 무음은 잘라낸다: 첫 문장은 소리 시작 LEAD_KEEP_S 앞부터, 둘째 문장부터는 SENTENCE_GAP_S 쉼을 두고.
        lead = True
        trimmed_ms = 0.0
        while (item := await q.get()) is not done:
            s, pcm = item
            if s == "!":
                err = pcm
                continue
            if rid in self.cancel:
                continue
            if s:
                said.append(s)
                lead = True
                svc.emit(room, {"type": "reply", "reply": rid, "turn": turn, "text": " ".join(said)})
                continue
            if lead:
                at = voiced_at(pcm, self.rate)
                if at is None:
                    trimmed_ms += len(pcm) / self.rate * 1000
                    continue
                cut = max(0, at - int(LEAD_KEEP_S * self.rate))
                trimmed_ms += cut / self.rate * 1000
                pcm = pcm[cut:]
                if len(said) > 1:
                    pcm = np.concatenate([np.zeros(int(SENTENCE_GAP_S * self.rate), dtype=np.float32), pcm.astype(np.float32)])
                lead = False
            if not started:
                await self.send({"type": "reply.start", "reply": rid})
                started = True
            b = pcm16(pcm)
            sent_pcm.append(b)
            await self.ws.send(b)
            if first_sent_ms is None:
                first_sent_ms = tm.mark()
        await fut
        save_wav(svc.a.wav_dir, f"{room.id}-t{turn:03d}-{rid}-out.wav", b"".join(sent_pcm), self.rate)
        if started and rid not in self.cleared:
            self.pending[rid] = " ".join(said)
            await self.send({"type": "mark", "name": rid})
            await self.send({"type": "reply.end", "reply": rid})
        timing = {"asr_ms": tm.asr_ms, "llm_first_sentence_ms": tm.llm_first_sentence_ms, "tts_first_ms": tm.tts_first_ms,
                  "first_audio_ms": tm.first_audio_ms, "first_sent_ms": first_sent_ms, "done_ms": tm.mark(), "trimmed_ms": round(trimmed_ms)}
        text = " ".join(said)
        svc.emit(room, {"type": "reply_done", "reply": rid, "turn": turn, "text": text, "cancelled": rid in self.cancel,
                        "error": err, "timing": timing}, keep=True)
        log(ev="reply", room=room.id, turn=turn, reply=rid, text=text, cancelled=rid in self.cancel, error=err, turn_end_wall=wall_end, **timing)


async def reply(writer, status: int, obj: dict) -> None:
    raw = json.dumps(obj, ensure_ascii=False).encode()
    writer.write(f"HTTP/1.1 {status} X\r\nContent-Type: application/json; charset=utf-8\r\nCache-Control: no-store\r\n"
                 f"Content-Length: {len(raw)}\r\nConnection: close\r\n\r\n".encode() + raw)
    try:
        await writer.drain()
    finally:
        writer.close()


async def sse(reader: asyncio.StreamReader, writer, q: asyncio.Queue, done) -> None:
    """알림을 흘린다 — 페이지(앱 서버 중계)가 연결을 닫으면 읽기 쪽 EOF 로 곧바로 안다(keepalive 쓰기를 기다리지 않는다 · A3 브리지 수명)."""
    writer.write(b"HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nCache-Control: no-store\r\n"
                 b"X-Accel-Buffering: no\r\nConnection: keep-alive\r\n\r\n")
    eof = asyncio.ensure_future(reader.read(1))
    try:
        while True:
            get = asyncio.ensure_future(q.get())
            fin, _ = await asyncio.wait({get, eof}, timeout=15, return_when=asyncio.FIRST_COMPLETED)
            if eof in fin:
                get.cancel()
                break
            if get in fin:
                writer.write(f"data: {get.result()}\n\n".encode())
            else:
                get.cancel()
                writer.write(b": keepalive\n\n")
            await writer.drain()
    except (ConnectionError, asyncio.CancelledError):
        pass
    finally:
        eof.cancel()
        done()
        writer.close()


async def amain(a) -> None:
    loop = asyncio.get_running_loop()
    pool = ThreadPoolExecutor(max_workers=1)
    t = time.perf_counter()
    brain = await loop.run_in_executor(pool, lambda: Brain(a.llm, a.asr, a.tts, PERSONA))
    await loop.run_in_executor(pool, brain.warm)
    svc = Service(a, brain, pool, loop)

    async def on_ws(ws):
        try:
            await Session(svc, ws).run()
        except websockets.ConnectionClosed:
            pass

    stop = asyncio.Event()
    for s in (signal.SIGINT, signal.SIGTERM):
        loop.add_signal_handler(s, stop.set)
    http = await asyncio.start_server(svc.handle, "127.0.0.1", a.port)
    async with http, websockets.serve(on_ws, "127.0.0.1", a.ws_port, max_size=None):
        asyncio.create_task(svc.watchdog())
        log(ev="ready", port=a.port, ws_port=a.ws_port, asr=brain.asr.name, tts=brain.tts.name, load_ms=round((time.perf_counter() - t) * 1000))
        await stop.wait()
    svc.close()


def main() -> None:
    ap = argparse.ArgumentParser()
    ap.add_argument("--hub", default="http://127.0.0.1:1984/media")
    ap.add_argument("--port", type=int, default=5592)
    ap.add_argument("--ws-port", type=int, default=8767)
    ap.add_argument("--llm", default="http://127.0.0.1:8092")
    ap.add_argument("--asr", default="0.6b")
    ap.add_argument("--tts", default="supertonic", help="supertonic(기본 — A/B 20261205a: 첫 음성 p50 약 0.4초 빠름) | qwen")
    ap.add_argument("--rate", type=int, default=24000)
    ap.add_argument("--bridge", default="")
    ap.add_argument("--bot-key", default="ox_k_bot")
    ap.add_argument("--bot-secret", default="ox_s_bot")
    ap.add_argument("--log-dir", default="")
    ap.add_argument("--wav-dir", default="", help="진단 판만 — 턴 · 답 소리를 wav 로 남긴다")
    ap.add_argument("--ticket-secret", default=os.environ.get("TALK_TICKET_SECRET", ""))
    a = ap.parse_args()
    if not a.ticket_secret:
        sys.exit("TALK_TICKET_SECRET(또는 --ticket-secret) 가 없다 — 앱 서버와 같은 값")
    asyncio.run(amain(a))


if __name__ == "__main__":
    main()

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
from pathlib import Path
from urllib.parse import parse_qs, urlsplit

import numpy as np
import websockets
from aidemo.asr import resample
from aidemo.bench import llm_stream
from aidemo.brain import Brain, Timing

ROOM_PREFIX = "talk-"
PERSONA = ("너는 OxLENS 다. 실시간 음성과 영상을 중계하는 미디어 서버이고, 지금 방문자와 네 무전 방에서 직접 이야기하고 있다. "
           "1인칭으로 말한다. 예를 들어 OxLENS 는 서버다 가 아니라 저는 서버예요 라고 말한다. 방문자는 무전 버튼을 탭해서 한 번씩 말한다. "
           "한국어 해요체로 한두 문장, 짧고 친근하게 답한다. 목록 · 기호 · 이모지 · 한자는 쓰지 않는다. "
           "모르는 것은 모른다고 말한다. 날씨 · 뉴스 · 지금 시각 같은 실시간 정보는 알 수 없으니 지어내지 말고 모른다고 한다. 이 대화에서 앞서 오간 말은 기억하고 그대로 답한다.\n\n"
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


_CLAUSE = re.compile(r"[,.?!。](\s|$)")
_SENT = re.compile(r"[.?!。](\s|$)")
FIRST_PIECE_MIN = 6           # 첫 조각을 쉼표에서 끊을 때 최소 글자 수


def pieces(chunks) -> "Iterator[str]":
    """흘러오는 LLM 글을 TTS 조각으로 — 첫 조각만 첫 쉼표(또는 문장 끝)에서, 그 뒤는 문장 끝에서 끊는다.
    Supertonic 은 조각을 통째로 합성해 합성 시간이 길이에 비례한다 — 첫 조각을 짧게 해 첫 음성을 당긴다(A/B 20261205a AB2)."""
    buf, first = "", True
    for c in chunks:
        buf += c
        while True:
            pat = _CLAUSE if first else _SENT
            m = next((x for x in pat.finditer(buf) if not first or x.start() + 1 >= FIRST_PIECE_MIN), None)
            if not m:
                break
            piece, buf = buf[: m.start() + 1].strip(), buf[m.end():]
            if piece:
                first = False
                yield piece
    if buf.strip():
        yield buf.strip()


_PARTICLE = r"(?: +(?=(?:은|는|이|가|을|를|의|에|에서|에는|로|으로|와|과|도|만|랑|이랑|예요|이에요|입니다|이죠|라고|이라고)(?![가-힣])))?"
READ = [(re.compile(term + _PARTICLE, re.I), say) for term, say in
        [(r"ox\s*lens", "옥스 렌즈"), (r"livekit", "라이브킷"), (r"mediasoup", "미디어수프"), (r"TLA\+", "티엘에이 플러스"), (r"anthropic", "앤트로픽")]]
# TTS 에 넘길 때만 바꾼다 · 화면 글자는 그대로 · 바꾼 말 바로 뒤 조사 앞 띄어쓰기만 붙인다(합성 → 받아쓰기 되짚기 20261205a 페르소나 절)


def readable(s: str) -> str:
    for pat, say in READ:
        s = pat.sub(say, s)
    return s


def speak(brain: Brain, history: list[dict], out_rate: int, timing: Timing, cancelled):
    """aidemo Brain.speak 와 같은 일 — 끊는 곳만 pieces() 로(첫 조각 쉼표)."""
    msgs = [{"role": "system", "content": PERSONA}, *history]
    for s in pieces(llm_stream(brain.llm_url, msgs)):
        if cancelled():
            return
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
        self.busy = False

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
        elif t == "turn.start":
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
            log(ev="reply.state", room=self.room and self.room.id, **{k: v for k, v in ev.items() if k != "type"})
        elif t == "mark":
            said = self.pending.pop(ev["name"], None)
            if said and ev.get("status") == "played" and self.room:
                self.room.history.append({"role": "assistant", "content": said})
                trim(self.room.history)
            log(ev="mark", room=self.room and self.room.id, name=ev["name"], status=ev.get("status"))
        elif t in ("gap", "stop", "participant"):
            if t != "gap":
                log(ev=t, room=self.room and self.room.id, **{k: v for k, v in ev.items() if k != "type"})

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
            await self.answer(turn, tm, wall_end, loop)
        finally:
            self.busy = False
            svc.last_use = time.monotonic()
            if self.room and self.room.state in ("thinking", "speaking"):
                svc.set_state(self.room, "ready")

    async def answer(self, turn: int, tm: Timing, wall_end: int, loop) -> None:
        svc, room = self.svc, self.room
        self.reply_n += 1
        rid = f"r{self.reply_n}"
        q: asyncio.Queue = asyncio.Queue()
        hist = list(room.history)
        done = object()

        def work() -> None:
            try:
                for s, pcm in speak(svc.brain, hist, self.rate, tm, cancelled=lambda: rid in self.cancel):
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
        if started:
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

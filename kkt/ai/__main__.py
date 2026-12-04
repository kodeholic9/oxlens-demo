# author: kodeholic (powered by Claude)
"""쿵쿵따 AI 서비스(고객 AI 쪽) — 설계 20261204a K3 · K11.

    PYTHONPATH=kkt:../oxlens-labs/aidemo ../oxlens-labs/aidemo/.venv/bin/python -m ai --port 8766 --referee http://127.0.0.1:5591

브리지(oxbridge-ai)가 방마다 이 WS(`/agent`)로 붙는다(이음매 SDK:RULE-PLAT-AGENT-*). 역할 둘:
① 받아쓰기 — 다른 사람의 턴(발언권 한 번) PCM 을 ASR 로 글자로 바꿔 심판에 `POST /kkt/internal/heard`.
② AI 플레이어 — 심판 SSE(`/kkt/internal/ai`)의 `ai_turn` 을 받으면 사전에서 낱말을 골라(LLM 안 씀) TTS 로 말한다:
   reply.start → PCM → reply.end. 브리지가 발언권을 누르고 놓는다. 말한 낱말은 `POST /kkt/internal/said`.
ASR · TTS 는 aidemo 감싸개(Qwen3-ASR 0.6B · Qwen3-TTS 0.6B)를 그대로 쓴다. 모델 호출은 스레드 하나로 줄 세운다.
"""
from __future__ import annotations

import argparse
import asyncio
import json
import random
import sys
import time
from concurrent.futures import ThreadPoolExecutor
from urllib.parse import urlsplit

import numpy as np
import websockets
from aidemo.asr import QwenAsr, resample
from aidemo.tts import make as make_tts

from referee.rules import Words, starts

TURN_CLOSE_MS = 200      # 브리지 turn.end 는 닫기 유예만큼 늦다(SDK:RULE-PLAT-AGENT turn)
ATTACK = {"easy": 0.0, "normal": 0.15, "hard": 0.4}


def now_ms() -> int:
    return int(time.time() * 1000)


def log(**kw) -> None:
    print(json.dumps({"wall_ms": now_ms(), **kw}, ensure_ascii=False), flush=True)


def pcm16(x: np.ndarray) -> bytes:
    return (np.clip(x, -1.0, 1.0) * 32767).astype("<i2").tobytes()


async def post(base: str, path: str, obj: dict) -> int:
    u = urlsplit(base)
    r, w = await asyncio.open_connection(u.hostname, u.port or 80)
    raw = json.dumps(obj, ensure_ascii=False).encode()
    w.write(f"POST {path} HTTP/1.1\r\nHost: {u.hostname}\r\nContent-Type: application/json\r\nContent-Length: {len(raw)}\r\n"
            f"Connection: close\r\n\r\n".encode() + raw)
    await w.drain()
    line = await r.readline()
    w.close()
    try:
        return int(line.split()[1])
    except (IndexError, ValueError):
        return 0


class Picker:
    """낱말 고르기 — 흔한 말(사전 둘째 칸 친숙도 · kkt/tools/rank_words.py)을 앞에 둔다."""

    def __init__(self, words: Words):
        self.words = words
        self.score = {w: -c for w, c in words.cost.items()}

    def pick(self, need: list[str], length: int, next_length: int, level: str, used: set[str]) -> tuple[str | None, bool]:
        cands = self.words.starting(length, set(need)) if need else [w for w in self.words.all if len(w) == length]
        cands = [w for w in cands if w not in used] or cands
        if not cands:
            return None, False
        dead = [w for w in cands if self.words.dead_end(w, next_length)]
        live = [w for w in cands if not self.words.dead_end(w, next_length)]
        attack = bool(dead) and (not live or random.random() < ATTACK.get(level, 0.15))
        pool = dead if attack else live
        pool.sort(key=lambda w: -self.score[w])
        top = pool[: max(3, min(12, len(pool) // 10))]
        return random.choice(top), attack


class Brain:
    """ASR · TTS. TTS 기본 = Supertonic 3 — 낱말 하나를 0.38 ~ 0.40초에 통째로 짓는다(Qwen3-TTS 는 짧은 낱말에서 1.0 ~ 1.6초라 마디를 넘겼다 ·
    context 202612/20261204b 진행). Supertonic 가중치는 기계 생성 음성임을 밝혀야 해서 화면에 「AI voice (synthesized)」를 적는다."""

    def __init__(self, asr_size: str, tts: str):
        self.asr = QwenAsr(asr_size)
        self.tts = make_tts(tts)

    def warm(self) -> None:
        self.asr.text(np.zeros(16000, dtype=np.float32))
        self.say("가나다")

    def hear(self, pcm: bytes, rate: int) -> str:
        """턴 하나 → 글자. 힌트(system_prompt · hotwords)는 주지 않는다 — A/B(say 음성 37 낱말)에서 맞게 인정이
        힌트 없음 30 · 문맥 문장 25 · 문장+hotwords 29 였고, 힌트를 준 판은 그 문장 · 목록을 그대로 받아 적었다(context 202612/20261204b 진행)."""
        x = np.frombuffer(pcm, dtype="<i2").astype(np.float32) / 32768
        return self.asr.text(resample(x, rate, 16000))

    def say(self, text: str, rate: int = 24000) -> np.ndarray:
        parts = [resample(chunk, sr, rate) for chunk, sr in self.tts.stream(text)]
        return trim(np.concatenate(parts), rate) if parts else np.zeros(0, dtype=np.float32)


def trim(x: np.ndarray, rate: int, floor: float = 0.02, keep_ms: int = 30) -> np.ndarray:
    """앞뒤 무음을 자른다(마디 안에 들도록) — 문턱 위 첫 · 끝 표본에서 keep_ms 씩 남긴다."""
    loud = np.flatnonzero(np.abs(x) > floor)
    if loud.size == 0:
        return x[:0]
    k = int(rate * keep_ms / 1000)
    return x[max(0, loud[0] - k): min(len(x), loud[-1] + k)]


class Service:
    def __init__(self, a, brain: Brain, picker: Picker):
        self.a, self.brain, self.picker = a, brain, picker
        self.pool = ThreadPoolExecutor(max_workers=1)
        self.sessions: dict[str, "Session"] = {}
        self.suffix: np.ndarray | None = None

    async def referee_events(self) -> None:
        u = urlsplit(self.a.referee)
        while True:
            try:
                r, w = await asyncio.open_connection(u.hostname, u.port or 80)
                w.write(f"GET /kkt/internal/ai HTTP/1.1\r\nHost: {u.hostname}\r\nAccept: text/event-stream\r\n\r\n".encode())
                await w.drain()
                log(ev="referee_connected")
                while line := await r.readline():
                    if line.startswith(b"data: "):
                        ev = json.loads(line[6:])
                        s = self.sessions.get(ev.get("room"))
                        if ev.get("type") == "ai_turn":
                            if s:
                                asyncio.create_task(s.play(ev))
                            else:
                                log(ev="ai_turn_no_bridge", room=ev.get("room"))
            except (ConnectionError, OSError) as e:
                log(ev="referee_lost", err=str(e))
            await asyncio.sleep(1)


class Session:
    """브리지 연결 하나(방 하나)."""

    def __init__(self, svc: Service, ws):
        self.svc, self.ws = svc, ws
        self.room = ""
        self.user = ""
        self.rate = 24000
        self.turn_pcm: dict[int, bytearray] = {}
        self.turn_who: dict[int, str] = {}
        self.open_turn: int | None = None
        self.reply_n = 0
        self.used: set[str] = set()

    async def run(self) -> None:
        async for m in self.ws:
            if isinstance(m, (bytes, bytearray)):
                if self.open_turn is not None and len(m) > 8 and m[0] == 1:
                    self.turn_pcm.setdefault(self.open_turn, bytearray()).extend(m[8:])
                continue
            ev = json.loads(m)
            t = ev.get("type")
            if t == "start":
                self.room = ev.get("room") or ""
                self.user = (ev.get("agent") or {}).get("user_id", "")
                self.rate = int(ev["audio"]["rate"])
                self.svc.sessions[self.room] = self
                log(ev="bridge_start", room=self.room, agent=self.user, rate=self.rate, resumed=ev.get("resumed"))
            elif t == "turn.start":
                self.open_turn = ev["turn"]
                self.turn_who[ev["turn"]] = (ev.get("speaker") or {}).get("user_id", "?")
            elif t == "turn.end":
                self.open_turn = None
                t_end = now_ms() - TURN_CLOSE_MS
                asyncio.create_task(self.transcribe(ev["turn"], t_end))
            elif t == "reply.state":
                log(ev="reply.state", room=self.room, **{k: v for k, v in ev.items() if k != "type"})
            elif t in ("gap", "stop"):
                log(ev=t, room=self.room, **{k: v for k, v in ev.items() if k != "type"})
        if self.svc.sessions.get(self.room) is self:
            del self.svc.sessions[self.room]

    async def transcribe(self, turn: int, t_end: int) -> None:
        pcm = bytes(self.turn_pcm.pop(turn, b""))
        who = self.turn_who.pop(turn, "?")
        dur_ms = round(len(pcm) / 2 / self.rate * 1000)
        t = time.perf_counter()
        text = await asyncio.get_running_loop().run_in_executor(self.svc.pool, self.svc.brain.hear, pcm, self.rate) if pcm else ""
        asr_ms = round((time.perf_counter() - t) * 1000)
        log(ev="heard", room=self.room, user=who, turn=turn, text=text, dur_ms=dur_ms, asr_ms=asr_ms)
        await post(self.svc.a.referee, "/kkt/internal/heard",
                   {"room": self.room, "user": who, "text": text, "t_end": t_end, "asr_ms": asr_ms, "dur_ms": dur_ms})

    async def play(self, ev: dict) -> None:
        if ev.get("round") and ev.get("bar") == 0:
            self.used.clear()
        word, attack = self.svc.picker.pick(ev.get("need") or [], int(ev["length"]), int(ev["next_length"]),
                                           ev.get("level", "normal"), self.used)
        t_pick = now_ms()
        if not word:
            log(ev="ai_no_word", room=self.room, need=ev.get("need"))
            return
        self.used.add(word)
        loop = asyncio.get_running_loop()
        t = time.perf_counter()
        pcm = await loop.run_in_executor(self.svc.pool, self.svc.brain.say, f"{word}!", self.rate)
        tts_ms = round((time.perf_counter() - t) * 1000)
        start, end = int(ev["start"]), int(ev["end"])
        if now_ms() < start:
            await asyncio.sleep((start - now_ms()) / 1000)
        # 「쿵쿵따!」를 덧붙일 틈이 있으면 붙인다(마디 끝 150ms 전까지 · 송출은 실시간)
        suffix = self.svc.suffix
        if len(pcm) and suffix is not None and now_ms() + (len(pcm) + len(suffix)) / self.rate * 1000 + 80 < end - 150:
            pcm = np.concatenate([pcm, np.zeros(int(self.rate * 0.08), dtype=np.float32), suffix])
        self.reply_n += 1
        rid = f"r{self.reply_n}"
        t_first = now_ms()
        sent = len(pcm)
        if sent:
            await self.ws.send(json.dumps({"type": "reply.start", "reply": rid}))
            b = pcm16(pcm)
            step = self.rate // 50 * 2   # 20ms
            for i in range(0, len(b), step):
                await self.ws.send(b[i:i + step])
            await self.ws.send(json.dumps({"type": "reply.end", "reply": rid}))
        dur_ms = round(sent / self.rate * 1000)
        log(ev="ai_said", room=self.room, bar=ev.get("bar"), word=word, attack=attack, tts_ms=tts_ms,
            dur_ms=dur_ms, pick_lag_ms=t_pick - int(ev["now"]), first_rel_start_ms=t_first - start, end_rel_ms=t_first + dur_ms - end)
        if not sent:
            return
        await post(self.svc.a.referee, "/kkt/internal/said",
                   {"room": self.room, "user": self.user, "bar": ev.get("bar"), "word": word, "t_end": t_first + dur_ms})


async def amain(a) -> None:
    loop = asyncio.get_running_loop()
    t = time.perf_counter()
    pool0 = ThreadPoolExecutor(max_workers=1)
    brain = await loop.run_in_executor(pool0, lambda: Brain(a.asr, a.tts))
    await loop.run_in_executor(pool0, brain.warm)
    picker = Picker(Words.load(a.words))
    svc = Service(a, brain, picker)
    svc.pool = pool0
    svc.suffix = await loop.run_in_executor(pool0, brain.say, "쿵쿵따!", a.rate)
    log(ev="ready", port=a.port, load_ms=round((time.perf_counter() - t) * 1000), suffix_ms=round(len(svc.suffix) / a.rate * 1000))

    async def handler(ws):
        try:
            await Session(svc, ws).run()
        except websockets.ConnectionClosed:
            pass

    asyncio.create_task(svc.referee_events())
    async with websockets.serve(handler, "127.0.0.1", a.port, max_size=None):
        await asyncio.Future()


def main() -> None:
    from pathlib import Path
    here = Path(__file__).resolve().parents[1]
    ap = argparse.ArgumentParser()
    ap.add_argument("--port", type=int, default=8766)
    ap.add_argument("--referee", default="http://127.0.0.1:5591")
    ap.add_argument("--asr", default="0.6b")
    ap.add_argument("--tts", default="supertonic", help="supertonic(기본 · 빠름) | qwen")
    ap.add_argument("--rate", type=int, default=24000)
    ap.add_argument("--words", default=str(here / "data" / "words.tsv"))
    try:
        asyncio.run(amain(ap.parse_args()))
    except KeyboardInterrupt:
        sys.exit(0)


if __name__ == "__main__":
    main()

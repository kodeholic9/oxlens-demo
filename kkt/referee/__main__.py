# author: kodeholic (powered by Claude)
"""쿵쿵따 심판(앱 서버 쪽 3rd) — 설계 20261204a K2 · K15 · K16.

    kkt/.venv/bin/python -m referee --hub http://127.0.0.1:1984/media --zenoh tls/127.0.0.1:7591 --ns oxdemolocal \
        --pki .local/pki --port 5591 --words kkt/data/words.tsv --bridge ../oxlens-sdk-peer/target/debug/oxbridge-ai

HTTP(loopback 만 · 데모 앱 서버가 `/kkt/*` 를 중계한다 — `/kkt/internal/*` 은 중계하지 않는다):
  GET  /kkt/time                         {now}
  GET  /kkt/events?room&user&ticket      SSE — 방 상태(game.view) 를 바뀔 때마다
  POST /kkt/cmd {room,user,ticket,cmd,patch?}   cmd = start | stop | config
  GET  /kkt/internal/ai                  SSE — AI 서비스용(ai_turn)
  POST /kkt/internal/heard {room,user,text,t_end}   받아쓰기 결과
  POST /kkt/internal/said  {room,user,bar,word,t}   AI 가 말한 낱말
표(ticket) = HMAC-SHA256(비밀, "room\\nuser") 앞 32자 — 앱 서버가 토큰과 함께 낸다.
로그 = 표준 출력 JSON 한 줄(사유 로그 — verdict · ctl · 사실 · 브리지).
"""
from __future__ import annotations

import argparse
import asyncio
import hashlib
import hmac
import json
import os
import signal
import subprocess
import sys
import threading
import time
import urllib.request
from pathlib import Path
from urllib.parse import parse_qs, urlsplit

from .game import Game
from .hook import Hook
from .rules import Words

ROOM_PREFIX = "kkt-"
LOG_FACTS = {"floor_granted", "floor_released", "floor_revoked", "permission_changed"}


def now_ms() -> int:
    return int(time.time() * 1000)


_LOG_LOCK = threading.Lock()


def log(**kw) -> None:
    """한 줄 JSON — hook 스레드(ctl 결과)와 본 루프가 같이 쓰므로 잠근다(한 줄에 둘이 섞이지 않게)."""
    line = json.dumps({"wall_ms": now_ms(), **kw}, ensure_ascii=False)
    with _LOG_LOCK:
        sys.stdout.write(line + "\n")
        sys.stdout.flush()


class Referee:
    def __init__(self, a, loop: asyncio.AbstractEventLoop):
        self.a, self.loop = a, loop
        self.words = Words.load(a.words)
        self.games: dict[str, Game] = {}
        self.subs: dict[str, set[asyncio.Queue]] = {}
        self.ai_subs: set[asyncio.Queue] = set()
        self.bridges: dict[str, subprocess.Popen] = {}
        self.bridge_kill: dict[str, asyncio.TimerHandle] = {}
        self.dirty: set[str] = set()
        self.secret = a.ticket_secret.encode()
        pki = Path(a.pki)
        self.hook = Hook(a.zenoh, a.ns, a.account, {"ca": str(pki / "ca.pem"), "cert": str(pki / f"{a.account}.pem"),
                                                    "key": str(pki / f"{a.account}.key")}, loop, self.on_facts, log)
        log(ev="ready", port=a.port, words=len(self.words.all))

    # ── Ops(상태기 출력) ────────────────────────────────────────────
    def now(self) -> int:
        return now_ms()

    def log(self, **kw) -> None:
        log(**kw)

    def at(self, ms: int, fn) -> None:
        self.loop.call_later(max(0.0, (ms - now_ms()) / 1000), fn)

    def ctl(self, room: str, user: str, floor: bool) -> None:
        self.hook.ctl_floor(room, user, floor)

    def emit(self, room: str) -> None:
        if room in self.dirty:
            return
        self.dirty.add(room)
        self.loop.call_soon(self._flush, room)

    def _flush(self, room: str) -> None:
        self.dirty.discard(room)
        g = self.games.get(room)
        if not g:
            return
        msg = json.dumps({"type": "state", **g.view()}, ensure_ascii=False)
        for q in self.subs.get(room, ()):
            q.put_nowait(msg)

    def ai_turn(self, room: str, info: dict) -> None:
        msg = json.dumps({"type": "ai_turn", "room": room, "now": now_ms(), **info}, ensure_ascii=False)
        log(ev="ai_turn", room=room, **info)
        for q in self.ai_subs:
            q.put_nowait(msg)
        if not self.ai_subs:
            log(ev="ai_turn_nobody", room=room)

    # ── 방 · 사실 ───────────────────────────────────────────────────
    def game(self, room: str) -> Game:
        g = self.games.get(room)
        if g is None:
            g = self.games[room] = Game(room, self, self.words)
            log(ev="game_new", room=room)
        return g

    def on_facts(self, facts: list[dict]) -> None:
        for f in facts:
            room, t, body = f.get("room_id") or "", f.get("type"), f.get("body") or {}
            if not room.startswith(ROOM_PREFIX):
                continue
            if t in LOG_FACTS:
                log(ev="fact", type=t, room=room, t=f.get("t"), body=body)
            if t == "participant_joined":
                user, ptype = body.get("user_id"), int(body.get("participant_type") or 0)
                if not user:
                    continue
                self.game(room).joined(user, ptype)
                if ptype != 2:
                    self.ensure_bridge(room)
            elif t == "participant_left":
                g = self.games.get(room)
                if g and body.get("user_id"):
                    g.left(body["user_id"])
                    if not g.humans():
                        self.schedule_bridge_kill(room)
            elif t == "room_closed":
                self.kill_bridge(room)
                g = self.games.pop(room, None)
                if g:
                    g.stop("closed")
                log(ev="room_closed", room=room)

    # ── 브리지(방마다 하나 · 심판의 귀 + AI 자리) ────────────────────
    def ai_user(self, room: str) -> str:
        return "AI-" + room[len(ROOM_PREFIX):]

    def mint(self, user: str) -> str:
        body = json.dumps({"api_key": self.a.bot_key, "api_secret": self.a.bot_secret, "user_id": user, "participant_type": 2,
                           "metadata": {"name": "AI"},
                           "permission": {"publish_audio": True, "publish_video": False, "publish_screen": False,
                                          "floor_request": False}}).encode()
        req = urllib.request.Request(f"{self.a.hub}/auth/token", data=body, headers={"Content-Type": "application/json"})
        with urllib.request.urlopen(req, timeout=5) as r:
            return json.loads(r.read())["token"]

    def ensure_bridge(self, room: str) -> None:
        h = self.bridge_kill.pop(room, None)
        if h:
            h.cancel()
        p = self.bridges.get(room)
        if p and p.poll() is None:
            return
        if not self.a.bridge or not os.path.exists(self.a.bridge):
            log(ev="bridge_skip", room=room, why="no binary")
            return
        user = self.ai_user(room)
        try:
            tok = self.mint(user)
        except Exception as e:
            log(ev="bridge_token_fail", room=room, err=str(e))
            return
        out = open(Path(self.a.log_dir) / f"kkt-bridge-{room}.out", "ab") if self.a.log_dir else subprocess.DEVNULL
        args = [self.a.bridge, "--base", self.a.hub, "--room", room, "--ai-url", self.a.ai_url, "--token", tok,
                "--user", user, "--rate", str(self.a.rate)]
        self.bridges[room] = subprocess.Popen(args, stdout=out, stderr=subprocess.STDOUT, start_new_session=True)
        log(ev="bridge_start", room=room, user=user, pid=self.bridges[room].pid)

    def schedule_bridge_kill(self, room: str) -> None:
        if room in self.bridge_kill:
            return
        self.bridge_kill[room] = self.loop.call_later(10, self.kill_bridge, room)

    def kill_bridge(self, room: str) -> None:
        self.bridge_kill.pop(room, None)
        p = self.bridges.pop(room, None)
        if p and p.poll() is None:
            p.terminate()
            log(ev="bridge_stop", room=room, pid=p.pid)

    def close(self) -> None:
        for room in list(self.bridges):
            self.kill_bridge(room)
        self.hook.close()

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
        lines = head.decode("latin-1").split("\r\n")
        method, target, _ = (lines[0].split(" ") + ["", "", ""])[:3]
        hdr = {k.strip().lower(): v.strip() for k, v in (ln.split(":", 1) for ln in lines[1:] if ":" in ln)}
        body = b""
        n = int(hdr.get("content-length") or 0)
        if n:
            if n > 8192:
                return await self.reply(writer, 413, {"error": "body"})
            body = await reader.readexactly(n)
        u = urlsplit(target)
        qs = {k: v[0] for k, v in parse_qs(u.query).items()}
        try:
            data = json.loads(body or b"{}")
        except ValueError:
            return await self.reply(writer, 400, {"error": "json"})
        path = u.path
        if method == "GET" and path == "/kkt/time":
            return await self.reply(writer, 200, {"now": now_ms()})
        if method == "GET" and path == "/kkt/events":
            room, user = qs.get("room", ""), qs.get("user", "")
            if not room.startswith(ROOM_PREFIX) or not self.ticket_ok(room, user, qs.get("ticket", "")):
                return await self.reply(writer, 403, {"error": "ticket"})
            q: asyncio.Queue = asyncio.Queue()
            self.subs.setdefault(room, set()).add(q)
            q.put_nowait(json.dumps({"type": "state", **self.game(room).view()}, ensure_ascii=False))
            return await self.sse(writer, q, lambda: self.subs.get(room, set()).discard(q))
        if method == "POST" and path == "/kkt/cmd":
            room, user = data.get("room", ""), data.get("user", "")
            if not room.startswith(ROOM_PREFIX) or not self.ticket_ok(room, user, data.get("ticket", "")):
                return await self.reply(writer, 403, {"error": "ticket"})
            g = self.game(room)
            cmd = data.get("cmd")
            if cmd == "start":
                err = g.start(user)
            elif cmd == "stop":
                err = "host" if user != g.host else g.stop("host")
            elif cmd == "config":
                err = g.configure(user, data.get("patch") or {})
            else:
                err = "cmd"
            log(ev="cmd", room=room, user=user, cmd=cmd, patch=data.get("patch"), err=err)
            return await self.reply(writer, 409 if err else 200, {"error": err} if err else {"ok": True})
        if path.startswith("/kkt/internal/"):
            if writer.get_extra_info("peername", ("",))[0] not in ("127.0.0.1", "::1"):
                return await self.reply(writer, 403, {"error": "local"})
            if method == "GET" and path == "/kkt/internal/ai":
                q = asyncio.Queue()
                self.ai_subs.add(q)
                log(ev="ai_connected", n=len(self.ai_subs))
                return await self.sse(writer, q, lambda: self.ai_subs.discard(q))
            if method == "POST" and path in ("/kkt/internal/heard", "/kkt/internal/said"):
                g = self.games.get(data.get("room", ""))
                if not g:
                    return await self.reply(writer, 404, {"error": "room"})
                text = data.get("text") if path.endswith("heard") else data.get("word")
                log(ev=path.rsplit("/", 1)[1], room=g.room, user=data.get("user"), text=text, bar=data.get("bar"),
                    t_end=data.get("t_end"), asr_ms=data.get("asr_ms"), dur_ms=data.get("dur_ms"))
                if path.endswith("said"):
                    g.said(data.get("user", ""), int(data.get("bar") or 0), text or "", int(data.get("t_end") or now_ms()))
                else:
                    g.heard(data.get("user", ""), text or "", int(data.get("t_end") or now_ms()))
                return await self.reply(writer, 200, {"ok": True})
        return await self.reply(writer, 404, {"error": "path"})

    async def reply(self, writer, status: int, obj: dict) -> None:
        raw = json.dumps(obj, ensure_ascii=False).encode()
        writer.write(f"HTTP/1.1 {status} X\r\nContent-Type: application/json; charset=utf-8\r\nCache-Control: no-store\r\n"
                     f"Content-Length: {len(raw)}\r\nConnection: close\r\n\r\n".encode() + raw)
        try:
            await writer.drain()
        finally:
            writer.close()

    async def sse(self, writer, q: asyncio.Queue, done) -> None:
        writer.write(b"HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nCache-Control: no-store\r\n"
                     b"X-Accel-Buffering: no\r\nConnection: keep-alive\r\n\r\n")
        try:
            while True:
                try:
                    msg = await asyncio.wait_for(q.get(), 15)
                    writer.write(f"data: {msg}\n\n".encode())
                except asyncio.TimeoutError:
                    writer.write(b": keepalive\n\n")
                await writer.drain()
        except (ConnectionError, asyncio.CancelledError):
            pass
        finally:
            done()
            writer.close()


async def amain(a) -> None:
    loop = asyncio.get_running_loop()
    ref = Referee(a, loop)
    server = await asyncio.start_server(ref.handle, "127.0.0.1", a.port)
    stop = asyncio.Event()
    for s in (signal.SIGINT, signal.SIGTERM):
        loop.add_signal_handler(s, stop.set)
    async with server:
        await stop.wait()
    ref.close()


def main() -> None:
    ap = argparse.ArgumentParser()
    here = Path(__file__).resolve().parents[1]
    ap.add_argument("--hub", default="http://127.0.0.1:1984/media")
    ap.add_argument("--zenoh", default="tls/127.0.0.1:7591")
    ap.add_argument("--ns", default="oxdemolocal")
    ap.add_argument("--account", default="ox_k_kkt")
    ap.add_argument("--pki", required=True)
    ap.add_argument("--port", type=int, default=5591)
    ap.add_argument("--words", default=str(here / "data" / "words.tsv"))
    ap.add_argument("--bridge", default="")
    ap.add_argument("--ai-url", default="ws://127.0.0.1:8766/agent")
    ap.add_argument("--rate", type=int, default=24000)
    ap.add_argument("--bot-key", default="ox_k_bot")
    ap.add_argument("--bot-secret", default="ox_s_bot")
    ap.add_argument("--log-dir", default="")
    ap.add_argument("--ticket-secret", default=os.environ.get("KKT_TICKET_SECRET", ""))
    a = ap.parse_args()
    if not a.ticket_secret:
        sys.exit("KKT_TICKET_SECRET(또는 --ticket-secret) 가 없다 — 앱 서버와 같은 값")
    asyncio.run(amain(a))


if __name__ == "__main__":
    main()

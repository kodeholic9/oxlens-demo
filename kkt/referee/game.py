# author: kodeholic (powered by Claude)
"""쿵쿵따 방 하나의 게임 상태기(설계 20261204a K4 · K6 · K7 · K8 · K11 · K12).

상태(phase): lobby → play → result → (자동) play … · 방장이 stop 하면 lobby.
시각은 모두 UNIX ms(심판 벽시계). 시계 · 출력은 `Ops` 로 받는다 — 시험은 가짜 Ops 로 돌린다.

마디 k(0 부터)의 시작 S_k = t0 + (INTRO + k) · bar_ms, 끝 E_k = S_k + bar_ms. 차례 = order[k % n].
- S_k − UP_LEAD      그 사람 floor_request 올림(ctl)
- E_k + DOWN_GRACE   그 사람 floor_request 내림(마디 끝에 스스로 안 놓은 사람을 끊는다)
- E_k + WAIT_HEARD   그때까지 판정이 없으면 silent 로 진다(말을 안 했거나 발언권을 못 잡음)
판정은 마디 차례대로 한다(앞 마디 판정 전에 뒤 마디 heard 가 와도 기다린다).
"""
from __future__ import annotations

from dataclasses import dataclass, field
from typing import Callable, Protocol

from .rules import Verdict, Words, judge, starts

INTRO = 2            # 「쿵쿵따~리 쿵쿵따!」 구호 마디 수
LEAD_MS = 1500       # 시작을 누른 뒤 구호까지 여유
UP_LEAD = 800
DOWN_GRACE = 300
WAIT_HEARD = 2500
NEXT_ROUND_MS = 6000
BPM = {"slow": 70, "normal": 80, "fast": 95}
COLORS = ["blue", "red", "yellow", "green", "pink", "purple", "orange", "teal"]
AI_COLOR = "silver"
MAX_HUMANS = 6


class Ops(Protocol):
    def now(self) -> int: ...
    def at(self, ms: int, fn: Callable[[], None]) -> None: ...
    def ctl(self, room: str, user: str, floor: bool) -> None: ...
    def emit(self, room: str) -> None: ...
    def ai_turn(self, room: str, info: dict) -> None: ...
    def log(self, **kw) -> None: ...


@dataclass
class Seat:
    user: str
    kind: str          # human | ai
    color: str
    penalties: int = 0
    present: bool = True


@dataclass
class Bar:
    k: int
    user: str
    length: int
    start: int
    end: int
    heard: dict | None = None     # {"text", "t_end"}
    verdict: Verdict | None = None
    need: tuple[str, ...] = ()


@dataclass
class Round:
    n: int
    t0: int
    bar_ms: int
    mode: str
    order: list[str]
    bars: list[Bar] = field(default_factory=list)
    judged: int = 0                # 판정이 끝난 마디 수(다음 판정할 마디 = judged)
    last: str | None = None        # 마지막으로 인정한 낱말
    up: set[str] = field(default_factory=set)
    ai_sent: set[int] = field(default_factory=set)


class Game:
    def __init__(self, room: str, ops: Ops, words: Words):
        self.room, self.ops, self.words = room, ops, words
        self.seats: list[Seat] = []
        self.host: str | None = None
        self.ai_user: str | None = None
        self.settings = {"tempo": "normal", "mode": "3", "ai": False, "level": "normal"}
        self.phase = "lobby"
        self.round: Round | None = None
        self.fail: dict | None = None
        self.next_round_at: int | None = None
        self.starter: str | None = None
        self.gen = 0               # 판이 바뀌면 오른다 — 앞 판의 시한은 버린다
        self.rounds = 0

    # ── 명단 ────────────────────────────────────────────────────────
    def humans(self) -> list[Seat]:
        return [s for s in self.seats if s.kind == "human" and s.present]

    def players(self) -> list[str]:
        out = [s.user for s in self.humans()]
        if self.settings["ai"] and self.ai_user and self._seat(self.ai_user):
            out.append(self.ai_user)
        return out

    def _seat(self, user: str) -> Seat | None:
        return next((s for s in self.seats if s.user == user), None)

    def joined(self, user: str, ptype: int) -> None:
        if ptype == 2:
            self.ai_user = user
            if not self._seat(user):
                self.seats.append(Seat(user, "ai", AI_COLOR))
            else:
                self._seat(user).present = True
        else:
            s = self._seat(user)
            if s:
                s.present = True
            elif len(self.humans()) < MAX_HUMANS:
                used = {x.color for x in self.seats}
                self.seats.append(Seat(user, "human", next(c for c in COLORS if c not in used)))
            if self.host is None or not self._present(self.host):
                self.host = user
        self.ops.log(ev="joined", room=self.room, user=user, ptype=ptype)
        self.ops.emit(self.room)

    def left(self, user: str) -> None:
        s = self._seat(user)
        if not s:
            return
        if self.phase == "lobby" and s.kind == "human":
            self.seats.remove(s)
        else:
            s.present = False
        if user == self.ai_user and s.kind == "ai":
            s.present = False
        if self.host == user:
            h = self.humans()
            self.host = h[0].user if h else None
        if self.phase != "lobby" and len(self.players()) < 2:
            self.stop("players")
        self.ops.log(ev="left", room=self.room, user=user)
        self.ops.emit(self.room)

    def _present(self, user: str) -> bool:
        s = self._seat(user)
        return bool(s and s.present)

    # ── 방장 명령 ───────────────────────────────────────────────────
    def configure(self, user: str, patch: dict) -> str | None:
        if user != self.host:
            return "host"
        if self.phase == "play":
            return "phase"
        for k, allowed in (("tempo", BPM), ("mode", {"3", "32"}), ("level", {"easy", "normal", "hard"})):
            if k in patch:
                if patch[k] not in allowed:
                    return k
                self.settings[k] = patch[k]
        if "ai" in patch:
            self.settings["ai"] = bool(patch["ai"])
        self.ops.emit(self.room)
        return None

    def start(self, user: str) -> str | None:
        if user != self.host:
            return "host"
        if self.phase == "play":
            return "phase"
        if len(self.players()) < 2:
            return "players"
        for s in self.seats:
            s.penalties = 0
        self.rounds = 0
        self.starter = None
        self._begin()
        return None

    def stop(self, why: str = "host") -> None:
        self.gen += 1
        if self.round:
            for u in list(self.round.up):
                self.ops.ctl(self.room, u, False)
        self.phase, self.round, self.next_round_at = "lobby", None, None
        self.ops.log(ev="stop", room=self.room, why=why)
        self.ops.emit(self.room)

    # ── 판 ──────────────────────────────────────────────────────────
    def _begin(self) -> None:
        players = self.players()
        if len(players) < 2:
            self.stop("players")
            return
        if self.starter in players:
            i = players.index(self.starter)
            players = players[i:] + players[:i]
        self.gen += 1
        self.rounds += 1
        bar_ms = round(4 * 60_000 / BPM[self.settings["tempo"]])
        t0 = self.ops.now() + LEAD_MS
        self.round = Round(self.rounds, t0, bar_ms, self.settings["mode"], players)
        self.phase, self.fail, self.next_round_at = "play", None, None
        self.ops.log(ev="round", room=self.room, n=self.rounds, order=players, bar_ms=bar_ms, t0=t0, mode=self.round.mode)
        self._arm(0)
        self.ops.emit(self.room)

    def _length(self, k: int) -> int:
        return 3 if self.round.mode == "3" or k % 2 == 0 else 2

    def _arm(self, k: int) -> None:
        r, g = self.round, self.gen
        start = r.t0 + (INTRO + k) * r.bar_ms
        bar = Bar(k, r.order[k % len(r.order)], self._length(k), start, start + r.bar_ms)
        r.bars.append(bar)
        guard = lambda fn: (lambda: fn() if self.gen == g else None)  # noqa: E731
        self.ops.at(start - UP_LEAD, guard(lambda: self._up(bar)))
        self.ops.at(bar.end + DOWN_GRACE, guard(lambda: self._down(bar.user)))
        self.ops.at(bar.end + WAIT_HEARD, guard(lambda: self._timeout(bar)))
        self.ops.at(start, guard(lambda: self._arm(k + 1)))

    def _up(self, bar: Bar) -> None:
        r = self.round
        r.up.add(bar.user)
        self.ops.ctl(self.room, bar.user, True)
        if bar.user == self.ai_user:
            self._maybe_ai(bar)

    def _down(self, user: str) -> None:
        r = self.round
        r.up.discard(user)
        self.ops.ctl(self.room, user, False)

    def _maybe_ai(self, bar: Bar) -> None:
        """AI 차례 — 앞 마디 판정이 났을 때(또는 첫 마디) 한 번 알린다."""
        r = self.round
        if bar.k in r.ai_sent or r.judged < bar.k:
            return
        r.ai_sent.add(bar.k)
        need = sorted(starts(r.last[-1])) if (bar.k > 0 and r.last) else []
        self.ops.ai_turn(self.room, {"bar": bar.k, "round": r.n, "user": bar.user, "need": need, "length": bar.length,
                                     "start": bar.start, "end": bar.end, "level": self.settings["level"],
                                     "next_length": self._length(bar.k + 1)})

    # ── 들은 말 ─────────────────────────────────────────────────────
    def heard(self, user: str, text: str, t_end: int) -> None:
        """받아쓰기 결과(사람) 또는 AI 가 말한 낱말. 그 사람의 판정 안 난 가장 이른 마디에 붙인다."""
        r = self.round
        if self.phase != "play" or not r:
            self.ops.log(ev="heard_drop", room=self.room, user=user, text=text, why=self.phase)
            return
        bar = next((b for b in r.bars if b.user == user and b.heard is None and b.verdict is None
                    and b.start - UP_LEAD <= t_end), None)
        if bar is None:
            self.ops.log(ev="heard_drop", room=self.room, user=user, text=text, why="no_bar")
            return
        bar.heard = {"text": text, "t_end": t_end}
        self._drain()

    def said(self, user: str, k: int, word: str, t_end: int) -> None:
        """AI 가 말한 낱말 — 받아쓰기를 거치지 않으므로 박자는 송출 끝 시각으로 본다.
        마디 끝 + DOWN_GRACE 를 넘기면 심판이 발언권을 내려 잘린 것이니 낱말 없음(silent)으로 친다."""
        r = self.round
        bar = next((b for b in r.bars if b.k == k and b.user == user), None) if (r and self.phase == "play") else None
        if bar is None or bar.heard is not None:
            self.ops.log(ev="said_drop", room=self.room, user=user, bar=k, word=word)
            return
        late = t_end > bar.end + DOWN_GRACE
        bar.heard = {"text": "" if late else word, "t_end": t_end, "late": late}
        if late:
            self.ops.log(ev="said_late", room=self.room, user=user, bar=k, word=word, over_ms=t_end - bar.end)
        self._drain()

    def _timeout(self, bar: Bar) -> None:
        if bar.verdict is None and bar.heard is None:
            bar.heard = {"text": "", "t_end": None}
            self._drain()

    def _drain(self) -> None:
        r = self.round
        while self.phase == "play" and r.judged < len(r.bars) and r.bars[r.judged].heard is not None:
            bar = r.bars[r.judged]
            need = None if bar.k == 0 or not r.last else starts(r.last[-1])
            v = judge(bar.heard["text"], need, bar.length, self.words)
            bar.verdict, bar.need = v, v.need
            r.judged += 1
            self.ops.log(ev="verdict", room=self.room, round=r.n, bar=bar.k, user=bar.user, ok=v.ok, reason=v.reason,
                         word=v.word, heard=v.heard, need=list(v.need), t_end=bar.heard["t_end"],
                         lag_ms=(self.ops.now() - bar.end))
            if not v.ok:
                self._lose(bar, v)
                return
            r.last = v.word
            nb = r.bars[r.judged] if r.judged < len(r.bars) else None
            if nb and nb.user == self.ai_user and nb.user in r.up:
                self._maybe_ai(nb)
        self.ops.emit(self.room)

    def _lose(self, bar: Bar, v: Verdict) -> None:
        r = self.round
        self.gen += 1
        for u in list(r.up):
            self.ops.ctl(self.room, u, False)
        r.up.clear()
        s = self._seat(bar.user)
        if s:
            s.penalties += 1
        self.phase = "result"
        self.fail = {"user": bar.user, "bar": bar.k, "reason": v.reason, "heard": v.heard, "word": v.word,
                     "need": list(v.need), "at": self.ops.now()}
        self.starter = bar.user
        self.next_round_at = self.ops.now() + NEXT_ROUND_MS
        g = self.gen
        self.ops.at(self.next_round_at, lambda: self._begin() if self.gen == g and self.phase == "result" else None)
        self.ops.emit(self.room)

    # ── 화면용 ──────────────────────────────────────────────────────
    def view(self) -> dict:
        r = self.round
        out = {
            "room": self.room, "now": self.ops.now(), "phase": self.phase, "host": self.host, "settings": dict(self.settings),
            "ai": self.ai_user, "rounds": self.rounds,
            "seats": [{"user": s.user, "kind": s.kind, "color": s.color, "penalties": s.penalties, "present": s.present}
                      for s in self.seats if s.kind == "human" or self.settings["ai"]],
            "fail": self.fail, "nextRoundAt": self.next_round_at,
        }
        if r:
            out["round"] = {
                "n": r.n, "t0": r.t0, "barMs": r.bar_ms, "intro": INTRO, "mode": r.mode, "order": r.order,
                "words": [{"bar": b.k, "user": b.user, "ok": b.verdict.ok, "reason": b.verdict.reason, "word": b.verdict.word,
                           "heard": b.verdict.heard} for b in r.bars if b.verdict],
                "need": sorted(starts(r.last[-1])) if r.last else [],
            }
        return out

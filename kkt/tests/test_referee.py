# author: kodeholic (powered by Claude)
"""심판 판정 · 상태기 시험 — `kkt/.venv/bin/python -m unittest discover -s kkt/tests`."""
import heapq
import itertools
import os
import sys
import unittest

sys.path.insert(0, os.path.join(os.path.dirname(__file__), ".."))

from referee.game import INTRO, UP_LEAD, WAIT_HEARD, Game  # noqa: E402
from referee.rules import Words, dueum, extract, judge, starts  # noqa: E402

W = Words({"일각수", "수소탄", "탄젠트", "산기슭", "정발산", "물난리", "이상해", "해돋이", "이름표", "노래방", "나무꾼",
           "선풍기", "기차", "차림표", "표현", "여름철", "연필통", "통나무", "무지개", "개나리", "리본띠"})


class Rules(unittest.TestCase):
    def test_dueum(self):
        self.assertEqual(dueum("리"), {"이"})       # ㄹ + ㅣ → ㅇ
        self.assertEqual(dueum("래"), {"내"})       # ㄹ + 그 밖 → ㄴ
        self.assertEqual(dueum("녀"), {"여"})       # ㄴ + ㅕ → ㅇ
        self.assertEqual(dueum("나"), set())        # ㄴ + ㅏ 는 그대로
        self.assertEqual(dueum("수"), set())
        self.assertEqual(starts("력"), {"력", "역"})

    def test_extract(self):
        self.assertEqual(extract("수소탄 쿵쿵따.", 3), "수소탄")
        self.assertEqual(extract("수소탄쿵쿵따", 3), "수소탄")
        self.assertEqual(extract("쿵쿵따 리 쿵쿵따", 3), "")
        self.assertEqual(extract("", 3), "")
        self.assertEqual(extract("기차, 쿵쿵따~", 2), "기차")

    def test_judge(self):
        self.assertEqual(judge("일각수 쿵쿵따", None, 3, W).reason, "ok")
        self.assertEqual(judge("수소탄", starts("수"), 3, W).reason, "ok")
        self.assertEqual(judge("이상해", starts("리"), 3, W).reason, "ok")       # 물난리 → 이상해(두음)
        self.assertEqual(judge("탄젠트", starts("수"), 3, W).reason, "chain")
        self.assertEqual(judge("기차", starts("수"), 3, W).reason, "length")
        self.assertEqual(judge("쿵쿵따", starts("수"), 3, W).reason, "silent")
        self.assertEqual(judge("수수깡", starts("수"), 3, W).reason, "unknown")
        v = judge("수소단", starts("수"), 3, W)                                    # ASR 이 「탄」을 「단」으로 — 근사 인정
        self.assertEqual((v.ok, v.reason, v.word), (True, "near", "수소탄"))

    def test_dead_end(self):
        self.assertTrue(W.dead_end("산기슭", 3))
        self.assertFalse(W.dead_end("일각수", 3))


class Clock:
    def __init__(self):
        self.t = 1_000_000
        self.q: list = []
        self.n = itertools.count()
        self.ctls: list = []
        self.ai: list = []
        self.logs: list = []

    def now(self):
        return self.t

    def at(self, ms, fn):
        heapq.heappush(self.q, (ms, next(self.n), fn))

    def ctl(self, room, user, floor):
        self.ctls.append((self.t, user, floor))

    def emit(self, room):
        pass

    def ai_turn(self, room, info):
        self.ai.append(info)

    def log(self, **kw):
        self.logs.append(kw)

    def run_until(self, ms):
        while self.q and self.q[0][0] <= ms:
            t, _, fn = heapq.heappop(self.q)
            self.t = max(self.t, t)
            fn()
        self.t = max(self.t, ms)


class GameFlow(unittest.TestCase):
    def setUp(self):
        self.c = Clock()
        self.g = Game("kkt-t", self.c, W)
        self.g.joined("AAA", 0)
        self.g.joined("BBB", 0)

    def bar(self, k):
        r = self.g.round
        return r.t0 + (INTRO + k) * r.bar_ms

    def test_host_and_start(self):
        self.assertEqual(self.g.host, "AAA")
        self.assertEqual(self.g.start("BBB"), "host")
        self.assertIsNone(self.g.start("AAA"))
        self.assertEqual(self.g.phase, "play")
        self.assertEqual(self.g.round.bar_ms, 3000)   # 80 BPM

    def test_turns_ctl_and_chain(self):
        self.g.start("AAA")
        self.c.run_until(self.bar(0) - UP_LEAD)
        self.assertIn(("AAA", True), [(u, f) for _, u, f in self.c.ctls])
        self.c.run_until(self.bar(1) - 100)
        self.g.heard("AAA", "일각수 쿵쿵따", self.bar(1) + 200)
        self.c.run_until(self.bar(1) + 400)
        self.assertEqual(self.g.round.last, "일각수")
        self.assertIn(("AAA", False), [(u, f) for _, u, f in self.c.ctls])     # 마디 끝 + 0.3초 내림
        self.c.run_until(self.bar(2) - 100)
        self.g.heard("BBB", "수소탄", self.bar(2) + 200)
        self.c.run_until(self.bar(2) + 500)
        self.assertEqual(self.g.round.last, "수소탄")
        self.assertEqual(self.g.phase, "play")

    def test_chain_fail_penalty_and_next_round(self):
        self.g.start("AAA")
        self.c.run_until(self.bar(1))
        self.g.heard("AAA", "일각수", self.bar(1) + 100)
        self.c.run_until(self.bar(2))
        self.g.heard("BBB", "탄젠트", self.bar(2) + 100)
        self.assertEqual(self.g.phase, "result")
        self.assertEqual(self.g.fail["reason"], "chain")
        self.assertEqual(self.g.fail["user"], "BBB")
        self.assertEqual([s.penalties for s in self.g.seats], [0, 1])
        self.c.run_until(self.g.next_round_at + 1)
        self.assertEqual(self.g.phase, "play")
        self.assertEqual(self.g.round.order[0], "BBB")                      # 걸린 사람이 다음 판 첫 사람

    def test_silent_timeout(self):
        self.g.start("AAA")
        self.c.run_until(self.bar(1) + WAIT_HEARD - 1)
        self.assertEqual(self.g.phase, "play")
        self.c.run_until(self.bar(1) + WAIT_HEARD + 1)
        self.assertEqual(self.g.phase, "result")
        self.assertEqual(self.g.fail["reason"], "silent")

    def test_out_of_order_heard_waits(self):
        self.g.start("AAA")
        self.c.run_until(self.bar(1) + 1000)                                # 마디 0(AAA)의 대기 시한 전
        self.g.heard("BBB", "수소탄", self.bar(1) + 900)                    # B 의 받아쓰기가 A 보다 먼저 옴
        self.assertEqual(self.g.round.judged, 0)
        self.g.heard("AAA", "일각수", self.bar(1) + 100)
        self.assertEqual(self.g.round.judged, 2)
        self.assertEqual(self.g.round.last, "수소탄")

    def test_ai_turn_after_previous_verdict(self):
        self.g.joined("AI-t", 2)
        self.g.configure("AAA", {"ai": True})
        self.g.start("AAA")                                                  # 차례 AAA · BBB · AI-t
        self.c.run_until(self.bar(1))
        self.g.heard("AAA", "일각수", self.bar(1) + 100)
        self.c.run_until(self.bar(2))
        self.assertEqual(self.c.ai, [])                                      # B 판정 전에는 AI 에 알리지 않는다
        self.g.heard("BBB", "수소탄", self.bar(2) + 100)
        self.c.run_until(self.bar(2) + 200)
        self.assertEqual(len(self.c.ai), 1)
        self.assertEqual(self.c.ai[0]["need"], ["탄"])
        self.assertEqual(self.c.ai[0]["bar"], 2)

    def test_ai_said_on_time_and_late(self):
        self.g.joined("AI-t", 2)
        self.g.configure("AAA", {"ai": True})
        self.g.start("AAA")
        self.c.run_until(self.bar(1))
        self.g.heard("AAA", "일각수", self.bar(1) + 100)
        self.c.run_until(self.bar(2))
        self.g.heard("BBB", "수소탄", self.bar(2) + 100)
        self.g.said("AI-t", 2, "탄젠트", self.bar(3) - 200)                 # 마디 안에 끝남
        self.assertEqual(self.g.round.last, "탄젠트")
        self.c.run_until(self.bar(4) + 2000)
        self.g.heard("AAA", "트럭", self.bar(4) + 100)                       # 글자 수 틀림 → 걸림
        self.assertEqual(self.g.fail["reason"], "length")
        g2 = Game("kkt-u", self.c, W)
        g2.joined("AAA", 0); g2.joined("AI-u", 2); g2.configure("AAA", {"ai": True}); g2.start("AAA")
        r = g2.round
        b1 = r.t0 + (INTRO + 1) * r.bar_ms
        self.c.run_until(b1)
        g2.heard("AAA", "일각수", b1 + 100)
        g2.said("AI-u", 1, "수소탄", b1 + r.bar_ms + 900)                    # 마디 끝 + 0.9초 — 잘림
        self.assertEqual(g2.fail["reason"], "silent")

    def test_three_two_mode_lengths(self):
        self.g.configure("AAA", {"mode": "32"})
        self.g.start("AAA")
        self.c.run_until(self.bar(1))
        self.assertEqual([b.length for b in self.g.round.bars[:2]], [3, 2])

    def test_leave_mid_game_stops(self):
        self.g.start("AAA")
        self.g.left("BBB")
        self.assertEqual(self.g.phase, "lobby")


if __name__ == "__main__":
    unittest.main()

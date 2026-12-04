# author: kodeholic (powered by Claude)
"""쿵쿵따 판정 — 순수 함수만. 시각 · 입출력 없음(설계 20261204a K8 · K9).

판정 하나 = `judge(heard, need, length, words)` → `Verdict(ok, word, reason, ...)`. 사유는 늘 하나로 정한다:
  ok        인정(글자 그대로)
  near      인정(ASR 근사 — 들은 말과 인정한 말이 다르다)
  silent    낱말 없음(박자 넘김 · 잘림 · 말 안 함)
  length    글자 수 틀림
  chain     앞 낱말 끝 글자(두음 포함)로 시작하지 않음
  unknown   사전에 없음
"""
from __future__ import annotations

import re
from dataclasses import dataclass, field

BASE, CHO, JUNG = 0xAC00, 588, 28
CHOSEONG = "ㄱㄲㄴㄷㄸㄹㅁㅂㅃㅅㅆㅇㅈㅉㅊㅋㅌㅍㅎ"
JUNGSEONG = "ㅏㅐㅑㅒㅓㅔㅕㅖㅗㅘㅙㅚㅛㅜㅝㅞㅟㅠㅡㅢㅣ"
I_LIKE = set("ㅣㅑㅕㅛㅠㅖ")  # 두음법칙에서 ㄴ · ㄹ 이 ㅇ 이 되는 모음
CHANT = set("쿵꿍궁쿤따다타딱리")  # 「쿵쿵따(리)」 구호에 쓰이는 음절 — ASR 결과에서 떼어 낸다
HANGUL_RUN = re.compile(r"[가-힣]+")


def split(ch: str) -> tuple[int, int, int]:
    """음절 → (초성, 중성, 종성) 번호."""
    c = ord(ch) - BASE
    return c // CHO, (c % CHO) // JUNG, c % JUNG


def join(cho: int, jung: int, jong: int) -> str:
    return chr(BASE + cho * CHO + jung * JUNG + jong)


def dueum(ch: str) -> set[str]:
    """첫소리로 바꿔 써도 되는 음절(두음법칙 한 번). 자신은 넣지 않는다.

    ㄹ + (ㅣ ㅑ ㅕ ㅛ ㅠ ㅖ) → ㅇ · ㄹ + 그 밖 → ㄴ · ㄴ + (ㅣ ㅑ ㅕ ㅛ ㅠ ㅖ) → ㅇ.
    원칙상 두 번 바꾸기(라 → 나 → 아)는 없다(나무위키 「공포의 쿵쿵따」 §2).
    """
    if not ("가" <= ch <= "힣"):
        return set()
    cho, jung, jong = split(ch)
    v = JUNGSEONG[jung]
    if CHOSEONG[cho] == "ㄹ":
        return {join(CHOSEONG.index("ㅇ" if v in I_LIKE else "ㄴ"), jung, jong)}
    if CHOSEONG[cho] == "ㄴ" and v in I_LIKE:
        return {join(CHOSEONG.index("ㅇ"), jung, jong)}
    return set()


def starts(last: str) -> set[str]:
    """앞 낱말의 끝 글자 → 다음 낱말이 시작해도 되는 글자들."""
    return {last} | dueum(last)


def jamo(word: str) -> str:
    out = []
    for ch in word:
        cho, jung, jong = split(ch)
        out.append(chr(0x1100 + cho) + chr(0x1161 + jung) + (chr(0x11A7 + jong) if jong else ""))
    return "".join(out)


# 소리로 같은 모음(서울말에서 합류) — ㅐ=ㅔ · ㅒ=ㅖ · ㅙ=ㅚ=ㅞ
_SAME_VOWEL = {JUNGSEONG.index("ㅐ"): JUNGSEONG.index("ㅔ"), JUNGSEONG.index("ㅒ"): JUNGSEONG.index("ㅖ"),
               JUNGSEONG.index("ㅙ"): JUNGSEONG.index("ㅚ"), JUNGSEONG.index("ㅞ"): JUNGSEONG.index("ㅚ")}
_SILENT = CHOSEONG.index("ㅇ")


def sound(word: str) -> str:
    """발음 열쇠 — 자모열에서 소리 없는 첫소리 ㅇ 을 빼고 합류한 모음을 하나로 본다.
    ASR 은 받침이 다음 음절로 넘어간 소리(연음)를 그대로 적기도 한다: 지우개 ↔ 지옥에 · 열쇠 ↔ 열세."""
    out = []
    for ch in word:
        cho, jung, jong = split(ch)
        if cho != _SILENT:
            out.append(chr(0x1100 + cho))
        out.append(chr(0x1161 + _SAME_VOWEL.get(jung, jung)))
        if jong:
            out.append(chr(0x11A7 + jong))
    return "".join(out)


# 소리가 가까운 자모 무리 — 서로 바꾸면 반값(예사 · 거센 · 된소리, ㅗ/ㅜ · ㅓ/ㅗ · ㅏ/ㅓ)
_NEAR_GROUPS = ["ㄱㅋㄲ", "ㄷㅌㄸ", "ㅂㅍㅃ", "ㅈㅊㅉ", "ㅅㅆ", "ㄴㄹ", "ㅗㅜ", "ㅓㅗ", "ㅏㅓ", "ㅕㅛ"]


def _jamo_key(c: str) -> str:
    """조합용 자모(초 · 중 · 종성 코드) → 호환 자모 글자 하나로."""
    o = ord(c)
    if 0x1100 <= o <= 0x1112:
        return CHOSEONG[o - 0x1100]
    if 0x1161 <= o <= 0x1175:
        return JUNGSEONG[o - 0x1161]
    if 0x11A8 <= o <= 0x11C2:
        return "ㄱㄲㄳㄴㄵㄶㄷㄹㄺㄻㄼㄽㄾㄿㅀㅁㅂㅄㅅㅆㅇㅈㅊㅋㅌㅍㅎ"[o - 0x11A8]
    return c


def _sub(x: str, y: str) -> float:
    if x == y:
        return 0.0
    a, b = _jamo_key(x), _jamo_key(y)
    if a == b:
        return 0.0
    return 0.5 if any(a in g and b in g for g in _NEAR_GROUPS) else 1.0


def edit(a: str, b: str) -> float:
    """편집 거리 — 넣기 · 빼기 1, 바꾸기 1(소리가 가까운 자모끼리는 0.5)."""
    prev = [float(i) for i in range(len(b) + 1)]
    for i, x in enumerate(a, 1):
        cur = [float(i)]
        for j, y in enumerate(b, 1):
            cur.append(min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + _sub(x, y)))
        prev = cur
    return prev[-1]


def extract(heard: str, length: int) -> str:
    """ASR 결과 → 낱말 후보. 구호 음절만으로 된 덩어리를 떼고 첫 덩어리를 쓴다.

    첫 덩어리가 짧으면 뒤 덩어리를 이어 붙인다(ASR 이 띄어 적은 한 낱말).

    「수소탄 쿵쿵따.」 → 수소탄 · 「수소탄쿵쿵따」 → 수소탄 · 「쿵쿵따」 → '' · 「가로 등.」 → 가로등.
    """
    runs = [r for r in HANGUL_RUN.findall(heard) if not set(r) <= CHANT]
    if not runs:
        return ""
    w = runs[0]
    i = 1
    while len(w) < length and i < len(runs):
        w += runs[i]
        i += 1
    if len(w) > length and set(w[length:]) <= CHANT:
        w = w[:length]
    return w


@dataclass(frozen=True)
class Verdict:
    ok: bool
    reason: str
    word: str          # 인정한 낱말(실패면 후보 그대로)
    heard: str         # ASR 원문
    need: tuple[str, ...] = field(default=())


class Words:
    """사전 — 글자 수 · 첫 글자로 찾는다."""

    def __init__(self, words: set[str] | dict[str, float]):
        """words = 낱말 집합 또는 {낱말: 친숙도(낮을수록 흔한 말)} — 친숙도가 없으면 모두 같다."""
        self.cost: dict[str, float] = dict(words) if isinstance(words, dict) else {w: 0.0 for w in words}
        self.all = set(self.cost)
        self.by_first: dict[tuple[int, str], list[str]] = {}
        for w in sorted(self.all, key=lambda x: (self.cost[x], x)):
            self.by_first.setdefault((len(w), w[0]), []).append(w)

    @classmethod
    def load(cls, path: str) -> "Words":
        out: dict[str, float] = {}
        with open(path, encoding="utf-8") as f:
            for ln in f:
                if not ln.strip() or ln.startswith("#"):
                    continue
                w, _, c = ln.rstrip("\n").partition("\t")
                out[w] = float(c) if c else 0.0
        return cls(out)

    def has(self, w: str) -> bool:
        return w in self.all

    def starting(self, length: int, firsts: set[str]) -> list[str]:
        """그 글자들로 시작하는 length 글자 낱말 — 흔한 말(친숙도 낮은 것)부터."""
        out: list[str] = []
        for c in sorted(firsts):
            out.extend(self.by_first.get((length, c), ()))
        return sorted(out, key=lambda w: (self.cost[w], w)) if len(firsts) > 1 else out

    def dead_end(self, w: str, next_length: int) -> bool:
        """한방 단어 — 끝 글자(두음 포함)로 시작하는 next_length 글자 낱말이 사전에 없다."""
        return not any(self.by_first.get((next_length, c)) for c in starts(w[-1]))


def judge(heard: str, need: set[str] | None, length: int, words: Words) -> Verdict:
    """need = 시작해도 되는 글자들(None = 판의 첫 낱말 · 아무 글자)."""
    cand = extract(heard, length)
    nt = tuple(sorted(need)) if need else ()
    if not cand:
        return Verdict(False, "silent", "", heard, nt)
    if len(cand) == length and (need is None or cand[0] in need) and words.has(cand):
        return Verdict(True, "ok", cand, heard, nt)
    near = _near(cand, need, length, words)
    if near:
        return Verdict(True, "near", near, heard, nt)
    if len(cand) != length:
        return Verdict(False, "length", cand, heard, nt)
    if need is not None and cand[0] not in need:
        return Verdict(False, "chain", cand, heard, nt)
    return Verdict(False, "unknown", cand, heard, nt)


def _near(cand: str, need: set[str] | None, length: int, words: Words) -> str | None:
    """K9 — 같은 첫 글자(need) · 같은 글자 수 사전 낱말 중 발음 열쇠(sound) 가중 편집 거리 1.5 이하에서 가장 가까운 것이 하나뿐이면 그 낱말."""
    if abs(len(cand) - length) > 1:
        return None
    firsts = set(need) if need is not None else {cand[0]}
    if need is not None and cand[0] not in need:
        # 첫 글자를 잘못 들은 경우: 첫 글자 자모가 가까운 need 만 본다
        firsts = {c for c in need if edit(jamo(c), jamo(cand[0])) <= 1}
        if not firsts:
            return None
    cj = sound(cand)
    best: list[tuple[float, str]] = []
    for w in words.starting(length, firsts):
        d = edit(cj, sound(w))
        if d <= 1.5:
            best.append((d, w))
    if not best:
        return None
    # 가장 가까운 것 — 거리가 같으면 흔한 말. 단 거리가 1 을 넘는 동점은 가르지 않는다(멀리서 흔한 말로 끌어오지 않게)
    best.sort(key=lambda dw: (dw[0], words.cost[dw[1]]))
    if len(best) > 1 and best[0][0] == best[1][0] and best[0][0] > 1.0:
        return None
    return best[0][1]

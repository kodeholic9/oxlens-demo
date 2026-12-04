# author: kodeholic (powered by Claude)
"""쿵쿵따 사전 짓기 — 표준국어대사전 표제어 목록에서 두 · 세 글자 명사만 뽑아 kkt/data/words.tsv 를 쓴다.

    python kkt/tools/build_words.py [원본 csv] [--out kkt/data/words.tsv]

원본: github.com/korean-word-game/db `kr_korean.csv`(2018-11-13 국립국어원 표준국어대사전 발췌 · 낱말,품사).
- 표제어의 붙임표(-) · 띄어쓰기 표시(^) · 공백을 뗀다(산-기슭 → 산기슭).
- 품사 칸이 「명사」 · 「대명사」 · 「수사」이거나 전문 분야 꼬리표(경제 · 법률 · 지리 …)면 낱말로 친다.
  전문 분야 꼬리표 줄은 품사 대신 분야가 적힌 명사 표제어다.
- 용언 · 부사 · 어미 · 접사 · 조사 · 감탄사 · 관형사 · 빈 품사는 뺀다.
- 한글 음절만 · 두 글자 또는 세 글자만 남긴다.
"""
import argparse
import csv
import re
import sys
from collections import Counter
from pathlib import Path

HERE = Path(__file__).resolve().parent
NOT_NOUN = {"동사", "형용사", "부사", "어미", "접사", "조사", "감탄사", "관형사", "보조 동사", "보조 형용사", "의존 명사", "의존명사", ""}
HANGUL = re.compile(r"^[가-힣]+$")
SOURCE = "표준국어대사전(국립국어원) 표제어 · 2018-11-13 발췌 · github.com/korean-word-game/db kr_korean.csv"


def norm(word: str) -> str:
    return word.replace("-", "").replace("^", "").replace(" ", "")


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("src", nargs="?", default=str(HERE.parent / "data" / "raw" / "kr_korean.csv"))
    ap.add_argument("--out", default=str(HERE.parent / "data" / "words.tsv"))
    a = ap.parse_args()
    words: set[str] = set()
    pos_seen: Counter[str] = Counter()
    with open(a.src, encoding="utf-8-sig", newline="") as f:
        for row in csv.reader(f):
            if len(row) < 2:
                continue
            pos = row[1].strip()
            if pos in NOT_NOUN:
                continue
            w = norm(row[0])
            if not HANGUL.match(w) or len(w) not in (2, 3):
                continue
            words.add(w)
            pos_seen[pos] += 1
    out = sorted(words)
    with open(a.out, "w", encoding="utf-8") as f:
        f.write(f"# {SOURCE}\n# 두 · 세 글자 명사 {len(out)} — kkt/tools/build_words.py 가 지음\n")
        for w in out:
            f.write(w + "\n")
    two = sum(1 for w in out if len(w) == 2)
    print(f"words {len(out)} (2글자 {two} · 3글자 {len(out) - two}) → {a.out}")
    print("품사 칸 상위:", ", ".join(f"{p} {n}" for p, n in pos_seen.most_common(8)))
    return 0


if __name__ == "__main__":
    sys.exit(main())

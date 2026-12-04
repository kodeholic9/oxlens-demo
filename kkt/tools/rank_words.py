# author: kodeholic (powered by Claude)
"""쿵쿵따 사전에 친숙도(낮을수록 흔한 말)를 붙인다 — kkt/data/words.tsv 의 둘째 칸.

    ../oxlens-labs/aidemo/.venv/bin/python kkt/tools/rank_words.py

낱말 빈도표가 없어(국립국어원 빈도 조사 등은 따로 받아야 한다) ASR 모델(Qwen3-ASR)의 BPE 토크나이저로 어림한다.
BPE 는 말뭉치에서 자주 나온 조각부터 합치므로 토큰 수가 적고 토큰 번호가 작을수록 흔한 말이다:
  친숙도 = 토큰 수 × 2 + 평균 ln(토큰 번호 + 1)
쓰는 곳: AI 낱말 고르기(흔한 말부터) · 받아쓰기 hotwords(다음 낱말 후보 상위) · 근사 일치 동점 가르기.
"""
import glob
import math
import sys
from pathlib import Path

from transformers import AutoTokenizer

HERE = Path(__file__).resolve().parent
WORDS = HERE.parent / "data" / "words.tsv"
SNAP = "~/.cache/huggingface/hub/models--mlx-community--Qwen3-ASR-0.6B-8bit/snapshots/*"


def main() -> int:
    snaps = glob.glob(str(Path(SNAP).expanduser()))
    if not snaps:
        sys.exit("Qwen3-ASR 0.6B 토크나이저가 없다 — oxlens-labs/aidemo README 의 hf download")
    tok = AutoTokenizer.from_pretrained(snaps[0])
    head, words = [], []
    for ln in WORDS.read_text(encoding="utf-8").splitlines():
        if ln.startswith("#"):
            if "친숙도" not in ln:
                head.append(ln)
            continue
        if ln.strip():
            words.append(ln.split("\t")[0])
    ids = tok(words, add_special_tokens=False)["input_ids"]
    rows = [f"{w}\t{len(e) * 2 + sum(math.log(i + 1) for i in e) / len(e):.2f}" for w, e in zip(words, ids)]
    head.append("# 둘째 칸 = 친숙도(낮을수록 흔한 말 · Qwen3-ASR BPE 토큰 수 × 2 + 평균 ln 토큰 번호) — kkt/tools/rank_words.py")
    WORDS.write_text("\n".join(head + rows) + "\n", encoding="utf-8")
    print(f"ranked {len(rows)} → {WORDS}")
    return 0


if __name__ == "__main__":
    sys.exit(main())

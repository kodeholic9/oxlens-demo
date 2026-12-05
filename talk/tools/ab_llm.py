# author: kodeholic (powered by Claude)
"""AI 대화 LLM A/B — 실기에서 받아쓴 사람 말을 순서대로 다시 넣어 대화를 재생한다(context 202612/20261205a AB1 · AB2).

    PYTHONPATH=talk:../oxlens-labs/aidemo ../oxlens-labs/aidemo/.venv/bin/python talk/tools/ab_llm.py \
        --llm http://127.0.0.1:8093 --label q35-slide-sent --history slide --cut sentence --turns .local/talk-ab/turns.json

턴마다 대화 서비스와 같은 순서로 잰다: LLM 을 흘려 받다가 끊는 곳(첫 문장 끝 | 첫 구)에 닿으면 그 조각을 TTS(Qwen3-TTS)에 넣어
첫 조각이 나올 때까지 기다린다(그동안 llama-server 는 뒤를 계속 지어 GPU 를 같이 쓴다 — 실기와 같은 겹침). 그 뒤 나머지 답을 다 받는다.
한 줄 JSON(턴마다) — 첫 토큰 · 끊는 곳 · TTS 첫 조각 · 첫 음성 준비(= 끊는 곳 + TTS 첫 조각) · llama-server timings(prompt_n · cache_n · prompt_ms) · 답.
이력: slide = 최근 12개(현행) · block = 24개를 넘으면 앞을 잘라 12개로(자르기 전까지 앞부분이 그대로라 접두 캐시가 산다).
"""
import argparse
import json
import re
import sys
import time
import urllib.request

from aidemo.tts import make as make_tts
from agent.__main__ import PERSONA

ONE_SENTENCE = PERSONA.replace("한국어로 한두 문장, 짧고 친근하게 답한다.", "한국어로 한 문장, 짧고 친근하게 답한다.")
SENT = re.compile(r"[.?!。](\s|$)")
CLAUSE = re.compile(r"[,.?!。](\s|$)")
BAD = re.compile(r"(^|\n)\s*([-*•]|\d+[.)])\s|[*#`]|[\U0001F300-\U0001FAFF☀-➿]")


def stream(url: str, msgs: list[dict]):
    body = {"messages": msgs, "stream": True, "max_tokens": 120, "temperature": 0.7, "top_p": 0.8, "top_k": 20,
            "chat_template_kwargs": {"enable_thinking": False}}
    req = urllib.request.Request(f"{url}/v1/chat/completions", data=json.dumps(body).encode(), headers={"Content-Type": "application/json"})
    with urllib.request.urlopen(req, timeout=120) as r:
        for line in r:
            line = line.strip()
            if not line.startswith(b"data:"):
                continue
            data = line[5:].strip()
            if data == b"[DONE]":
                return
            d = json.loads(data)
            if d.get("timings"):
                yield None, d["timings"]
            ch = d.get("choices") or []
            piece = ch[0].get("delta", {}).get("content") if ch else None
            if piece:
                yield piece, None


def cut_at(text: str, mode: str) -> int | None:
    pat = SENT if mode == "sentence" else CLAUSE
    for m in pat.finditer(text):
        if mode == "clause" and m.start() < 6:
            continue
        return m.start() + 1
    return None


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--llm", required=True)
    ap.add_argument("--label", required=True)
    ap.add_argument("--history", choices=["slide", "block"], default="slide")
    ap.add_argument("--cut", choices=["sentence", "clause"], default="sentence")
    ap.add_argument("--persona", choices=["base", "one"], default="base")
    ap.add_argument("--turns", required=True)
    ap.add_argument("--out", required=True)
    a = ap.parse_args()
    system = PERSONA if a.persona == "base" else ONE_SENTENCE
    turns = json.load(open(a.turns, encoding="utf-8"))
    tts = make_tts("qwen")
    for _ in tts.stream("준비 완료."):
        pass
    list(stream(a.llm, [{"role": "system", "content": system}, {"role": "user", "content": "준비됐어?"}]))
    hist: list[dict] = []
    out = open(a.out, "a", encoding="utf-8")
    for i, said in enumerate(turns):
        hist.append({"role": "user", "content": said})
        if a.history == "slide":
            del hist[:-12]
        elif len(hist) > 24:
            del hist[:-12]
        msgs = [{"role": "system", "content": system}, *hist]
        t0 = time.perf_counter()
        ms = lambda: round((time.perf_counter() - t0) * 1000, 1)  # noqa: E731
        text, first_tok, cut_ms, tts_ms, timings = "", None, None, None, None
        for piece, tm in stream(a.llm, msgs):
            if tm:
                timings = tm
                continue
            if first_tok is None:
                first_tok = ms()
            text += piece
            if cut_ms is None:
                k = cut_at(text, a.cut)
                if k is not None:
                    cut_ms = ms()
                    t1 = time.perf_counter()
                    for _pcm, _rate in tts.stream(text[:k].strip()):
                        tts_ms = round((time.perf_counter() - t1) * 1000, 1)
                        break
        if cut_ms is None and text.strip():
            cut_ms = ms()
            t1 = time.perf_counter()
            for _pcm, _rate in tts.stream(text.strip()):
                tts_ms = round((time.perf_counter() - t1) * 1000, 1)
                break
        reply = text.strip()
        hist.append({"role": "assistant", "content": reply})
        row = {"label": a.label, "turn": i + 1, "said": said, "reply": reply, "chars": len(reply), "bad": bool(BAD.search(reply)),
               "first_token_ms": first_tok, "cut_ms": cut_ms, "tts_first_ms": tts_ms,
               "first_audio_ms": round(cut_ms + tts_ms, 1) if cut_ms is not None and tts_ms is not None else None,
               "prompt_n": (timings or {}).get("prompt_n"), "cache_n": (timings or {}).get("cache_n"),
               "prompt_ms": round((timings or {}).get("prompt_ms", 0), 1), "hist": len(hist)}
        out.write(json.dumps(row, ensure_ascii=False) + "\n")
        out.flush()
        print(f"{a.label} t{i + 1:02d} audio {row['first_audio_ms']} (cut {cut_ms} + tts {tts_ms}) prompt {row['prompt_n']}/{row['cache_n']} {row['prompt_ms']}ms · {reply[:60]}", flush=True)
    return 0


if __name__ == "__main__":
    sys.exit(main())

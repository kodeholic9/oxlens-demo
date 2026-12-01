// author: kodeholic (powered by Claude)
// 에코 봇 되울림의 끝맺음 — check:echo(scripts/check-echo.mjs)가 쓴다. 계기판의 말 앞뒤 손실은 SDK 의 말 단위 결과(loopback — 끝맺음은 「맞은 범위 뒤」로 센다 · SDK:RULE-DIAG-FRAMES)를 쓴다.
// 봇은 되울림 끝에 Opus 무음 프레임(0xF8 0xFF 0xFE · 3 바이트) 다섯과 DTX 표지(0xF8 · 1 바이트) 하나를 붙인다(oxlens-sfu crates/oxbotd echo.rs TAIL · 정:IMPL-OPS-BOT-UNIT 「에코 — 음성」 끝맺음).
// 프레임 크기만 본다 — check:echo 의 탭은 내용 지문을 남기지 않는다.

/** 끝맺음 여섯 프레임의 바이트 수(차례대로) */
export const ECHO_TAIL_BYTES = Object.freeze([3, 3, 3, 3, 3, 1])

/** seq 차례로 놓인 되울림 프레임의 맨 끝이 정확히 끝맺음 꼴이면 그 앞까지를, 아니면 null(아무것도 떼지 않는다) */
export function cutEchoTail(frames) {
  const n = ECHO_TAIL_BYTES.length
  if (frames.length < n) return null
  const tail = frames.slice(frames.length - n)
  return tail.every((f, i) => f.bytes === ECHO_TAIL_BYTES[i]) ? frames.slice(0, frames.length - n) : null
}

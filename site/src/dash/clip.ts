// author: kodeholic (powered by Claude)
// 에코 한 번의 말 앞 · 말 끝 손실 — 이 브라우저가 보낸 음성 프레임과 봇이 되돌려 이 브라우저에 닿은 프레임을 맞댄다(듣는 쪽 끝 · check:echo 와 같은 재료).
// 봇은 받은 Opus 프레임을 바꾸지 않고 되돌리므로 프레임 내용이 같다. 그래서 수가 아니라 내용으로 맞댄다:
//   · 돌아온 첫 프레임이 보낸 것 중 몇 번째인가 → 그 앞에 보낸 것은 말 앞 손실(초기 음성 손실)
//   · 돌아온 마지막 프레임이 보낸 것 중 몇 번째인가 → 그 뒤에 보낸 것은 말 끝 손실(말미 음성 손실)
//   · 그 사이에서 모자란 수 → 중간 손실(프레임)
// 손실 길이는 RTP 시각(48 kHz)으로 낸다 — 쉼(DTX)으로 건너뛴 시간까지 말한 시간으로 센다.
// 이 값은 인코더가 낸 뒤의 손실이다. 마이크 · 음성 처리 단에서 보내기 전에 잘린 말은 이 맞대기로 보이지 않는다.

export interface Frame {
  readonly ts: number
  readonly seq: number | null
  readonly bytes: number
  readonly at: number
  /** 페이로드 앞 · 뒤 바이트와 길이로 지은 32비트 지문 */
  readonly h: number
}

export interface Clip {
  readonly sentFrames: number
  readonly gotFrames: number
  /** 보낸 말 길이(RTP 시각 · ms) */
  readonly sentMs: number
  /** 돌아온 말 길이(RTP 시각 · ms) */
  readonly gotMs: number
  readonly startLossMs: number
  readonly endLossMs: number
  readonly midLostFrames: number
}

const TS_PER_MS = 48
const FRAME_MS = 20
/** 봇이 되울림 끝에 붙이는 Opus 무음 프레임(0xF8 0xFF 0xFE · 3 바이트) 수 — oxlens-sfu crates/oxbotd echo.rs TAIL_SILENCE_FRAMES */
const TAIL_SILENCE = 5

function unwrap(values: readonly number[], mod: number): number[] {
  const out: number[] = []
  let base = 0
  let prev: number | null = null
  for (const v of values) {
    if (prev !== null) {
      const d = v - prev
      if (d < -mod / 2) base += mod
      else if (d > mod / 2) base -= mod
    }
    out.push(v + base)
    prev = v
  }
  return out
}

/** 맞댄다 — 보낸 것 · 돌아온 것이 없거나 내용이 하나도 안 맞으면 null(잴 수 없음) */
export function measureClip(sentIn: readonly Frame[], gotIn: readonly Frame[]): Clip | null {
  // DTX 동안 인코더가 내는 0 바이트 프레임은 망에 나가지 않는다
  const sent = sentIn.filter((f) => f.bytes > 0).sort((a, b) => a.at - b.at)
  let got = [...gotIn]
  if (got.every((f) => f.seq !== null)) {
    const seqs = unwrap(got.map((f) => f.seq as number), 65_536)
    got = seqs.map((s, i) => [s, i] as const).sort((a, b) => a[0] - b[0]).map(([, i]) => got[i] as Frame)
  }
  let silence = 0
  while (silence < TAIL_SILENCE && got.length && (got[got.length - 1] as Frame).bytes === 3) { got.pop(); silence++ }
  got = got.filter((f) => f.bytes > 0)
  if (!sent.length || !got.length) return null
  const sts = unwrap(sent.map((f) => f.ts), 2 ** 32)
  const gts = unwrap(got.map((f) => f.ts), 2 ** 32)
  const first = got[0] as Frame
  const last = got[got.length - 1] as Frame
  const i0 = sent.findIndex((f) => f.h === first.h && f.bytes === first.bytes)
  if (i0 < 0) return null
  let i1 = -1
  for (let i = sent.length - 1; i >= i0; i--) { const f = sent[i] as Frame; if (f.h === last.h && f.bytes === last.bytes) { i1 = i; break } }
  if (i1 < 0) return null
  const ms = (a: number, b: number): number => Math.round((b - a) / TS_PER_MS)
  return {
    sentFrames: sent.length,
    gotFrames: got.length,
    sentMs: ms(sts[0] as number, sts[sts.length - 1] as number) + FRAME_MS,
    gotMs: ms(gts[0] as number, gts[gts.length - 1] as number) + FRAME_MS,
    startLossMs: ms(sts[0] as number, sts[i0] as number),
    endLossMs: ms(sts[i1] as number, sts[sts.length - 1] as number),
    midLostFrames: Math.max(0, i1 - i0 + 1 - got.length),
  }
}

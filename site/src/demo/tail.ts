// author: kodeholic (powered by Claude)
// 말끝 이어 보내기 — 손을 뗀 순간 곧바로 놓지 않고, 마이크에 말소리가 남아 있는 동안 더 보낸 뒤 놓는다.
// 까닭(실측 · 20261129 부장님 Android Chrome 판 31회): 봇이 받은 말의 25회가 말 도중에 끝났다(마지막 20ms 가 그 말 최대 크기의 −20dB 안).
//   폰은 놓는 순간까지 보냈으므로(마지막 프레임이 놓기 8~72ms 앞) 빠진 것은 망이 아니라 「놓는 순간 마이크를 끊는 것」이다 —
//   SDK 는 놓을 때 곧바로 replaceTrack(null) 한다(oxlens-sdk-web src/domain/pub/local.ts closeGate · 의도된 계약). 사람은 마지막 음절을 끝내기 전에 손을 떼고,
//   그 순간 캡처 · 음성 처리 · 인코더 안에 있던 소리도 함께 버려진다.
// 방법: 내 마이크 트랙(SDK 공개 LocalTrack.mediaStreamTrack)의 크기를 10ms 마다 잰다. 손을 뗀 뒤
//   · 크기가 이 발언의 최대보다 QUIET_DB 아래로 QUIET_MS 동안 머물면(말끝) FLUSH_MS 를 더 보내고 놓는다(인코더 · 패킷 몫 — Opus 20ms 두 프레임 + 음성 처리 10ms)
//   · 그래도 MAX_MS 안에 놓는다(계속 말하거나 잡음이 크면)
//   이 크기는 인코더와 같은 자리(캡처 · 음성 처리 뒤)에서 재므로, 「조용해졌다」는 캡처 지연까지 지난 뒤의 말끝이다.

const TICK_MS = 10
const QUIET_DB = -35
const QUIET_MS = 120
const FLUSH_MS = 60
const MAX_MS = 800
/** 이보다 작으면 말소리로 보지 않는다(약 −50 dBFS) */
const FLOOR = 0.003

export interface TailResult {
  readonly extraMs: number
  readonly reason: 'quiet' | 'cap' | 'no-mic' | 'canceled'
}

export class TailHold {
  private ctx: AudioContext | null = null
  private an: AnalyserNode | null = null
  private src: MediaStreamAudioSourceNode | null = null
  private srcTrack: MediaStreamTrack | null = null
  private buf = new Float32Array(512)
  private peak = 0
  private timer: ReturnType<typeof setInterval> | null = null
  private hang: { resolve: (r: TailResult) => void; started: number; tick: ReturnType<typeof setInterval> } | null = null

  constructor(private readonly track: () => MediaStreamTrack | null) {}

  private level(): number | null {
    if (!this.an) return null
    this.an.getFloatTimeDomainData(this.buf)
    let s = 0
    for (const v of this.buf) s += v * v
    return Math.sqrt(s / this.buf.length)
  }

  private attach(): void {
    const t = this.track()
    if (!t || t.readyState !== 'live') return
    try {
      this.ctx ??= new AudioContext()
      void this.ctx.resume().catch(() => undefined)
      if (this.srcTrack !== t) {
        this.src?.disconnect()
        this.an ??= this.ctx.createAnalyser()
        this.an.fftSize = 512
        this.src = this.ctx.createMediaStreamSource(new MediaStream([t]))
        this.src.connect(this.an)
        this.srcTrack = t
      }
    } catch { /* 잴 수 없으면 바로 놓는다 */ }
  }

  /** 누를 때 — 이 발언의 최대 크기를 새로 잰다(사용자 동작 안에서 불러야 AudioContext 가 열린다) */
  start(): void {
    this.attach()
    this.peak = 0
    if (this.timer) clearInterval(this.timer)
    this.timer = setInterval(() => {
      this.attach()
      const v = this.level()
      if (v !== null && v > this.peak) this.peak = v
    }, TICK_MS)
  }

  /** 이어 보내는 중인가 */
  get hanging(): boolean {
    return this.hang !== null
  }

  /** 손을 뗐을 때 — 말끝까지 기다린다 */
  finish(): Promise<TailResult> {
    if (this.timer) { clearInterval(this.timer); this.timer = null }
    if (!this.an || this.level() === null) return Promise.resolve({ extraMs: 0, reason: 'no-mic' })
    const started = performance.now()
    const quietBelow = Math.max(FLOOR, this.peak * 10 ** (QUIET_DB / 20))
    return new Promise((resolve) => {
      let quietSince: number | null = null
      let flushAt: number | null = null
      const tick = setInterval(() => {
        const now = performance.now()
        const done = (reason: TailResult['reason']): void => { clearInterval(tick); this.hang = null; resolve({ extraMs: Math.round(now - started), reason }) }
        if (now - started >= MAX_MS) return done('cap')
        if (flushAt !== null) { if (now >= flushAt) done('quiet'); return }
        const v = this.level() ?? 0
        if (v < quietBelow) {
          quietSince ??= now
          if (now - quietSince >= QUIET_MS) flushAt = now + FLUSH_MS
        } else {
          quietSince = null
        }
      }, TICK_MS)
      this.hang = { resolve, started, tick }
    })
  }

  /** 이어 보내는 동안 다시 눌렀다 — 놓지 않고 그대로 말한다 */
  cancel(): void {
    if (!this.hang) return
    clearInterval(this.hang.tick)
    this.hang.resolve({ extraMs: Math.round(performance.now() - this.hang.started), reason: 'canceled' })
    this.hang = null
  }

  close(): void {
    this.cancel()
    if (this.timer) clearInterval(this.timer)
    this.src?.disconnect()
    void this.ctx?.close().catch(() => undefined)
  }
}

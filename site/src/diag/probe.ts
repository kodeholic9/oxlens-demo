// author: kodeholic (powered by Claude)
// 실기 오디오 진단 — 로컬 판(앱 서버가 OXLENS_DEMO_DIAG=1 로 떠서 토큰 응답에 diag:true 를 실을 때)에서만 켠다. 데모 화면에는 아무것도 바꾸지 않는다.
// 무엇을 재나(받는 오디오 하나마다):
//   · 구간 — 무전 슬롯 오디오는 남이 말한 한 번(speaker 사건 시작 ~ 끝) · 개인 오디오(전이중 · 회의)는 10초 창
//   · 그 구간의 inbound-rtp 차분 — concealedSamples · silentConcealedSamples · concealmentEvents · insertedSamplesForDeceleration ·
//     removedSamplesForAcceleration · jitterBufferDelay/EmittedCount · jitterBufferTargetDelay · totalSamplesReceived · packetsReceived · packetsLost · jitter
//   · 끝 자르기 — 마지막 프레임 도착 500ms 앞부터 1000ms 뒤까지의 같은 차분(발화 끝 메움 · 금속성 꼬리를 따로 본다)
//   · 받은 프레임 도착 간격 분포(p50 · p95 · max · >40ms · >100ms) · RTP 시각 빈틈 · seq 끊김 · 빈 프레임 — RTCRtpScriptTransform 통과 변환으로 읽는다(프레임은 그대로 넘긴다)
//   · 내가 누르는 동안 보낸 프레임의 간격 분포(송신 쪽)
//   · 기기 — UA · 입출력 장치 · 마이크 설정 · AudioContext 출력 지연
//   · 재생 단계(20261201 — Android 에서 받아 디코딩까지 했는데 안 들린 판을 가르지 못해 더함) — 남의 발언 한 번마다
//     디코딩된 소리 크기(inbound-rtp totalAudioEnergy · totalSamplesDuration 차 → 평균 dBFS · 무음이면 -120) ·
//     그 수신 트랙을 재생하는 audio 요소(srcObject 의 트랙 id 로 찾는다)의 paused · muted · volume · readyState · sinkId · 발언 동안 currentTime 이 나아간 ms(0 이면 재생이 멎음 — 크기는 벽시계와 다를 수 있다: 소리가 없는 동안 멈췄다 따라잡는다 · 맥 크로뮴 실측 8.5s 발언에 18.1s) ·
//     SDK 재생 허용(client.media.audio.playbackAllowed) · 출력 장치 목록 · 그때 PTT 마이크 상태(hot · hot_standby · cold) ·
//     내 발언(tx)이 마이크를 쉬던 데서(cold) 새로 열었는지(micFrom — Android Chrome 은 첫 입력 스트림을 열 때 통신 장치를 고른 뒤 통화 모드를 켜고, 마지막 입력 스트림을 닫으면 끈다:
//     Chromium media/audio/android/audio_manager_android.cc MakeAudioInputStream · ReleaseInputStream)
//     ★스피커로 실제 나간 소리는 웹에서 못 잰다 — 디코딩된 소리 크기와 재생 요소 상태까지가 이 칸의 끝이다. AudioContext 는 새로 만들지 않는다(Android 에서 출력 스트림을 하나 더 열어 경로에 끼어든다)
// 기록은 앱 서버 POST /diag 로 한 줄씩 보낸다(.local/log/diag.jsonl).
// 프레임 통과 변환(installTap)만은 진단 판이 아니어도 에코 페이지가 건다 — 계기판의 말 앞뒤 손실(dash/clip.ts)이 보낸 · 돌아온 프레임을 읽는다(framing · audioFrames).
import type { OxLensClient, Room } from '@oxlens/sdk'

interface Frame {
  readonly ts: number
  readonly seq: number | null
  readonly bytes: number
  readonly at: number
  /** 페이로드 지문(앞 24 · 뒤 8 바이트 + 길이 · FNV-1a) — 에코 말 앞뒤 손실 맞대기(dash/clip.ts)에 쓴다 */
  readonly h: number
}

interface Tap {
  readonly id: number
  readonly dir: 'tx' | 'rx'
  readonly x: RTCRtpSender | RTCRtpReceiver
  readonly frames: Frame[]
  readonly pc: RTCPeerConnection | null
  /** 통과 변환을 걸었나 — 못 걸었으면(지원 없음 · 이미 다른 변환) frames 는 비고 getStats 만 잰다 */
  readonly framed: boolean
}

/** 진단 손잡이(A/B) — 이 판의 조합을 기록마다 싣는다 */
export interface Ab {
  readonly dtx: boolean
  readonly aec: boolean
  readonly ns: boolean
  readonly agc: boolean
}

type Snap = { readonly t: number; readonly v: Record<string, number> }

const KEEP_MS = 120_000
const SNAP_MS = 100
const WINDOW_MS = 10_000
const TAIL_BEFORE_MS = 500
const TAIL_AFTER_MS = 1000
const FIELDS = [
  'concealedSamples', 'silentConcealedSamples', 'concealmentEvents', 'insertedSamplesForDeceleration', 'removedSamplesForAcceleration',
  'jitterBufferDelay', 'jitterBufferEmittedCount', 'jitterBufferTargetDelay', 'totalSamplesReceived', 'packetsReceived', 'packetsLost',
  'totalAudioEnergy', 'totalSamplesDuration',
] as const

const WORKER = `onrtctransform = (e) => {
  const t = e.transformer
  t.readable.pipeThrough(new TransformStream({ transform(f, c) {
    if (f instanceof RTCEncodedAudioFrame) {
      const m = f.getMetadata()
      const d = new Uint8Array(f.data)
      let h = 2166136261 ^ d.length
      const mix = (b) => { h ^= b; h = Math.imul(h, 16777619) }
      for (let i = 0; i < Math.min(24, d.length); i++) mix(d[i])
      for (let i = Math.max(24, d.length - 8); i < d.length; i++) mix(d[i])
      postMessage({ id: t.options.id, ts: m.rtpTimestamp ?? f.timestamp, seq: m.sequenceNumber ?? null, bytes: d.length, at: performance.timeOrigin + performance.now(), h: h >>> 0 })
    }
    c.enqueue(f)
  } })).pipeTo(t.writable)
}`

const now = (): number => performance.timeOrigin + performance.now()

const taps: Tap[] = []
const pcs: RTCPeerConnection[] = []
let worker: Worker | null = null
let installed = false

function tap(x: RTCRtpSender | RTCRtpReceiver, dir: 'tx' | 'rx', pc: RTCPeerConnection | null = null): void {
  if (taps.some((t) => t.x === x)) return
  // 이미 변환이 걸렸으면(다른 계측 · 시험 하네스) 건드리지 않는다 — 덮으면 그쪽 계측이 끊긴다
  let framed = false
  if (worker && !x.transform) {
    try { x.transform = new RTCRtpScriptTransform(worker, { id: taps.length }); framed = true } catch { /* 못 걸었다 — getStats 만 */ }
  }
  taps.push({ id: taps.length, dir, x, frames: [], pc, framed })
}

const open = (t: Tap): boolean => t.pc?.connectionState !== 'closed' && t.pc?.signalingState !== 'closed'

/** 프레임을 읽고 있는가 — 이 방향에 통과 변환이 걸린 줄이 하나라도 있나(없으면 기기 미지원이거나 다른 계측이 먼저 걸었다) */
export function framing(dir: 'tx' | 'rx'): boolean {
  return taps.some((t) => t.dir === dir && t.framed && open(t))
}

/** 열린 연결의 음성 프레임 — at 이 [from, to] 안인 것(시각은 performance.timeOrigin 기준 ms) */
export function audioFrames(dir: 'tx' | 'rx', from: number, to: number): Frame[] {
  return taps.filter((t) => t.dir === dir && open(t)).flatMap((t) => t.frames.filter((f) => f.at >= from && f.at <= to))
}

/** 이 기기에서 쓸 수 있는 것 — 진단 기록 첫 줄(device)에 싣는다 */
export function support(): Record<string, unknown> {
  return {
    scriptTransform: typeof RTCRtpScriptTransform !== 'undefined',
    encodedAudioFrame: typeof RTCEncodedAudioFrame !== 'undefined',
    legacyEncodedStreams: typeof RTCRtpSender !== 'undefined' && 'createEncodedStreams' in RTCRtpSender.prototype,
  }
}

/**
 * PeerConnection 이 생기기 전에 부른다 — SDK 는 connect 때 전역 RTCPeerConnection 으로 만든다.
 * 송신 변환은 트랜시버가 생기는 그 자리에서 건다(협상 뒤에 걸면 크로뮴이 송신 프레임을 넘기지 않는다 · 153 실측). 수신은 늦게 걸어도 된다.
 */
export function installTap(): void {
  if (installed) return
  installed = true
  // 통과 변환이 없는 기기(Android Chrome 141 앞 등)는 PeerConnection 만 모아 getStats 로 잰다
  if (typeof RTCRtpScriptTransform !== 'undefined') worker = new Worker(URL.createObjectURL(new Blob([WORKER], { type: 'text/javascript' })))
  if (worker) worker.onmessage = (e: MessageEvent<Frame & { id: number }>) => {
    const t = taps[e.data.id]
    if (!t) return
    t.frames.push({ ts: e.data.ts, seq: e.data.seq, bytes: e.data.bytes, at: e.data.at, h: e.data.h })
    const cut = e.data.at - KEEP_MS
    while (t.frames.length && (t.frames[0]?.at ?? 0) < cut) t.frames.shift()
  }
  const Orig = window.RTCPeerConnection
  const Wrapped = function (this: unknown, ...a: ConstructorParameters<typeof RTCPeerConnection>): RTCPeerConnection {
    const pc = new Orig(...a)
    pcs.push(pc)
    const addTransceiver = pc.addTransceiver.bind(pc)
    pc.addTransceiver = ((...x: Parameters<RTCPeerConnection['addTransceiver']>) => {
      const tr = addTransceiver(...x)
      tap(tr.sender, 'tx', pc)
      tap(tr.receiver, 'rx', pc)
      return tr
    }) as RTCPeerConnection['addTransceiver']
    const addTrack = pc.addTrack.bind(pc)
    pc.addTrack = ((...x: Parameters<RTCPeerConnection['addTrack']>) => { const s = addTrack(...x); tap(s, 'tx', pc); return s }) as RTCPeerConnection['addTrack']
    pc.addEventListener('track', (ev) => tap(ev.receiver, 'rx', pc))
    return pc
  } as unknown as typeof RTCPeerConnection
  Wrapped.prototype = Orig.prototype
  if (typeof Orig.generateCertificate === 'function') Object.defineProperty(Wrapped, 'generateCertificate', { value: Orig.generateCertificate.bind(Orig) })
  window.RTCPeerConnection = Wrapped
}

function audioReceivers(): Tap[] {
  for (const pc of pcs) {
    if (pc.connectionState === 'closed') continue
    for (const r of pc.getReceivers()) tap(r, 'rx', pc)
  }
  // ★닫힌 연결(나갔다 다시 들어온 앞 판)의 줄은 빼고 고른다 — 20261129 부장님 판 둘째 · 넷째 입장의 rx 가 비었던 까닭
  return taps.filter((t) => t.dir === 'rx' && (t.x as RTCRtpReceiver).track?.kind === 'audio' && t.pc?.connectionState !== 'closed' && t.pc?.signalingState !== 'closed')
}

let missingFields: string[] | null = null

async function inbound(t: Tap): Promise<Record<string, number> | null> {
  let out: Record<string, number> | null = null
  ;(await t.x.getStats()).forEach((s: Record<string, unknown>) => {
    if (s['type'] !== 'inbound-rtp' || s['kind'] !== 'audio') return
    missingFields ??= [...FIELDS, 'jitter'].filter((f) => typeof s[f] !== 'number')
    const v: Record<string, number> = {}
    for (const f of FIELDS) v[f] = typeof s[f] === 'number' ? (s[f] as number) : 0
    v['jitter'] = typeof s['jitter'] === 'number' ? (s['jitter'] as number) : 0
    out = v
  })
  return out
}

function pct(sorted: readonly number[], p: number): number | null {
  if (!sorted.length) return null
  return sorted[Math.min(sorted.length - 1, Math.floor((p / 100) * sorted.length))] ?? null
}

function round(v: number | null, d = 1): number | null {
  return v === null ? null : Math.round(v * 10 ** d) / 10 ** d
}

/** 프레임 묶음 — 도착 간격 분포 · RTP 시각 빈틈 · seq 끊김 · 빈 프레임 */
function framesSummary(frames: readonly Frame[]): Record<string, unknown> {
  if (!frames.length) return { n: 0 }
  const byArrival = [...frames].sort((a, b) => a.at - b.at)
  const iv = byArrival.slice(1).map((f, i) => f.at - (byArrival[i] as Frame).at).sort((a, b) => a - b)
  let tsGaps = 0
  let tsBack = 0
  let seqBreaks = 0
  for (let i = 1; i < byArrival.length; i++) {
    const a = byArrival[i - 1] as Frame
    const b = byArrival[i] as Frame
    const d = (b.ts - a.ts) >>> 0
    if (d === 0 || d > 0x7fffffff) tsBack++
    else if (d > 960 * 2) tsGaps++
    if (a.seq !== null && b.seq !== null && ((b.seq - a.seq) & 0xffff) !== 1) seqBreaks++
  }
  const first = byArrival[0] as Frame
  const last = byArrival[byArrival.length - 1] as Frame
  return {
    n: frames.length,
    ms: Math.round(((last.ts - first.ts) >>> 0) / 48) + 20,
    wallMs: Math.round(last.at - first.at),
    arrival: { p50: round(pct(iv, 50)), p95: round(pct(iv, 95)), max: round(iv.length ? (iv[iv.length - 1] as number) : null), over40: iv.filter((x) => x > 40).length, over100: iv.filter((x) => x > 100).length },
    tsGaps, tsBack, seqBreaks, empty: frames.filter((f) => f.bytes === 0).length,
    bytes: { p50: pct([...frames.map((f) => f.bytes)].sort((a, b) => a - b), 50) },
  }
}

/** 두 스냅의 차 → 화면에서 읽을 값(ms · %) */
function statsDelta(a: Record<string, number> | null, b: Record<string, number> | null): Record<string, unknown> | null {
  if (!a || !b) return null
  const d = (k: string): number => (b[k] ?? 0) - (a[k] ?? 0)
  const total = d('totalSamplesReceived')
  const emitted = d('jitterBufferEmittedCount')
  const per = (k: string): number | null => (total > 0 ? round((d(k) / total) * 100, 2) : null)
  return {
    samples: total,
    concealPct: per('concealedSamples'), silentConcealPct: per('silentConcealedSamples'), concealEvents: d('concealmentEvents'),
    decelPct: per('insertedSamplesForDeceleration'), accelPct: per('removedSamplesForAcceleration'),
    jbMs: emitted > 0 ? round((d('jitterBufferDelay') / emitted) * 1000) : null,
    jbTargetMs: emitted > 0 ? round((d('jitterBufferTargetDelay') / emitted) * 1000) : null,
    packets: d('packetsReceived'), lost: d('packetsLost'), jitterMs: round((b['jitter'] ?? 0) * 1000),
    levelDbfs: levelDbfs(d('totalAudioEnergy'), d('totalSamplesDuration')),
    raw: Object.fromEntries([...FIELDS].map((k) => [k, round(d(k), 4)])),
  }
}

/** 디코딩된 소리의 평균 크기 — totalAudioEnergy 는 (표본² × 표본 길이)의 합이라 길이로 나누면 평균 제곱(W3C webrtc-stats) · 무음은 -120 · 길이가 없으면 null */
function levelDbfs(energy: number, dur: number): number | null {
  if (!(dur > 0)) return null
  return energy > 0 ? round(10 * Math.log10(energy / dur)) : -120
}

/** 그 수신 트랙을 재생하는 audio 요소 — srcObject 의 오디오 트랙 id 로 찾는다(표준 DOM 만) */
function playerOf(trackId: string | undefined): HTMLAudioElement | null {
  if (!trackId) return null
  for (const a of document.querySelectorAll('audio')) if ((a.srcObject as MediaStream | null)?.getAudioTracks?.().some((t) => t.id === trackId)) return a
  return null
}

function playerState(a: HTMLAudioElement | null, ctFrom: number | null): Record<string, unknown> | null {
  if (!a) return null
  const sink = (a as HTMLAudioElement & { sinkId?: string }).sinkId
  return {
    paused: a.paused, muted: a.muted, volume: a.volume, readyState: a.readyState, ended: a.ended, sinkId: sink === undefined ? null : sink || 'default',
    advancedMs: ctFrom === null ? null : Math.round((a.currentTime - ctFrom) * 1000),
  }
}

let outputs: string[] | null = null

async function device(): Promise<Record<string, unknown>> {
  const out: Record<string, unknown> = { ua: navigator.userAgent }
  try {
    const list = await navigator.mediaDevices.enumerateDevices()
    out['outputs'] = list.filter((d) => d.kind === 'audiooutput').map((d) => d.label || d.deviceId.slice(0, 8))
    outputs = out['outputs'] as string[]
    out['inputs'] = list.filter((d) => d.kind === 'audioinput').map((d) => d.label || d.deviceId.slice(0, 8))
  } catch { /* 장치 목록 없음 */ }
  try {
    const ac = new AudioContext()
    out['audioContext'] = { sampleRate: ac.sampleRate, baseLatencyMs: round(ac.baseLatency * 1000), outputLatencyMs: round((ac.outputLatency ?? 0) * 1000) }
    void ac.close()
  } catch { /* 없음 */ }
  return out
}

function micSettings(): Record<string, unknown> | null {
  for (const t of taps) {
    if (t.dir !== 'tx') continue
    const tr = (t.x as RTCRtpSender).track
    if (tr?.kind === 'audio') return { label: tr.label, ...tr.getSettings() }
  }
  return null
}

/** 진단 기록 한 줄 — 앱 서버 POST /diag(진단 판에서만 받는다) */
export function postRaw(rec: Record<string, unknown>): void {
  void fetch('/diag', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(rec), keepalive: true }).catch(() => undefined)
}

/** 방에 들어간 뒤 부른다 — 돌려준 함수로 멈춘다 */
export function startDiag(o: { client: OxLensClient; room: Room; userId: string; demo: string; ab: Ab }): () => void {
  if (!installed) return () => undefined
  const { room, userId, demo, ab } = o
  const session = `${userId}-${Date.now().toString(36)}`
  const snaps = new Map<number, Snap[]>()
  // 정리 대기 — 나갈 때 버리지 않고 곧바로 적는다
  const pending = new Map<ReturnType<typeof setTimeout>, () => void>()
  const later = (fn: () => void, ms: number): void => {
    const h = setTimeout(() => { pending.delete(h); fn() }, ms)
    pending.set(h, fn)
  }
  const post = (rec: Record<string, unknown>): void => postRaw({ ...rec, ab })
  void device().then((d) => { post({ kind: 'device', demo, room: room.id, user: userId, session, at: Date.now(), device: d, support: support() }) })
  // 받는 오디오 getStats 에 이 기기가 안 주는 칸 — 첫 스냅에서 한 번 적는다
  let fieldsReported = false

  // 100ms 마다 받는 오디오 스냅 — 구간 · 끝 자르기의 재료(최근 20초)
  const snapTick = setInterval(() => {
    for (const t of audioReceivers()) {
      void inbound(t).then((v) => {
        if (!v) return
        if (!fieldsReported && missingFields) {
          fieldsReported = true
          post({ kind: 'support', demo, room: room.id, user: userId, session, at: Date.now(), missingStatsFields: missingFields, framedReceivers: taps.filter((x) => x.dir === 'rx' && x.framed).length, framedSenders: taps.filter((x) => x.dir === 'tx' && x.framed).length })
        }
        const list = snaps.get(t.id) ?? []
        list.push({ t: now(), v })
        while (list.length > 200) list.shift()
        snaps.set(t.id, list)
      })
    }
  }, SNAP_MS)
  const near = (id: number, at: number): Record<string, number> | null => {
    const list = snaps.get(id) ?? []
    let best: Snap | null = null
    for (const s of list) if (!best || Math.abs(s.t - at) < Math.abs(best.t - at)) best = s
    return best ? best.v : null
  }
  const label = (t: Tap): Record<string, unknown> => {
    const id = (t.x as RTCRtpReceiver).track?.id
    const rt = room.tracks.find((x) => x.mediaStreamTrack?.id === id)
    return { type: rt?.type ?? null, owner: rt?.userId ?? null }
  }
  const slotTap = (): Tap | undefined => audioReceivers().find((t) => label(t)['type'] === 'slot')

  // 내 발언(송신) — 허가 ~ 놓기
  let txFrom: number | null = null
  let lastTx: Record<string, unknown> | null = null
  // 말하기 전 마이크 상태 — 허가 순간에 「쉬던 마이크를 새로 열었나(cold)」를 적는다
  let micIdle: string | null = room.ptt.state.mic ?? null
  let micFrom: string | null = null
  const offState = room.ptt.on('state', (s) => {
    if (s.phase !== 'has_permission' && txFrom === null && s.phase !== 'pending_request' && s.phase !== 'queued') micIdle = s.mic ?? null
    if (s.phase === 'has_permission' && txFrom === null) { txFrom = now(); micFrom = micIdle }
    else if (s.phase !== 'has_permission' && txFrom !== null) {
      const from = txFrom
      const to = now()
      txFrom = null
      const all = taps.filter((t) => t.dir === 'tx').flatMap((t) => t.frames.filter((f) => f.at >= from && f.at <= to + 300))
      // 송신 변환은 인코더 출력을 다 본다 — DTX 동안의 0 바이트 프레임은 망에 나가지 않으므로 따로 센다
      lastTx = { ms: Math.round(to - from), frames: framesSummary(all.filter((f) => f.bytes > 0)), dtxFrames: all.filter((f) => f.bytes === 0).length, micFrom }
      post({ kind: 'tx', demo, room: room.id, user: userId, session, at: Date.now(), talk: lastTx, mic: micSettings() })
    }
  })

  // 남의 발언 한 번(무전 슬롯) — speaker 시작 ~ 끝 → 1.2초 뒤 정리(끝 자르기 창이 찰 때까지)
  let talk: { speaker: string; from: number; snap: Record<string, number> | null; tapId: number; ct: number | null; mic: string | null } | null = null
  const offSpeaker = room.ptt.on('speaker', (e) => {
    const at = now()
    if (talk && e.userId !== talk.speaker) {
      const t = talk
      talk = null
      const to = at
      later(() => {
        const tp = taps[t.tapId]
        if (!tp) return
        const frames = tp.frames.filter((f) => f.at >= t.from - 200 && f.at <= to + 1000)
        const lastAt = frames.length ? Math.max(...frames.map((f) => f.at)) : to
        post({
          kind: 'rx-talk', demo, room: room.id, user: userId, session, at: Date.now(), from: t.speaker,
          durMs: Math.round(to - t.from), frames: framesSummary(frames),
          body: statsDelta(t.snap ?? near(t.tapId, t.from), near(t.tapId, lastAt)),
          tail: statsDelta(near(t.tapId, lastAt - TAIL_BEFORE_MS), near(t.tapId, lastAt + TAIL_AFTER_MS)),
          myLastTalk: lastTx, mic: micSettings(),
          playout: {
            player: playerState(playerOf((tp.x as RTCRtpReceiver).track?.id), t.ct),
            players: document.querySelectorAll('audio').length,
            allowed: o.client.media.audio.playbackAllowed, outputs, micAtStart: t.mic, micNow: room.ptt.state.mic ?? null,
          },
        })
      }, TAIL_AFTER_MS + 200)
    }
    if (e.userId && e.userId !== userId) {
      const tp = slotTap()
      if (tp) talk = { speaker: e.userId, from: at, snap: near(tp.id, at), tapId: tp.id, ct: playerOf((tp.x as RTCRtpReceiver).track?.id)?.currentTime ?? null, mic: room.ptt.state.mic ?? null }
      else console.debug('[diag] 무전 슬롯 오디오 수신을 못 찾음', { receivers: audioReceivers().map(label), tracks: room.tracks.map((x) => [x.type, x.kind, x.mediaStreamTrack?.id]) })
    }
  })

  // 개인 오디오(전이중 · 회의) — 10초 창마다 패킷이 흐른 것만
  let winFrom = now()
  const winTick = setInterval(() => {
    const from = winFrom
    const to = now()
    winFrom = to
    for (const t of audioReceivers()) {
      const lb = label(t)
      if (lb['type'] === 'slot') continue
      const frames = t.frames.filter((f) => f.at >= from && f.at < to)
      if (!frames.length) continue
      post({ kind: 'rx-window', demo, room: room.id, user: userId, session, at: Date.now(), owner: lb['owner'], durMs: Math.round(to - from), frames: framesSummary(frames), body: statsDelta(near(t.id, from), near(t.id, to)) })
    }
  }, WINDOW_MS)

  return () => {
    clearInterval(snapTick)
    clearInterval(winTick)
    for (const [h, fn] of pending) { clearTimeout(h); fn() }
    pending.clear()
    offState()
    offSpeaker()
  }
}

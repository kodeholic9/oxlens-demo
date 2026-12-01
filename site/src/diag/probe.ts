// author: kodeholic (powered by Claude)
// 실기 오디오 진단 — 로컬 판(앱 서버가 OXLENS_DEMO_DIAG=1 로 떠서 토큰 응답에 diag:true 를 실을 때)에서만 켠다. 데모 화면에는 아무것도 바꾸지 않는다.
// ★프레임 단위 측정(도착 간격 · seq 끊김 · RTP 시각 빈틈 · 빈 프레임 · 말 단위 · 되울림 맞대기)은 SDK 가 한다(SDK:RULE-DIAG-FRAMES) — 이 파일은 SDK 의 말 단위 결과
//   (client.diagnostics 'talk')에 이 페이지만의 재료를 덧붙여 한 줄씩 적는다. 프레임 통과 변환을 따로 걸지 않는다.
// 덧붙이는 것(받는 무전 슬롯 오디오 — 남이 말한 한 번마다):
//   · 그 구간의 inbound-rtp 차분 — concealedSamples · silentConcealedSamples · concealmentEvents · insertedSamplesForDeceleration ·
//     removedSamplesForAcceleration · jitterBufferDelay/EmittedCount · jitterBufferTargetDelay · totalSamplesReceived · packetsReceived · packetsLost · jitter
//   · 끝 자르기 — 말이 끝난 때(발언권 놓임) 500ms 앞부터 1000ms 뒤까지의 같은 차분(발화 끝 메움 · 금속성 꼬리를 따로 본다)
//   · 기기 — UA · 입출력 장치 · 마이크 설정 · AudioContext 출력 지연
//   · 재생 단계(20261201 — Android 에서 받아 디코딩까지 했는데 안 들린 판을 가르지 못해 더함) — 디코딩된 소리 크기(totalAudioEnergy · totalSamplesDuration 차 → 평균 dBFS · 무음이면 -120) ·
//     그 수신 트랙을 재생하는 audio 요소(srcObject 의 트랙 id 로 찾는다)의 paused · muted · volume · readyState · sinkId · 발언 동안 currentTime 이 나아간 ms ·
//     SDK 재생 허용(client.media.audio.playbackAllowed) · 출력 장치 목록 · 그때 PTT 마이크 상태(hot · hot_standby · cold) ·
//     내 발언(tx)이 마이크를 쉬던 데서(cold) 새로 열었는지(micFrom — Android Chrome 은 첫 입력 스트림을 열 때 통신 장치를 고른 뒤 통화 모드를 켜고, 마지막 입력 스트림을 닫으면 끈다:
//     Chromium media/audio/android/audio_manager_android.cc MakeAudioInputStream · ReleaseInputStream)
//     ★스피커로 실제 나간 소리는 웹에서 못 잰다 — 디코딩된 소리 크기와 재생 요소 상태까지가 이 칸의 끝이다. AudioContext 는 새로 만들지 않는다(Android 에서 출력 스트림을 하나 더 열어 경로에 끼어든다)
//   · 개인 오디오(전이중 · 회의) — 10초 창마다 같은 차분 · 프레임 단위는 SDK probe 의 sub_tracks[].frames
// 기록은 앱 서버 POST /diag 로 한 줄씩 보낸다(.local/log/diag.jsonl).
import type { OxLensClient, RemoteTrack, Room, Talk } from '@oxlens/sdk'

/** 봇 방의 영상 코덱 고르기 — auto 는 서버 기본(방 만들기에 media_codecs 를 싣지 않는다) */
export type VideoCodec = 'auto' | 'h264' | 'vp8'

/** 진단 손잡이(A/B) — 이 판의 조합을 기록마다 싣는다 */
export interface Ab {
  readonly dtx: boolean
  readonly aec: boolean
  readonly ns: boolean
  readonly agc: boolean
  /** SDK frameTap(프레임 단위 측정 — 송수신 인코딩 프레임 통과 변환 · SDK:RULE-DIAG-FRAMES) */
  readonly frameTap: boolean
  /** 방문자마다 짓는 방(에코 봇 방)에서만 — 그 방을 만들 때 고른 영상 코덱 */
  readonly codec?: VideoCodec
}

type Snap = { readonly t: number; readonly v: Record<string, number> }

const SNAP_MS = 100
const WINDOW_MS = 10_000
const TAIL_BEFORE_MS = 500
const TAIL_AFTER_MS = 1000
const FIELDS = [
  'concealedSamples', 'silentConcealedSamples', 'concealmentEvents', 'insertedSamplesForDeceleration', 'removedSamplesForAcceleration',
  'jitterBufferDelay', 'jitterBufferEmittedCount', 'jitterBufferTargetDelay', 'totalSamplesReceived', 'packetsReceived', 'packetsLost',
  'totalAudioEnergy', 'totalSamplesDuration',
] as const

const now = (): number => performance.timeOrigin + performance.now()

let missingFields: string[] | null = null

async function inbound(t: RemoteTrack): Promise<Record<string, number> | null> {
  let out: Record<string, number> | null = null
  ;(await t.getStats()).forEach((s: Record<string, unknown>) => {
    if (s['type'] !== 'inbound-rtp' || s['kind'] !== 'audio') return
    missingFields ??= [...FIELDS, 'jitter'].filter((f) => typeof s[f] !== 'number')
    const v: Record<string, number> = {}
    for (const f of FIELDS) v[f] = typeof s[f] === 'number' ? (s[f] as number) : 0
    v['jitter'] = typeof s['jitter'] === 'number' ? (s['jitter'] as number) : 0
    out = v
  })
  return out
}

function round(v: number | null, d = 1): number | null {
  return v === null ? null : Math.round(v * 10 ** d) / 10 ** d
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

function micSettings(client: OxLensClient): Record<string, unknown> | null {
  const tr = client.media.tracks.find((t) => t.kind === 'audio')?.mediaStreamTrack
  return tr ? { label: tr.label, ...tr.getSettings() } : null
}

/** 진단 기록 한 줄 — 앱 서버 POST /diag(진단 판에서만 받는다) */
export function postRaw(rec: Record<string, unknown>): void {
  void fetch('/diag', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(rec), keepalive: true }).catch(() => undefined)
}

/** 방에 들어간 뒤 부른다 — 돌려준 함수로 멈춘다 */
export function startDiag(o: { client: OxLensClient; room: Room; userId: string; demo: string; ab: Ab }): () => void {
  const { client, room, userId, demo, ab } = o
  const session = `${userId}-${Date.now().toString(36)}`
  const snaps = new Map<RemoteTrack, Snap[]>()
  // 정리 대기 — 나갈 때 버리지 않고 곧바로 적는다
  const pending = new Map<ReturnType<typeof setTimeout>, () => void>()
  const later = (fn: () => void, ms: number): void => {
    const h = setTimeout(() => { pending.delete(h); fn() }, ms)
    pending.set(h, fn)
  }
  const post = (rec: Record<string, unknown>): void => postRaw({ ...rec, ab })
  void device().then((d) => { post({ kind: 'device', demo, room: room.id, user: userId, session, at: Date.now(), device: d }) })
  // 받는 오디오 getStats 에 이 기기가 안 주는 칸 — 첫 스냅에서 한 번 적는다
  let fieldsReported = false
  const audios = (): RemoteTrack[] => room.tracks.filter((t) => t.kind === 'audio')

  // 100ms 마다 받는 오디오 스냅 — 구간 · 끝 자르기의 재료(최근 20초)
  const snapTick = setInterval(() => {
    for (const t of audios()) {
      void inbound(t).then((v) => {
        if (!v) return
        if (!fieldsReported && missingFields) {
          fieldsReported = true
          post({ kind: 'support', demo, room: room.id, user: userId, session, at: Date.now(), missingStatsFields: missingFields })
        }
        const list = snaps.get(t) ?? []
        list.push({ t: now(), v })
        while (list.length > 200) list.shift()
        snaps.set(t, list)
      }).catch(() => undefined)
    }
  }, SNAP_MS)
  const near = (t: RemoteTrack | undefined, at: number): Record<string, number> | null => {
    let best: Snap | null = null
    for (const s of (t ? snaps.get(t) : undefined) ?? []) if (!best || Math.abs(s.t - at) < Math.abs(best.t - at)) best = s
    return best ? best.v : null
  }
  const slot = (): RemoteTrack | undefined => audios().find((t) => t.type === 'slot')

  // 말하기 전 마이크 상태 — 허가 순간에 「쉬던 마이크를 새로 열었나(cold)」를 적는다
  let micIdle: string | null = room.ptt.state.mic ?? null
  let micFrom: string | null = null
  let holding = false
  const offState = room.ptt.on('state', (s) => {
    if (s.phase !== 'has_permission' && !holding && s.phase !== 'pending_request' && s.phase !== 'queued') micIdle = s.mic ?? null
    if (s.phase === 'has_permission' && !holding) { holding = true; micFrom = micIdle }
    else if (s.phase !== 'has_permission') holding = false
  })

  // 남의 발언 시작 — 그때의 재생 요소 currentTime · 마이크 상태를 잡아 둔다(SDK 의 받은 말 결과에 덧붙인다)
  let rxStart: { ct: number | null; mic: string | null } | null = null
  const offSpeaker = room.ptt.on('speaker', (e) => {
    if (e.userId && e.userId !== userId) rxStart = { ct: playerOf(slot()?.mediaStreamTrack?.id)?.currentTime ?? null, mic: room.ptt.state.mic ?? null }
  })

  // SDK 의 말 단위 결과(SDK:RULE-DIAG-FRAMES) — 보낸 말 · 받은 말 하나마다 한 줄
  let lastTx: Talk | null = null
  const offTalk = client.diagnostics.on('talk', (t) => {
    if (t.room_id !== room.id) return
    if (t.dir === 'tx') {
      lastTx = t
      post({ kind: 'tx', demo, room: room.id, user: userId, session, at: Date.now(), talk: { ...t, ms: Math.round(t.to - t.from), micFrom }, mic: micSettings(client) })
      return
    }
    const st = rxStart
    rxStart = null
    const tp = slot()
    const end = t.to
    later(() => {
      post({
        kind: 'rx-talk', demo, room: room.id, user: userId, session, at: Date.now(), from: t.speaker ?? null,
        durMs: Math.round(t.to - t.from), talk: t,
        body: statsDelta(near(tp, t.from), near(tp, end)),
        tail: statsDelta(near(tp, end - TAIL_BEFORE_MS), near(tp, end + TAIL_AFTER_MS)),
        myLastTalk: lastTx, mic: micSettings(client),
        playout: {
          player: playerState(playerOf(tp?.mediaStreamTrack?.id), st?.ct ?? null),
          players: document.querySelectorAll('audio').length,
          allowed: client.media.audio.playbackAllowed, outputs, micAtStart: st?.mic ?? null, micNow: room.ptt.state.mic ?? null,
        },
      })
    }, TAIL_AFTER_MS + 200)
  })

  // 개인 오디오(전이중 · 회의) — 10초 창마다 패킷이 흐른 것만 · 프레임 단위는 SDK probe 의 sub_tracks[].frames
  let winFrom = now()
  const winTick = setInterval(() => {
    const from = winFrom
    const to = now()
    winFrom = to
    const personal = audios().filter((t) => t.type !== 'slot')
    if (!personal.length) return
    void client.diagnostics.probe().then((p) => {
      const subs = ((p as { sub_tracks?: { track_id?: string; kind?: string; frames?: unknown }[] }).sub_tracks ?? []).filter((x) => x.kind === 'audio')
      for (const t of personal) {
        const body = statsDelta(near(t, from), near(t, to))
        if (!body || !(body['packets'] as number)) continue
        post({ kind: 'rx-window', demo, room: room.id, user: userId, session, at: Date.now(), owner: t.userId ?? null, durMs: Math.round(to - from), frames: subs.find((x) => x.track_id === t.id)?.frames ?? null, body })
      }
    }).catch(() => undefined)
  }, WINDOW_MS)

  return () => {
    clearInterval(snapTick)
    clearInterval(winTick)
    for (const [h, fn] of pending) { clearTimeout(h); fn() }
    pending.clear()
    offState()
    offSpeaker()
    offTalk()
  }
}

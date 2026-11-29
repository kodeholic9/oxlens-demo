// author: kodeholic (powered by Claude)
// 실기 영상 진단 — 로컬 진단 판(토큰 응답 diag:true)에서만 켠다. 화면에는 아무것도 바꾸지 않는다. 5초마다 한 줄(kind:'video')을 POST /diag 로 보낸다.
// 「영상이 흐리다 · 번진다」를 가르는 재료:
//   · 보내는 쪽(층마다) — encoderImplementation · 평균 QP(ΔqpSum/ΔframesEncoded) · 프레임당 인코딩 ms · 해상도 · fps · kbps · qualityLimitationReason · 코덱
//     → QP 가 높으면 인코더가 비트가 모자라 뭉갠 것, QP 가 낮은데 흐리면 원본(카메라 노출 · 초점) 쪽이다
//   · 받는 쪽(사람마다) — decoderImplementation · 평균 QP · 받은 해상도 · fps · kbps · freeze · 손실 · 코덱
//   · 그린 모양 — video 요소의 CSS 크기 · object-fit · devicePixelRatio → 원본 1 픽셀이 화면 몇 픽셀로 그려지나(scale) · 원본 중 보이는 몫(visible)
// 초 단위 시간축(kind:'video-sec' — 1초 표본 다섯을 5초마다 한 줄로): 보내는 층마다 그 1초의 평균 QP(ΔqpSum/ΔframesEncoded) · kbps · fps · qualityLimitationReason,
//   받는 쪽마다 그 1초의 디코딩 fps · freeze 늘어난 수 · 디코더 이름(하드웨어 → FFmpeg 대체가 그 순간 일어나는지). 움직일 때 QP 가 튀는지 본다.
// 구간 표시(kind:'video-mark') — 진단 판 화면의 Mark 버튼. 「가만히 → 흔들기 → 가만히」 경계마다 눌러 scripts/diag-video.mjs --timeline 이 구간별로 가른다.
// 값은 SDK 공개 표면만 쓴다(LocalTrack.getStats · RemoteTrack.getStats · mediaStreamTrack).
import type { OxLensClient, Room } from '@oxlens/sdk'
import { postRaw } from './probe'

const EVERY_MS = 5000
const SEC_MS = 1000

type Row = Record<string, unknown>
const num = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) ? v : null)
const r1 = (v: number | null): number | null => (v === null ? null : Math.round(v * 10) / 10)

function rows(report: RTCStatsReport): Map<string, Row> {
  const m = new Map<string, Row>()
  report.forEach((s: Row) => m.set(String(s['id']), s))
  return m
}

function codecOf(all: Map<string, Row>, s: Row): string | null {
  const c = all.get(String(s['codecId']))
  if (!c) return null
  const fmtp = typeof c['sdpFmtpLine'] === 'string' ? ` ${c['sdpFmtpLine']}` : ''
  return `${String(c['mimeType'] ?? '')}${fmtp}`
}

/** 앞 표본과의 차 — 같은 열쇠의 누적값만 */
function d(cur: Row, prev: Row | undefined, k: string): number | null {
  const a = num(cur[k]), b = prev ? num(prev[k]) : null
  return a === null || b === null || a < b ? null : a - b
}

/** 그 창에서 qualityLimitationDurations 가 늘어난 몫(%) — 사유마다 */
function limitShare(cur: Row, prev: Row | undefined): Record<string, number> | null {
  const a = cur['qualityLimitationDurations'] as Record<string, number> | undefined
  const b = prev?.['qualityLimitationDurations'] as Record<string, number> | undefined
  if (!a || !b) return null
  const dv: Record<string, number> = {}
  let total = 0
  for (const k of Object.keys(a)) { const v = Math.max(0, (a[k] ?? 0) - (b[k] ?? 0)); dv[k] = v; total += v }
  if (total <= 0) return null
  const out: Record<string, number> = {}
  for (const [k, v] of Object.entries(dv)) if (k !== 'none' && v > 0) out[k] = Math.round((v / total) * 100)
  return out
}

/** 원본 1 픽셀이 화면 몇 장치 픽셀로 그려지나 · 원본 중 보이는 몫 */
export function rendered(v: HTMLVideoElement): Record<string, unknown> | null {
  const vw = v.videoWidth, vh = v.videoHeight
  const r = v.getBoundingClientRect()
  if (!vw || !vh || !r.width || !r.height) return null
  const fit = getComputedStyle(v).objectFit
  const sx = r.width / vw, sy = r.height / vh
  const s = fit === 'cover' ? Math.max(sx, sy) : fit === 'fill' ? NaN : Math.min(sx, sy)
  const visible = fit === 'cover' ? Math.min(1, r.width / (vw * s)) * Math.min(1, r.height / (vh * s)) : 1
  const dpr = window.devicePixelRatio || 1
  return {
    source: `${vw}x${vh}`, box: `${Math.round(r.width)}x${Math.round(r.height)}`, fit, dpr,
    scale: Number.isNaN(s) ? null : Math.round(s * dpr * 100) / 100,
    visible: Math.round(visible * 100) / 100,
  }
}

function elementOf(track: MediaStreamTrack | null): HTMLVideoElement | null {
  if (!track) return null
  for (const v of document.querySelectorAll<HTMLVideoElement>('video:not(.tile-bg)')) {
    const so = v.srcObject
    if (so instanceof MediaStream && so.getTracks().includes(track)) return v
  }
  return null
}

/** 구간 경계 — 진단 판 Mark 버튼 */
export function markVideo(o: { room: Room; userId: string; demo: string }, n: number): void {
  postRaw({ kind: 'video-mark', demo: o.demo, room: o.room.id, user: o.userId, at: Date.now(), n })
}

export function startVideoDiag(o: { client: OxLensClient; room: Room; userId: string; demo: string }): () => void {
  const { client, room, userId, demo } = o
  const prev = new Map<string, Row>()
  let prevAt = performance.now()
  // 그리기 비용 — 흐린 바탕(.tile-bg · ?blur=0 이면 없음)의 A/B 재료: 페이지 rAF 간격(fps · 50ms 넘은 프레임) · video 요소가 버린 프레임 · 흐린 바탕 칸 수
  let rafN = 0
  let rafLong = 0
  let rafLast = performance.now()
  let rafId = 0
  const raf = (t: number): void => { const gap = t - rafLast; rafLast = t; rafN++; if (gap > 50) rafLong++; rafId = requestAnimationFrame(raf) }
  rafId = requestAnimationFrame(raf)
  let droppedPrev = new Map<HTMLVideoElement, number>()
  const paintCost = (dt: number): Row => {
    const now = new Map<HTMLVideoElement, number>()
    let dropped = 0
    for (const v of document.querySelectorAll<HTMLVideoElement>('.tile video:not(.tile-bg)')) {
      const q = v.getVideoPlaybackQuality?.()
      if (!q) continue
      now.set(v, q.droppedVideoFrames)
      const p = droppedPrev.get(v)
      if (p !== undefined && q.droppedVideoFrames >= p) dropped += q.droppedVideoFrames - p
    }
    droppedPrev = now
    const out = {
      blur: !/[?&]blur=0\b/.test(location.search), blurTiles: document.querySelectorAll('.tile[data-fill="blur"]').length,
      rafFps: dt > 0 ? r1(rafN / dt) : null, longFrames: rafLong, droppedFrames: dropped,
    }
    rafN = 0
    rafLong = 0
    return out
  }
  // 초 단위 — 5초 기록과 따로 앞 표본을 든다
  const prevSec = new Map<string, Row>()
  let secAt = performance.now()
  let secs: Row[] = []
  const secTimer = setInterval(() => {
    void (async () => {
      const now = performance.now()
      const dt = (now - secAt) / 1000
      secAt = now
      const tx: Row[] = []
      for (const t of client.media.tracks) {
        if (t.kind !== 'video') continue
        const all = rows(await t.getStats().catch(() => new Map() as unknown as RTCStatsReport))
        for (const s of all.values()) {
          if (s['type'] !== 'outbound-rtp') continue
          const key = `tx:${String(s['ssrc'])}`
          const p = prevSec.get(key)
          prevSec.set(key, s)
          const frames = d(s, p, 'framesEncoded')
          const bytes = d(s, p, 'bytesSent')
          tx.push({
            rid: s['rid'] ?? null, qp: frames ? r1((d(s, p, 'qpSum') ?? NaN) / frames) : null,
            kbps: bytes !== null && dt > 0 ? Math.round((bytes * 8) / dt / 1000) : null,
            fps: frames !== null && dt > 0 ? r1(frames / dt) : null, limit: s['qualityLimitationReason'] ?? null,
            h: num(s['frameHeight']),
          })
        }
      }
      const rx: Row[] = []
      for (const t of room.tracks) {
        if (t.kind !== 'video' || t.type !== 'individual') continue
        const all = rows(await t.getStats().catch(() => new Map() as unknown as RTCStatsReport))
        for (const s of all.values()) {
          if (s['type'] !== 'inbound-rtp') continue
          const key = `rx:${String(s['ssrc'])}`
          const p = prevSec.get(key)
          prevSec.set(key, s)
          const frames = d(s, p, 'framesDecoded')
          rx.push({
            from: t.userId ?? null, fps: frames !== null && dt > 0 ? r1(frames / dt) : null, freezes: d(s, p, 'freezeCount'),
            qp: frames ? r1((d(s, p, 'qpSum') ?? NaN) / frames) : null, decoder: s['decoderImplementation'] ?? null, h: num(s['frameHeight']),
          })
        }
      }
      if (tx.length || rx.length) secs.push({ at: Date.now(), tx, rx })
    })()
  }, SEC_MS)
  const timer = setInterval(() => {
    void (async () => {
      const now = performance.now()
      const dt = (now - prevAt) / 1000
      prevAt = now
      const tx: Row[] = []
      for (const t of client.media.tracks) {
        if (t.kind !== 'video') continue
        const all = rows(await t.getStats().catch(() => new Map() as unknown as RTCStatsReport))
        for (const s of all.values()) {
          if (s['type'] !== 'outbound-rtp') continue
          const key = `tx:${String(s['ssrc'])}`
          const p = prev.get(key)
          prev.set(key, s)
          const frames = d(s, p, 'framesEncoded')
          const bytes = d(s, p, 'bytesSent')
          tx.push({
            rid: s['rid'] ?? null, codec: codecOf(all, s), encoder: s['encoderImplementation'] ?? null, powerEfficient: s['powerEfficientEncoder'] ?? null,
            size: `${String(s['frameWidth'] ?? '—')}x${String(s['frameHeight'] ?? '—')}`, fps: num(s['framesPerSecond']),
            kbps: bytes !== null && dt > 0 ? Math.round((bytes * 8) / dt / 1000) : null, targetKbps: num(s['targetBitrate']) !== null ? Math.round((num(s['targetBitrate']) as number) / 1000) : null,
            avgQp: frames ? r1((d(s, p, 'qpSum') ?? NaN) / frames) : null,
            encodeMs: frames ? r1(((d(s, p, 'totalEncodeTime') ?? NaN) / frames) * 1000) : null,
            limit: s['qualityLimitationReason'] ?? null,
            // 그 5초 중 제한에 걸린 몫(%) — cpu 면 기기가 인코딩을 못 따라간 것, bandwidth 면 대역 추정이 막은 것
            limitPct: limitShare(s, p),
            ssrc: s['ssrc'] ?? null,
          })
        }
      }
      const rx: Row[] = []
      for (const t of room.tracks) {
        if (t.kind !== 'video' || t.type !== 'individual') continue
        const all = rows(await t.getStats().catch(() => new Map() as unknown as RTCStatsReport))
        for (const s of all.values()) {
          if (s['type'] !== 'inbound-rtp') continue
          const key = `rx:${String(s['ssrc'])}`
          const p = prev.get(key)
          prev.set(key, s)
          const frames = d(s, p, 'framesDecoded')
          const bytes = d(s, p, 'bytesReceived')
          const v = elementOf(t.mediaStreamTrack)
          rx.push({
            from: t.userId ?? null, codec: codecOf(all, s), decoder: s['decoderImplementation'] ?? null, powerEfficient: s['powerEfficientDecoder'] ?? null,
            size: `${String(s['frameWidth'] ?? '—')}x${String(s['frameHeight'] ?? '—')}`, fps: num(s['framesPerSecond']),
            kbps: bytes !== null && dt > 0 ? Math.round((bytes * 8) / dt / 1000) : null,
            avgQp: frames ? r1((d(s, p, 'qpSum') ?? NaN) / frames) : null,
            freezes: num(s['freezeCount']), freezeMs: num(s['totalFreezesDuration']) !== null ? Math.round((num(s['totalFreezesDuration']) as number) * 1000) : null,
            lost: num(s['packetsLost']), dropped: num(s['framesDropped']),
            render: v ? rendered(v) : null,
          })
        }
      }
      const paint = paintCost(dt)
      if (tx.length || rx.length) postRaw({ kind: 'video', demo, room: room.id, roomCodec: room.mediaCodecs.video ?? null, user: userId, ua: navigator.userAgent, at: Date.now(), viewport: `${innerWidth}x${innerHeight}`, paint, tx, rx })
      if (secs.length) {
        postRaw({ kind: 'video-sec', demo, room: room.id, roomCodec: room.mediaCodecs.video ?? null, user: userId, ua: navigator.userAgent, secs })
        secs = []
      }
    })()
  }, EVERY_MS)
  return () => { clearInterval(timer); clearInterval(secTimer); cancelAnimationFrame(rafId) }
}

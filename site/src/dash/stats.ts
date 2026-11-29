// author: kodeholic (powered by Claude)
// 계기판 재료 — SDK `diagnostics.on('stats')` 의 서버별 `{ pub, sub, network }`(SDK:RULE-DIAG-STATS — 자기 쪽 getStats 값 그대로)를
// 앞 표본과 견주어 화면 값으로 바꾼다. SDK 는 가공 · 평균을 하지 않으므로 차(Δ)와 비율은 여기서 낸다.

type Row = Readonly<Record<string, unknown>>

export interface NetRaw {
  readonly rttMs: number | null
  readonly lost: number
  readonly received: number
  readonly outgoingBps: number | null
}

export interface ServerRaw {
  readonly pub: readonly Row[]
  readonly sub: readonly Row[]
  readonly network: NetRaw
}

/** 화면 값 한 칸 — 모르는 값은 null(0 으로 채우지 않는다) */
export interface Sample {
  readonly t: number
  readonly rttMs: number | null
  readonly lossPct: number | null
  readonly sendKbps: number | null
  readonly recvKbps: number | null
  readonly bweKbps: number | null
  readonly jitterMs: number | null
  readonly jbMs: number | null
  readonly concealPct: number | null
  readonly fpsOut: number | null
  readonly fpsIn: number | null
  readonly layers: string | null
  readonly pubCount: number
  readonly subCount: number
  readonly nackIn: number
  readonly nackOut: number
  readonly pliIn: number
  readonly pliOut: number
  /** 받는 영상 중 가장 큰 것(이 표본 사이에 디코드가 오간 것만) */
  readonly recvW: number | null
  readonly recvH: number | null
  /** 받는 영상 멈춤 횟수 누계(W3C webrtc-stats freezeCount) */
  readonly freezes: number
  /** 받는 쪽 손실 누계 — 종류마다 packetsLost · packetsReceived 합(연결이 산 동안의 누계) */
  readonly audioLost: number
  readonly audioRecv: number
  readonly videoLost: number
  readonly videoRecv: number
}

/** simulcast rid 를 낮은 층부터 */
const RID_ORDER: Record<string, number> = { l: 0, q: 0, m: 1, h: 2, f: 2 }

const num = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) ? v : null)
const isObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null

function rows(v: unknown): Row[] {
  return Array.isArray(v) ? v.filter(isObj) : []
}

/** stats 사건 값 → 서버별 원값. 꼴이 다르면 그 서버만 뺀다 */
export function parseStats(v: unknown): Map<string, ServerRaw> {
  const out = new Map<string, ServerRaw>()
  if (!isObj(v)) return out
  for (const [server, x] of Object.entries(v)) {
    if (!isObj(x) || !isObj(x['network'])) continue
    const n = x['network']
    out.set(server, {
      pub: rows(x['pub']),
      sub: rows(x['sub']),
      network: { rttMs: num(n['rttMs']), lost: num(n['lost']) ?? 0, received: num(n['received']) ?? 0, outgoingBps: num(n['outgoingBps']) },
    })
  }
  return out
}

const key = (r: Row): string => `${String(r['kind'] ?? '')}:${String(r['ssrc'] ?? '')}:${String(r['rid'] ?? '')}`

function index(list: readonly Row[]): Map<string, Row> {
  return new Map(list.map((r) => [key(r), r]))
}

/** 같은 줄(ssrc)의 누적값 차 — 줄이 새로 생겼거나 값이 줄었으면(다시 짓기) 그 줄은 세지 않는다 */
function delta(cur: Row, prev: Row | undefined, field: string): number | null {
  const a = num(cur[field])
  const b = prev ? num(prev[field]) : null
  if (a === null || b === null || a < b) return null
  return a - b
}

function sum(list: readonly Row[], field: string): number {
  return list.reduce((s, r) => s + (num(r[field]) ?? 0), 0)
}

export function derive(t: number, cur: ServerRaw, prev: ServerRaw | null, prevT: number | null): Sample {
  const dt = prev && prevT !== null ? (t - prevT) / 1000 : null
  const pp = index(prev?.pub ?? [])
  const ps = index(prev?.sub ?? [])

  let sendBytes: number | null = null
  const layers: string[] = []
  let fpsOut: number | null = null
  for (const r of cur.pub) {
    const d = delta(r, pp.get(key(r)), 'bytesSent')
    if (d !== null) sendBytes = (sendBytes ?? 0) + d
    if (r['kind'] === 'video') {
      const fps = num(r['framesPerSecond'])
      if (fps !== null) fpsOut = Math.max(fpsOut ?? 0, fps)
      const rid = r['rid']
      if (typeof rid === 'string' && r['active'] !== false && (d ?? 0) > 0) layers.push(rid)
    }
  }

  let recvBytes: number | null = null
  let jitter: number | null = null
  let jbDelay = 0
  let jbCount = 0
  let concealed = 0
  let samples = 0
  let fpsIn: number | null = null
  let recvW: number | null = null
  let recvH: number | null = null
  let freezes = 0
  let audioLost = 0
  let audioRecv = 0
  let videoLost = 0
  let videoRecv = 0
  for (const r of cur.sub) {
    const lost = Math.max(0, num(r['packetsLost']) ?? 0)
    const got = num(r['packetsReceived']) ?? 0
    if (r['kind'] === 'audio') { audioLost += lost; audioRecv += got } else if (r['kind'] === 'video') { videoLost += lost; videoRecv += got; freezes += num(r['freezeCount']) ?? 0 }
    const p = ps.get(key(r))
    const d = delta(r, p, 'bytesReceived')
    if (d !== null) recvBytes = (recvBytes ?? 0) + d
    if (r['kind'] === 'audio') {
      // 패킷이 든 표본만 — 반이중(무전)은 아무도 말하지 않는 동안 받는 것이 없고, 그 사이 재생기가 채운 침묵을 손실 메움으로 세면 Concealment 가 100 % 로 보인다
      if ((delta(r, p, 'packetsReceived') ?? 0) > 0) {
        const j = num(r['jitter'])
        if (j !== null) jitter = Math.max(jitter ?? 0, j * 1000)
        jbDelay += delta(r, p, 'jitterBufferDelay') ?? 0
        jbCount += delta(r, p, 'jitterBufferEmittedCount') ?? 0
        concealed += delta(r, p, 'concealedSamples') ?? 0
        samples += delta(r, p, 'totalSamplesReceived') ?? 0
      }
    } else if (r['kind'] === 'video' && dt) {
      const f = delta(r, p, 'framesDecoded')
      if (f !== null) fpsIn = Math.max(fpsIn ?? 0, f / dt)
      const w = num(r['frameWidth'])
      const h = num(r['frameHeight'])
      if ((f ?? 0) > 0 && w !== null && h !== null && h > (recvH ?? 0)) { recvW = w; recvH = h }
    }
  }

  let lossPct: number | null = null
  if (prev) {
    const dl = Math.max(0, cur.network.lost - prev.network.lost)
    const dr = Math.max(0, cur.network.received - prev.network.received)
    lossPct = dl + dr > 0 ? (dl / (dl + dr)) * 100 : 0
  }

  const kbps = (bytes: number | null): number | null => (bytes !== null && dt ? (bytes * 8) / dt / 1000 : null)
  return {
    t,
    rttMs: cur.network.rttMs,
    lossPct,
    sendKbps: kbps(sendBytes),
    recvKbps: kbps(recvBytes),
    bweKbps: cur.network.outgoingBps !== null ? cur.network.outgoingBps / 1000 : null,
    jitterMs: jitter,
    jbMs: jbCount > 0 ? (jbDelay / jbCount) * 1000 : null,
    concealPct: samples > 0 ? (concealed / samples) * 100 : null,
    fpsOut,
    fpsIn,
    layers: layers.length ? [...new Set(layers)].sort((a, b) => (RID_ORDER[a] ?? 9) - (RID_ORDER[b] ?? 9) || a.localeCompare(b)).join('·') : null,
    pubCount: cur.pub.length,
    subCount: cur.sub.length,
    nackIn: sum(cur.pub, 'nackCount'),
    nackOut: sum(cur.sub, 'nackCount'),
    pliIn: sum(cur.pub, 'pliCount'),
    pliOut: sum(cur.sub, 'pliCount'),
    recvW, recvH, freezes, audioLost, audioRecv, videoLost, videoRecv,
  }
}

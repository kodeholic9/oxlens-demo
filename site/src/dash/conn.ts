// author: kodeholic (powered by Claude)
// 계기판 연결 상태 — 재접속한 뒤 정상인지 보려고 둔다(부장님 20261129 「ws세션 연결 상태, 미디어연결상태 같은게 나와야 … 재접하고 정상동작하는지」).
// 값은 SDK 공개 API 와 브라우저 getStats 에서만 가져온다(서버 · SDK 수정 없음):
//   · Signaling(WebSocket 세션) = client.session.state · client.on('session') — 이 화면이 active 를 벗어난 때부터 다시 active 가 된 때까지를 재접속 한 번으로 센다
//   · Media(SFU 마다 한 링크) = client.on('link') 의 LinkInfo { state · rung · attempt · cause · since }
//   · PC 의 ICE · DTLS = LocalTrack / RemoteTrack.getStats() 에 딸려 오는 transport · 고른 candidate-pair(W3C webrtc-stats)
//   · Room = room.state · room.link · room.rebuilding
//   · 미디어가 다시 흐르나 = 같은 getStats 의 outbound-rtp packetsSent · inbound-rtp packetsReceived · framesDecoded 를 1 초마다 견준 증가분(종류마다)
//     패킷이 와도 키프레임이 없으면 영상은 멈춰 있다 — 복구 전에 받은 영상을 디코드했으면 복구 뒤 디코드가 다시 오르는 것까지 따로 본다
// 표준 합격 기준이 없으므로 판정하지 않는다 — 값과 사건만 둔다.
import type { LinkInfo, LinkState, OxLensClient, Room, SessionInfo, SessionState } from '@oxlens/sdk'

export type ConnLevel = 'up' | 'partial' | 'down'

export const LEVEL_SIGN: Record<ConnLevel, string> = { up: '●', partial: '◐', down: '○' }
export const LEVEL_TEXT: Record<ConnLevel, string> = { up: 'Connected', partial: 'Reconnecting', down: 'Disconnected' }

const SESSION_TEXT: Record<SessionState, string> = { active: 'Connected', connecting: 'Connecting', resuming: 'Reconnecting', disconnected: 'Disconnected' }
const LINK_TEXT: Record<LinkState, string> = { up: 'Connected', connecting: 'Connecting', wobbly: 'Unstable', restarting: 'ICE restart', rebuilding: 'Rebuilding', closed: 'Closed' }
const ROOM_TEXT: Record<string, string> = { joining: 'Joining', joined: 'Joined', leaving: 'Leaving', closed: 'Left' }

const TICK_MS = 1000
const EVENTS_KEPT = 40

export type ConnEventKind = 'down' | 'start' | 'up' | 'flow' | 'info'

/** 시간줄 한 줄 */
export interface ConnEvent {
  /** Date.now() */
  readonly t: number
  readonly kind: ConnEventKind
  readonly what: string
  readonly detail?: string
}

/** PC 하나의 브라우저 쪽 상태(getStats transport) */
export interface PcState {
  readonly ice: string | null
  readonly dtls: string | null
  readonly pair: string | null
}

interface LinkView {
  info: LinkInfo
  /** 이 링크가 up 을 벗어난 시각(첫 up 뒤에만) */
  lostAt: number | null
  everUp: boolean
  recoveries: number
  lastRecoveryMs: number | null
}

export interface Counters {
  readonly audioOut: number | null
  readonly videoOut: number | null
  readonly audioIn: number | null
  readonly videoIn: number | null
  readonly decoded: number | null
}

const EMPTY: Counters = { audioOut: null, videoOut: null, audioIn: null, videoIn: null, decoded: null }

type Row = { type?: string; kind?: string; iceState?: string; dtlsState?: string; selectedCandidatePairId?: string; state?: string; id?: string; packetsSent?: number; packetsReceived?: number; framesDecoded?: number }

export const sessionText = (s: SessionState): string => SESSION_TEXT[s] ?? s
export const linkText = (s: LinkState): string => LINK_TEXT[s] ?? s
export const roomText = (s: string): string => ROOM_TEXT[s] ?? s

/** 재접속 · 미디어 복구를 지켜본다 — 바뀔 때마다 changed() */
export class ConnWatch {
  /** 세션 상태 · 이유 · recovering(SessionInfo 그대로) */
  sigState: SessionState | null = null
  sigReason: string | null = null
  recovering = false
  readonly links = new Map<string, LinkView>()
  readonly events: ConnEvent[] = []
  reconnects = 0
  lastReconnectMs: number | null = null
  pub: PcState | null = null
  sub: PcState | null = null
  /** 지난 1 초 동안 보낸 · 받은 RTP 패킷 수와 디코드한 영상 프레임 수(모르면 null) */
  rate: Counters = EMPTY
  private sigLostAt: number | null = null
  private sigEverUp = false
  private connectAt = Date.now()
  /** 복구 뒤 미디어가 다시 흐르는지 기다리는 중 — 복구된 시각 */
  private flowWaitFrom: number | null = null
  /** 복구 뒤 받는 영상이 다시 디코드되는지 기다리는 중 — 복구 전에 디코드한 적이 있을 때만 */
  private decodeWaitFrom: number | null = null
  private everDecoded = false
  private prevCount: Counters | null = null
  private readonly rooms = new Map<string, { state: string; off: () => void }>()
  private timer: ReturnType<typeof setInterval> | null = null
  private offs: (() => void)[] = []
  private client: OxLensClient | null = null

  constructor(private readonly changed: () => void) {}

  attach(client: OxLensClient): () => void {
    this.reset()
    this.client = client
    this.connectAt = Date.now()
    this.sigState = client.session.state
    this.recovering = client.session.recovering
    this.offs = [
      client.on('session', (s) => this.onSession(s)),
      client.on('link', (l) => this.onLink(l)),
      client.on('rebuilt', () => { this.push('up', 'Session rebuilt', 'All rooms and media were set up again'); this.waitFlow() }),
    ]
    this.timer = setInterval(() => { void this.tick() }, TICK_MS)
    return () => this.detach(client)
  }

  /** 띠에 둘 Signaling 등급 */
  sigLevel(): ConnLevel {
    const s = this.sigState
    if (s === 'active') return 'up'
    if (s === 'resuming' || s === 'connecting') return 'partial'
    return 'down'
  }

  /** 띠에 둘 Media 등급 — 링크 여럿이면 나쁜 쪽 */
  mediaLevel(): ConnLevel {
    if (!this.links.size) return this.sigState === 'active' ? 'partial' : 'down'
    let lv: ConnLevel = 'up'
    for (const l of this.links.values()) {
      const s = l.info.state
      if (s === 'closed') return 'down'
      if (s !== 'up') lv = 'partial'
    }
    return lv
  }

  roomRows(): { id: string; state: string; link: LinkState; rebuilding: boolean }[] {
    const c = this.client
    if (!c) return []
    return [...c.rooms.values()].map((r: Room) => ({ id: r.id, state: r.state, link: r.link, rebuilding: r.rebuilding }))
  }

  reset(): void {
    if (this.client) this.detach(this.client)
    this.sigState = null
    this.sigReason = null
    this.recovering = false
    this.links.clear()
    this.events.length = 0
    this.reconnects = 0
    this.lastReconnectMs = null
    this.pub = this.sub = null
    this.rate = EMPTY
    this.everDecoded = false
    this.decodeWaitFrom = null
    this.sigLostAt = null
    this.sigEverUp = false
    this.flowWaitFrom = null
    this.prevCount = null
  }

  private detach(client: OxLensClient): void {
    this.offs.forEach((off) => off())
    this.offs = []
    if (this.timer) clearInterval(this.timer)
    this.timer = null
    for (const r of this.rooms.values()) r.off()
    this.rooms.clear()
    if (this.client === client) this.client = null
  }

  private push(kind: ConnEventKind, what: string, detail?: string): void {
    this.events.push({ t: Date.now(), kind, what, ...(detail ? { detail } : {}) })
    if (this.events.length > EVENTS_KEPT) this.events.shift()
    this.changed()
  }

  private waitFlow(): void {
    this.flowWaitFrom = Date.now()
    if (this.everDecoded) this.decodeWaitFrom = Date.now()
  }

  private onSession(s: SessionInfo): void {
    const prev = this.sigState
    this.sigState = s.state
    this.sigReason = s.reason?.name ?? null
    this.recovering = s.recovering
    const now = Date.now()
    if (s.state !== prev) {
      if (s.state === 'active') {
        if (!this.sigEverUp) {
          this.sigEverUp = true
          this.push('up', 'Signaling connected', `WebSocket session up · ${now - this.connectAt} ms after connect`)
        } else if (this.sigLostAt !== null) {
          const took = now - this.sigLostAt
          this.reconnects += 1
          this.lastReconnectMs = took
          this.push('up', 'Signaling reconnected', `took ${took} ms (${prev ?? '—'} → active)`)
          this.waitFlow()
        }
        this.sigLostAt = null
      } else if (prev === 'active') {
        this.sigLostAt = now
        this.push('down', 'Signaling lost', `active → ${s.state}${s.reason ? ` · ${s.reason.name}` : ''}`)
      } else if (prev !== null && this.sigEverUp) {
        this.push('start', `Signaling ${sessionText(s.state).toLowerCase()}`, `${prev} → ${s.state}${s.reason ? ` · ${s.reason.name}` : ''}`)
      }
    }
    this.changed()
  }

  private onLink(l: LinkInfo): void {
    const now = Date.now()
    const v = this.links.get(l.server)
    const prev = v?.info.state ?? null
    const view: LinkView = v ?? { info: l, lostAt: null, everUp: false, recoveries: 0, lastRecoveryMs: null }
    view.info = l
    this.links.set(l.server, view)
    if (l.state !== prev) {
      const ladder = `rung ${l.rung} · attempt ${l.attempt}${l.cause ? ` · cause ${l.cause}` : ''}`
      if (l.state === 'up') {
        if (!view.everUp) {
          view.everUp = true
          this.push('up', `Media connected · ${l.server}`, `ICE and DTLS up · ${now - this.connectAt} ms after connect`)
        } else if (view.lostAt !== null) {
          const took = now - view.lostAt
          view.recoveries += 1
          view.lastRecoveryMs = took
          this.push('up', `Media recovered · ${l.server}`, `took ${took} ms (${prev ?? '—'} → up) · ${ladder}`)
          this.waitFlow()
        }
        view.lostAt = null
      } else if (view.everUp) {
        if (prev === 'up') { view.lostAt = now; this.push('down', `Media ${linkText(l.state).toLowerCase()} · ${l.server}`, `up → ${l.state} · ${ladder}`) }
        else this.push(l.state === 'closed' ? 'down' : 'start', `Media ${linkText(l.state).toLowerCase()} · ${l.server}`, `${prev ?? '—'} → ${l.state} · ${ladder}`)
      }
    }
    this.changed()
  }

  /** 방을 찾아 state 사건을 잇는다(방은 attach 뒤에 들어온다) */
  private watchRooms(c: OxLensClient): void {
    const ids = new Set<string>()
    for (const r of c.rooms.values()) {
      ids.add(r.id)
      if (this.rooms.has(r.id)) continue
      const entry = { state: r.state, off: (): void => undefined }
      entry.off = r.on('state', (s) => {
        const prev = entry.state
        entry.state = s
        if (s !== prev) this.push(s === 'joined' ? 'up' : s === 'closed' ? 'down' : 'start', `Room ${roomText(s).toLowerCase()} · ${r.id}`, `${prev} → ${s}`)
      })
      this.rooms.set(r.id, entry)
      if (r.state === 'joined') this.push('up', `Room joined · ${r.id}`)
    }
    for (const [id, e] of this.rooms) if (!ids.has(id)) { e.off(); this.rooms.delete(id) }
  }

  /** 1 초마다 — PC 의 ICE · DTLS 와 패킷 증가분 */
  private async tick(): Promise<void> {
    const c = this.client
    if (!c) return
    this.watchRooms(c)
    const local = c.media.tracks
    const remote = [...c.rooms.values()].flatMap((r) => r.tracks)
    const [pubReports, subReports] = await Promise.all([
      Promise.all(local.map((t) => t.getStats().catch(() => null))),
      Promise.all(remote.map((t) => t.getStats().catch(() => null))),
    ])
    if (this.client !== c) return
    const pc = (reports: (RTCStatsReport | null)[]): PcState | null => {
      for (const r of reports) {
        if (!r) continue
        let tp: Row | null = null
        const all: Row[] = []
        r.forEach((s: Row) => { all.push(s); if (s.type === 'transport') tp = s })
        if (!tp) continue
        const t: Row = tp
        const pair = all.find((s) => s.type === 'candidate-pair' && s.id === t.selectedCandidatePairId)
        return { ice: t.iceState ?? null, dtls: t.dtlsState ?? null, pair: pair?.state ?? null }
      }
      return null
    }
    this.pub = pc(pubReports)
    this.sub = pc(subReports)
    const count = (reports: (RTCStatsReport | null)[], type: string, kind: string, field: 'packetsSent' | 'packetsReceived' | 'framesDecoded'): number | null => {
      let n: number | null = null
      for (const r of reports) r?.forEach((x: Row) => { if (x.type === type && x.kind === kind) n = (n ?? 0) + (x[field] ?? 0) })
      return n
    }
    const cur: Counters = {
      audioOut: count(pubReports, 'outbound-rtp', 'audio', 'packetsSent'),
      videoOut: count(pubReports, 'outbound-rtp', 'video', 'packetsSent'),
      audioIn: count(subReports, 'inbound-rtp', 'audio', 'packetsReceived'),
      videoIn: count(subReports, 'inbound-rtp', 'video', 'packetsReceived'),
      decoded: count(subReports, 'inbound-rtp', 'video', 'framesDecoded'),
    }
    // 연결을 새로 지으면 누계가 0 부터 다시 센다 — 줄어든 값은 증가분으로 치지 않는다
    const delta = (k: keyof Counters): number | null => { const c = cur[k]; const p = this.prevCount?.[k] ?? null; return c === null || p === null || c < p ? null : c - p }
    this.rate = { audioOut: delta('audioOut'), videoOut: delta('videoOut'), audioIn: delta('audioIn'), videoIn: delta('videoIn'), decoded: delta('decoded') }
    this.prevCount = cur
    const r = this.rate
    const pkts = (r.audioIn ?? 0) + (r.videoIn ?? 0) + (r.audioOut ?? 0) + (r.videoOut ?? 0)
    if ((r.decoded ?? 0) > 0) this.everDecoded = true
    if (this.flowWaitFrom !== null && pkts > 0) {
      const after = Date.now() - this.flowWaitFrom
      this.flowWaitFrom = null
      this.push('flow', 'Media flowing after recovery', `checked ${after} ms after recovery (1 s checks) · last 1 s packets in audio ${r.audioIn ?? '—'} · video ${r.videoIn ?? '—'} / out audio ${r.audioOut ?? '—'} · video ${r.videoOut ?? '—'}`)
    }
    if (this.decodeWaitFrom !== null && (r.decoded ?? 0) > 0) {
      const after = Date.now() - this.decodeWaitFrom
      this.decodeWaitFrom = null
      this.push('flow', 'Video decoding after recovery', `checked ${after} ms after recovery (1 s checks) · ${r.decoded} frames decoded in the last 1 s`)
    }
    this.changed()
  }

  /** 복구 뒤 미디어를 기다리는 중이면 그 시작 시각 */
  get waitingFlowSince(): number | null {
    return this.flowWaitFrom
  }

  /** 복구 뒤 받는 영상 디코드를 기다리는 중이면 그 시작 시각 */
  get waitingDecodeSince(): number | null {
    return this.decodeWaitFrom
  }
}

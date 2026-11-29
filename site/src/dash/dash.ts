// author: kodeholic (powered by Claude)
// 성능 계기판 — 모든 데모 공통. 값은 SDK 가 이미 주는 것만 쓴다(서버 · SDK 수정 없음 · context 202611/20261129a §7-3):
//   · 서버별 발행 · 수신 · 망 지표 = client.diagnostics.on('stats')(SDK:RULE-DIAG-STATS) · 보내는 쪽 손실 = LocalTrack.getStats() 의 remote-inbound-rtp
//   · 연결 품질 등급 = client.session.quality · session 사건(SDK:RULE-DIAG-QUALITY — 여러 서버면 최악값)
//   · PTT 접근 시간 = 발언권 상태(PttState) 바뀜 시각을 여기서 잰다 · 에코 말 앞뒤 손실 · 늦은 호 진입은 데모 페이지가 재어 넘긴다
// 판정은 공개 표준 원문에서 대조한 기준만 쓴다(./standards.ts). 기준이 없는 지표는 값만 두고 「표준 기준 없음」.
// 꼴(부장님 20261129 「계기판이 화면을 많이 차지해서 동작하면서 보기 어려움」):
//   · 상태 띠 — 데모 칸 맨 위에 붙어 있는 한 줄(sticky). 그 데모의 핵심 판정 셋만. 흐름 안에 자리를 차지하므로 버튼 · 영상 · 입력칸을 덮지 않는다
//   · 상세 — 띠를 누르면 펴진다. 좁은 화면은 페이지 아래로 흘러가는 절, 넓은 화면은 오른쪽 칸(덮지 않고 본문이 비켜선다)
//   · 그래프 — 데모마다 뜻 있는 것만(에코 = 말할 때마다 한 줄 · 무전 = 누를 때마다 접근 시간 막대 · 회의 = 받는 해상도 · FPS 시간축)
// 에코에서 카메라를 켜면(영상 갈래 · demo/vecho.ts) 클라이언트가 둘이다(보내는 쪽 = 틀의 client · 받는 쪽 = attachPeer). 영상 판정은 받는 쪽 끝에서 — 받는 쪽 inbound 와 보내는 쪽 remote-inbound 중 나쁜 쪽.
//   받는 쪽 클라이언트도 방의 슬롯 오디오를 받지만(소리는 내지 않는다) 같은 되울림의 사본이라 음성 손실은 틀의 client 칸만 센다.
//   띠는 핵심 셋 — 카메라가 꺼져 있으면 Access · Clipping · Loss, 켜면 Clipping · Voice loss · Video loss(Access · 받는 해상도 · 층은 상세에)
// 연결 상태(./conn.ts) — 띠 맨 앞에 Signaling · Media 표지(● Connected · ◐ Reconnecting · ○ Disconnected), 상세에 상태 표와 연결 사건 시간줄(재접속 뒤 미디어가 다시 흐르는지까지). 표준 기준 없음.
import type { OxLensClient, Ptt, PttState, Quality } from '@oxlens/sdk'
import { el } from '../chrome'
import { drawBars, drawChart } from './chart'
import type { Clip } from './clip'
import { ConnWatch, LEVEL_SIGN, LEVEL_TEXT, linkText, roomText, sessionText, type ConnLevel, type PcState } from './conn'
import { ACCESS, CLIPPING, LATE_ENTRY, MARK_SIGN, MARK_TEXT, P95_MIN_SAMPLES, VIDEO_LOSS, VOICE_LOSS, p95, type Mark, type Standard } from './standards'
import { derive, parseStats, type Sample, type ServerRaw } from './stats'

export type DashKind = 'echo' | 'ptt' | 'meet'

const WINDOW_MS = 60_000
const KEEP_MS = WINDOW_MS + 5_000
const KEPT = 100
const TURNS_SHOWN = 10
const BARS_SHOWN = 20
const OPEN_KEY = 'oxlens-demo.dash.open'
const WIDE = '(min-width: 960px)'
/** 두 번째(받는 쪽) 클라이언트의 서버별 칸 이름 앞붙임 */
const PEER = 'rx:'

const QUALITY: Record<Quality, string> = { excellent: 'Excellent', good: 'Good', poor: 'Poor', lost: 'Lost' }

interface ServerView {
  prev: ServerRaw | null
  prevT: number | null
  samples: Sample[]
}

export interface Grant {
  readonly ms: number
  readonly queued: boolean
}

/** 에코 한 번 — clip 이 null 이면 잴 수 없었다(why) */
export interface Turn {
  readonly accessMs: number | null
  readonly clip: Clip | null
  readonly why?: 'no-frames' | 'unmatched'
}

interface Uplink {
  audioLost: number
  audioSent: number
  videoLost: number
  videoSent: number
}

/** 판정 한 칸 */
interface Item {
  readonly label: string
  /** 상태 띠 이름 */
  readonly short: string
  readonly value: string
  readonly shortValue: string
  readonly mark: Mark
  readonly std: Standard | null
  readonly note?: string
}

/** 벽시계 시:분:초.십분의 일 — 로그와 맞대기 쉽게 */
const clock = (t: number): string => {
  const d = new Date(t)
  const p = (n: number, w = 2): string => String(n).padStart(w, '0')
  return `${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}.${Math.floor(d.getMilliseconds() / 100)}`
}

const fmt = (v: number | null, digits = 0, unit = ''): string => (v === null ? '—' : `${v.toFixed(digits)}${unit}`)

function readOpen(): boolean {
  try { return localStorage.getItem(OPEN_KEY) === '1' } catch { return false }
}

function writeOpen(open: boolean): void {
  try { localStorage.setItem(OPEN_KEY, open ? '1' : '0') } catch { /* 기억 못 해도 접힌 채로 정상 동작한다 */ }
}

/** p95 판정 — 표본이 모자라면 값은 보이되 「표본 부족」 */
function percentileItem(std: Standard, short: string, values: readonly number[], unit: string, waitNote: string): Item {
  const v = p95(values)
  const n = values.length
  if (v === null) return { label: std.label, short, value: '—', shortValue: '—', mark: 'wait', std, note: waitNote }
  const mark: Mark = n < P95_MIN_SAMPLES ? 'few' : v < std.limit ? 'pass' : 'fail'
  return {
    label: std.label, short, std, mark,
    value: `p95 ${v.toFixed(0)} ${unit} · n = ${n}${n ? ` · latest ${(values[values.length - 1] as number).toFixed(0)} ${unit}` : ''}`,
    shortValue: `${v.toFixed(0)}${unit}`,
    ...(mark === 'few' ? { note: `p95 is judged from ${P95_MIN_SAMPLES} samples (now ${n}).` } : {}),
  }
}

function lossItem(std: Standard, short: string, lost: { down: number; downN: number; up: number; upN: number }): Item {
  const pct = (l: number, n: number): number | null => (n > 0 ? (l / n) * 100 : null)
  const down = pct(lost.down, lost.downN)
  const up = pct(lost.up, lost.upN)
  if (down === null && up === null) return { label: std.label, short, value: '—', shortValue: '—', mark: 'wait', std }
  const worst = Math.max(down ?? 0, up ?? 0)
  return {
    label: std.label, short, std, mark: worst < std.limit ? 'pass' : 'fail',
    value: `down ${fmt(down, 1, ' %')} · up ${fmt(up, 1, ' %')} · ${lost.downN + lost.upN} packets`,
    shortValue: `${worst.toFixed(1)}%`,
  }
}

export class Dash {
  private readonly strip = el('button', 'dash-strip')
  private readonly dot = el('span', 'q-dot')
  private readonly chips = el('span', 'chips')
  private readonly detail = el('section', 'dash-detail')
  private readonly checks = el('ul', 'checks')
  private readonly graph = el('figure', 'dash-graph')
  private readonly other = el('dl', 'kv')
  private readonly note = el('p', 'dash-note muted')
  private readonly connMarks = el('span', 'conn')
  private readonly connState = el('dl', 'kv')
  private readonly connLog = el('ol', 'conn-log mono')
  private readonly conn = new ConnWatch(() => this.render())
  private readonly views = new Map<string, ServerView>()
  private readonly grants: Grant[] = []
  private readonly turns: Turn[] = []
  private readonly late: number[] = []
  private readonly grantFns = new Set<(g: Grant) => void>()
  private readonly up: Uplink = { audioLost: 0, audioSent: 0, videoLost: 0, videoSent: 0 }
  private client: OxLensClient | null = null
  private quality: Quality | null = null
  /** 영상 에코 — 받는 영상이 보내는 쪽의 어느 rid 인지(페이지가 해상도로 맞춰 알려 준다) */
  private recvLayer: string | null = null
  private open = readOpen()

  constructor(private readonly kind: DashKind, stripParent: HTMLElement, detailParent: HTMLElement) {
    this.strip.type = 'button'
    this.strip.setAttribute('aria-controls', 'dash-detail')
    this.detail.id = 'dash-detail'
    const chev = el('span', 'chev')
    chev.setAttribute('aria-hidden', 'true')
    this.strip.append(this.connMarks, this.dot, this.chips, chev)
    const head = el('div', 'dash-head')
    const close = el('button', 'dash-close', 'Hide')
    close.type = 'button'
    head.append(el('h2', '', 'Measurements'), close)
    const lede = el('p', 'muted dash-lede', 'Measured in this browser. Targets come from published standards; metrics without a standard target show the value only.')
    const otherHead = el('h3', 'dash-other', 'Other measurements · no standard target')
    const refs = el('p', 'dash-refs muted')
    refs.textContent = 'Sources — 3GPP TS 22.179 V21.0.0 (MCPTT) §6.15 · ITU-T G.1010 (11/2001) Appendix I Table I.1'
    const connHead = el('h3', 'dash-other', 'Connection · no standard target')
    const connCap = el('p', 'muted dash-note', 'Connection events, newest first. After a reconnect, "Media flowing after recovery" means packets were sent or received again.')
    this.detail.append(head, lede, this.checks, this.graph, connHead, this.connState, connCap, this.connLog, otherHead, this.other, this.note, refs)
    this.detail.setAttribute('aria-label', 'Measurements')
    stripParent.prepend(this.strip)
    detailParent.append(this.detail)
    this.strip.addEventListener('click', () => this.setOpen(!this.open, true))
    close.addEventListener('click', () => this.setOpen(false, false))
    this.show(false)
    this.setOpen(this.open, false)
  }

  /** 방에 든 동안만 보인다 */
  show(on: boolean): void {
    this.strip.hidden = !on
    this.detail.hidden = !on || !this.open
    document.documentElement.classList.toggle('dash-open', on && this.open)
  }

  /** client 의 stats · session 사건을 받는다 — 돌려준 함수로 뗀다 */
  attach(client: OxLensClient, intervalMs: number): () => void {
    this.client = client
    this.note.textContent = `WebRTC getStats every ${intervalMs / 1000} s`
    this.quality = client.session.state === 'active' ? client.session.quality : null
    this.show(true)
    const offs = [
      this.conn.attach(client),
      client.diagnostics.on('stats', (v) => { this.onStats(v, ''); void this.uplink() }),
      client.on('session', (s) => { this.quality = s.state === 'active' ? s.quality : null; this.render() }),
    ]
    return () => { offs.forEach((off) => off()); if (this.client === client) this.client = null }
  }

  /** 같은 페이지의 두 번째 클라이언트(에코 영상 갈래의 받는 쪽) — 받는 영상 지표만 더한다 · 품질 등급 · 보내는 쪽 손실 · 음성 손실은 틀의 client 것 */
  attachPeer(client: OxLensClient): () => void {
    const off = client.diagnostics.on('stats', (v) => this.onStats(v, PEER))
    return () => {
      off()
      for (const k of [...this.views.keys()]) if (k.startsWith(PEER)) this.views.delete(k)
    }
  }

  /** 받는 영상의 simulcast 층(rid) — 모르면 null */
  noteLayer(rid: string | null): void {
    if (rid === this.recvLayer) return
    this.recvLayer = rid
    this.render()
  }

  /**
   * PTT 접근 시간 — 쉬던 상태에서 요청이 움직인 첫 바뀜(마이크 준비 arming 또는 pending_request)부터 has_permission 까지.
   * 사이에 큐(queued)를 거쳤으면 차례 기다림이 섞이므로 따로 표시하고 판정(p95)에서 뺀다. 허가 없이 쉬는 상태로 돌아가면(거절 · 취소 · 준비 실패) 버린다.
   */
  watchPtt(ptt: Ptt): () => void {
    let since: number | null = null
    let queued = false
    let requested = false
    const idle = (s: PttState): boolean => (s.phase === 'no_permission' || s.phase === 'off') && !s.arming
    const on = (s: PttState): void => {
      const now = performance.now()
      if (since === null) {
        if (s.arming || s.phase === 'pending_request' || s.phase === 'queued') { since = now; queued = false; requested = false }
        else return
      }
      if (s.phase === 'pending_request') requested = true
      if (s.phase === 'queued') { queued = true; requested = true }
      if (s.phase === 'has_permission') {
        const g = { ms: now - since, queued }
        this.grants.push(g)
        if (this.grants.length > KEPT) this.grants.shift()
        this.grantFns.forEach((fn) => fn(g))
        since = null
        this.render()
        return
      }
      if (idle(s) && (requested || s.lastEnd === 'arm_failed')) since = null
    }
    const off = ptt.on('state', on)
    return () => off()
  }

  /** 접근 시간을 잴 때마다 받는다(데모 화면이 같은 값을 보인다) — 돌려준 함수로 뗀다 */
  onGrant(fn: (g: Grant) => void): () => void {
    this.grantFns.add(fn)
    return () => { this.grantFns.delete(fn) }
  }

  /** 에코 한 번의 맞대기 결과 */
  addTurn(t: Turn): void {
    this.turns.push(t)
    if (this.turns.length > KEPT) this.turns.shift()
    this.render()
  }

  /** 진행 중인 말에 들어와 첫 소리까지(ms) */
  noteLateEntry(ms: number): void {
    this.late.push(ms)
    this.render()
  }

  /** 방을 나가면 쌓은 값을 비운다 */
  reset(): void {
    this.views.clear()
    this.grants.length = 0
    this.turns.length = 0
    this.late.length = 0
    Object.assign(this.up, { audioLost: 0, audioSent: 0, videoLost: 0, videoSent: 0 })
    this.quality = null
    this.recvLayer = null
    this.client = null
    this.conn.reset()
    this.show(false)
    this.render()
  }

  private setOpen(open: boolean, reveal: boolean): void {
    this.open = open
    this.strip.setAttribute('aria-expanded', String(open))
    this.strip.dataset['open'] = String(open)
    this.detail.hidden = this.strip.hidden || !open
    document.documentElement.classList.toggle('dash-open', !this.strip.hidden && open)
    writeOpen(open)
    this.render()
    // 좁은 화면은 상세가 페이지 아래에 있다 — 펼 때 그 자리로 내려간다(되돌아오면 띠가 늘 위에 있다)
    if (open && reveal && !matchMedia(WIDE).matches) this.detail.scrollIntoView({ behavior: 'smooth', block: 'start' })
  }

  private onStats(v: unknown, prefix: '' | typeof PEER): void {
    const now = Date.now()
    const raw = parseStats(v)
    for (const k of [...this.views.keys()]) if (k.startsWith(PEER) === (prefix === PEER) && !raw.has(k.slice(prefix.length))) this.views.delete(k)
    for (const [srv, cur] of raw) {
      const server = prefix + srv
      const view = this.views.get(server) ?? { prev: null, prevT: null, samples: [] }
      view.samples.push(derive(now, cur, view.prev, view.prevT))
      while (view.samples.length && (view.samples[0]?.t ?? now) < now - KEEP_MS) view.samples.shift()
      view.prev = cur
      view.prevT = now
      this.views.set(server, view)
    }
    this.render()
  }

  /** 보내는 쪽 손실 — 내 트랙마다 상대(SFU)가 RTCP 로 알려 준 손실 누계 */
  private async uplink(): Promise<void> {
    const c = this.client
    if (!c) return
    const acc: Uplink = { audioLost: 0, audioSent: 0, videoLost: 0, videoSent: 0 }
    // 끈(muted) 트랙은 뺀다 — 에코는 카메라를 끄면 발행을 둔 채 muted 로 쉰다(demo/echocam.ts 임시 우회). 세면 영상 칸이 꺼진 뒤에도 남는다
    await Promise.all(c.media.tracks.filter((t) => !t.muted).map(async (t) => {
      const report = await t.getStats().catch(() => null)
      report?.forEach((s: { type?: string; kind?: string; packetsSent?: number; packetsLost?: number }) => {
        const video = s.kind === 'video'
        if (s.type === 'outbound-rtp') { if (video) acc.videoSent += s.packetsSent ?? 0; else acc.audioSent += s.packetsSent ?? 0 }
        if (s.type === 'remote-inbound-rtp') { const l = Math.max(0, s.packetsLost ?? 0); if (video) acc.videoLost += l; else acc.audioLost += l }
      })
    }))
    if (this.client !== c) return
    Object.assign(this.up, acc)
  }

  private latest(): Sample[] {
    return [...this.views.values()].flatMap((v) => (v.samples.length ? [v.samples[v.samples.length - 1] as Sample] : []))
  }

  /** 틀의 client 칸만(받는 쪽 클라이언트 칸 빼고) — 음성 손실은 여기서 센다 */
  private latestOwn(): Sample[] {
    return [...this.views.entries()].flatMap(([k, v]) => (!k.startsWith(PEER) && v.samples.length ? [v.samples[v.samples.length - 1] as Sample] : []))
  }

  /** 받거나 보내는 영상이 있나 — 에코는 카메라를 켰을 때만 영상 칸을 더한다 */
  private hasVideo(): boolean {
    return this.latest().reduce((a, s) => a + s.videoRecv, 0) + this.up.videoSent > 0
  }

  private items(): Item[] {
    const last = this.latest()
    const sum = (pick: (s: Sample) => number): number => last.reduce((a, s) => a + pick(s), 0)
    const maxOf = (pick: (s: Sample) => number | null): number | null =>
      last.reduce<number | null>((m, s) => { const v = pick(s); return v === null ? m : Math.max(m ?? v, v) }, null)
    const access = (): Item => percentileItem(ACCESS, 'Access', this.grants.filter((g) => !g.queued).map((g) => g.ms), 'ms', 'Measured on every button press.')
    const own = this.latestOwn()
    const ownSum = (pick: (s: Sample) => number): number => own.reduce((a, s) => a + pick(s), 0)
    const voice = (): Item => lossItem(VOICE_LOSS, 'Loss', {
      down: ownSum((s) => s.audioLost), downN: ownSum((s) => s.audioLost + s.audioRecv), up: this.up.audioLost, upN: this.up.audioSent,
    })
    const video = (): Item => lossItem(VIDEO_LOSS, 'Video loss', {
      down: sum((s) => s.videoLost), downN: sum((s) => s.videoLost + s.videoRecv), up: this.up.videoLost, upN: this.up.videoSent,
    })
    const hasVideo = this.hasVideo()

    if (this.kind === 'echo' && !hasVideo) return [access(), this.clipItem(), voice()]
    if (this.kind === 'ptt') {
      const late = percentileItem(LATE_ENTRY, 'Late entry', this.late, 'ms', 'Measured only when you join while someone is talking (from the join request to the first audio of that talk burst).')
      return [access(), late, voice(), ...(hasVideo ? [video()] : [])]
    }
    const w = maxOf((s) => s.recvW)
    const h = maxOf((s) => s.recvH)
    const fps = maxOf((s) => s.fpsIn)
    const layers = last.map((s) => s.layers).find((x) => x !== null) ?? null
    const received: Item = { label: 'Received video', short: 'Video', std: null, mark: 'none', value: h !== null ? `${fmt(w)}×${fmt(h)} · ${fmt(fps)} fps` : '—', shortValue: h !== null ? `${h}p ${fmt(fps)}fps` : '—' }
    const sent: Item = { label: 'Simulcast layers (sent)', short: 'Layers', std: null, mark: 'none', value: layers ?? '—', shortValue: layers ?? '—' }
    const freezes: Item = { label: 'Freezes (received video)', short: 'Freezes', std: null, mark: 'none', value: String(sum((s) => s.freezes)), shortValue: String(sum((s) => s.freezes)) }
    if (this.kind === 'echo') {
      const rl = this.recvLayer
      return [
        this.clipItem(), { ...voice(), short: 'Voice loss' }, video(), access(), received,
        { label: 'Received simulcast layer', short: 'Layer', std: null, mark: 'none', value: rl ?? '—', shortValue: rl ?? '—' },
        sent, freezes,
      ]
    }
    const v = { ...voice(), short: 'Voice loss' }
    return [v, video(), received, sent, freezes]
  }

  /** 에코 말 앞뒤 손실 — 잰 것이 하나라도 손실이 있으면 미달(기준은 말마다 0 ms) */
  private clipItem(): Item {
    const std = CLIPPING
    const done = this.turns.filter((t): t is Turn & { clip: Clip } => t.clip !== null)
    if (!done.length) {
      if (!this.turns.length) return { label: std.label, short: 'Clipping', std, mark: 'wait', value: '—', shortValue: '—', note: 'Measured each time you talk and release, by comparing the speech you sent with the speech that came back.' }
      const why = this.turns[this.turns.length - 1]?.why
      return {
        label: std.label, short: 'Clipping', std, mark: 'na', value: '—', shortValue: '—',
        note: why === 'no-frames' ? "This browser can't read the sent and returned audio frames, so this can't be measured." : "Couldn't match the sent speech with the returned speech.",
      }
    }
    const lossy = done.filter((t) => t.clip.startLossMs > 0 || t.clip.endLossMs > 0)
    const worst = Math.max(...done.map((t) => Math.max(t.clip.startLossMs, t.clip.endLossMs)))
    const latest = (done[done.length - 1] as Turn & { clip: Clip }).clip
    const mid = done.reduce((a, t) => a + t.clip.midLostFrames, 0)
    return {
      label: std.label, short: 'Clipping', std, mark: lossy.length ? 'fail' : 'pass',
      value: `latest start ${latest.startLossMs} ms · end ${latest.endLossMs} ms · clipped ${lossy.length} of ${done.length}`,
      shortValue: `${worst}ms`,
      note: `Sent means the audio frames produced by this browser's encoder. Speech cut off at the microphone before sending is not counted.${mid ? ` ${mid} frame(s) missing in the middle.` : ''}`,
    }
  }

  private render(): void {
    const q = this.quality
    this.dot.className = `q-dot ${q ?? 'none'}`
    this.dot.title = q ? `Connection quality ${QUALITY[q]}` : 'Not connected'
    const sig = this.conn.sigLevel()
    const media = this.conn.mediaLevel()
    const mark = (name: string, lv: ConnLevel): HTMLElement => {
      const m = el('span', 'conn-mark')
      m.dataset['level'] = lv
      m.title = `${name} ${LEVEL_TEXT[lv]}`
      m.append(el('span', 'conn-s', LEVEL_SIGN[lv]), el('span', 'conn-k', name), el('span', 'conn-v', LEVEL_TEXT[lv]))
      return m
    }
    this.connMarks.replaceChildren(mark('Signaling', sig), mark('Media', media))
    const list = this.items()
    const top = list.slice(0, 3)
    this.chips.replaceChildren(...top.map((it) => {
      const c = el('span', 'chip')
      c.dataset['mark'] = it.mark
      c.append(el('span', 'chip-k', it.short), el('span', 'chip-v', it.shortValue))
      if (MARK_SIGN[it.mark]) c.append(el('span', 'chip-s', MARK_SIGN[it.mark]))
      return c
    }))
    this.strip.setAttribute('aria-label', `Signaling ${LEVEL_TEXT[sig]} · Media ${LEVEL_TEXT[media]} · ${q ? QUALITY[q] : 'Not connected'} · ${top.map((it) => `${it.short} ${it.shortValue} ${MARK_TEXT[it.mark]}`).join(' · ')} · ${this.open ? 'hide' : 'show'} measurements`)
    if (!this.open || this.detail.hidden) return
    this.renderChecks(list)
    this.renderGraph()
    this.renderConn()
    this.renderOther()
  }

  /** 연결 상태 표 · 사건 시간줄 — 사람 말로 쓰고 SDK 원값은 괄호로 */
  private renderConn(): void {
    const c = this.conn
    const rows: [string, string][] = []
    const sig = c.sigState
    rows.push(['Signaling (WebSocket)', sig ? `${sessionText(sig)} (${sig}${c.recovering ? ' · recovering' : ''}${c.sigReason ? ` · ${sig === 'active' ? 'last reason ' : ''}${c.sigReason}` : ''})` : '—'])
    rows.push(['Reconnects', `${c.reconnects}${c.lastReconnectMs !== null ? ` · last took ${c.lastReconnectMs} ms` : ''}`])
    if (!c.links.size) rows.push(['Media', 'Not connected yet'])
    for (const [server, l] of c.links) {
      const i = l.info
      rows.push([`Media · ${server}`, `${linkText(i.state)} (${i.state} · rung ${i.rung} · attempt ${i.attempt}${i.cause ? ` · ${i.cause}` : ''}) · since ${clock(i.since)}`])
      if (l.recoveries) rows.push([`Media recoveries · ${server}`, `${l.recoveries} · last took ${l.lastRecoveryMs ?? '—'} ms`])
    }
    const pc = (s: PcState | null): string => (s ? `ICE ${s.ice ?? '—'} · DTLS ${s.dtls ?? '—'} · pair ${s.pair ?? '—'}` : '—')
    if (this.client?.session.pcMode === '1pc') rows.push(['Peer connection', pc(c.pub ?? c.sub)])
    else rows.push(['Publish PC', pc(c.pub)], ['Subscribe PC', pc(c.sub)])
    for (const r of c.roomRows()) rows.push([`Room · ${r.id}`, `${roomText(r.state)} (${r.state} · link ${r.link}${r.rebuilding ? ' · rebuilding' : ''})`])
    const r = c.rate
    const waiting = (t: number | null, what: string): string => (t !== null ? ` · waiting for ${what} ${((Date.now() - t) / 1000).toFixed(0)} s` : '')
    rows.push(['Packets in (last 1 s)', `audio ${r.audioIn ?? '—'} · video ${r.videoIn ?? '—'}${waiting(c.waitingFlowSince, 'media')}`])
    rows.push(['Packets out (last 1 s)', `audio ${r.audioOut ?? '—'} · video ${r.videoOut ?? '—'}`])
    if (r.decoded !== null) rows.push(['Video frames decoded (last 1 s)', `${r.decoded}${waiting(c.waitingDecodeSince, 'video')}`])
    this.connState.replaceChildren(...rows.flatMap(([k, v]) => [el('dt', '', k), el('dd', 'mono', v)]))
    const items = [...c.events].reverse().map((e) => {
      const li = el('li', 'conn-ev')
      li.dataset['kind'] = e.kind
      li.append(el('span', 'conn-t', clock(e.t)), el('span', 'conn-what', e.what))
      if (e.detail) li.append(el('span', 'conn-detail muted', e.detail))
      return li
    })
    this.connLog.replaceChildren(...(items.length ? items : [el('li', 'muted', 'No events yet')]))
  }

  private renderChecks(list: readonly Item[]): void {
    this.checks.replaceChildren(...list.map((it) => {
      const li = el('li', 'check')
      li.dataset['mark'] = it.mark
      const head = el('div', 'check-head')
      head.append(el('span', 'check-name', it.label), el('span', 'badge', MARK_TEXT[it.mark]))
      li.append(head, el('div', 'check-val mono', it.value))
      if (it.std) li.append(el('div', 'check-std', `Standard ${it.std.target} · ${it.std.source}`))
      if (it.note) li.append(el('div', 'check-note muted', it.note))
      return li
    }))
  }

  private renderGraph(): void {
    if (this.kind === 'echo') return this.graph.replaceChildren(...this.turnTable(), ...(this.hasVideo() ? this.videoTimeline(false) : []))
    if (this.kind === 'ptt') return this.accessBars()
    this.graph.replaceChildren(...this.videoTimeline())
  }

  /** 에코 — 말할 때마다 한 줄(최근이 위) */
  private turnTable(): HTMLElement[] {
    const cap = el('figcaption', '', 'Each turn — length · start / end loss · access time')
    const table = el('table', 'turns mono')
    const head = el('tr')
    for (const h of ['#', 'Length', 'Start loss', 'End loss', 'Access']) head.append(el('th', '', h))
    table.append(head)
    const shown = this.turns.map((t, i) => ({ t, i: i + 1 })).slice(-TURNS_SHOWN).reverse()
    for (const { t, i } of shown) {
      const tr = el('tr')
      const c = t.clip
      const cell = (v: number | null, bad: boolean): HTMLTableCellElement => { const td = el('td', bad ? 'bad' : '', v === null ? '—' : `${v} ms`); return td }
      tr.append(el('td', '', String(i)), cell(c ? c.sentMs : null, false), cell(c ? c.startLossMs : null, (c?.startLossMs ?? 0) > 0), cell(c ? c.endLossMs : null, (c?.endLossMs ?? 0) > 0),
        cell(t.accessMs === null ? null : Math.round(t.accessMs), t.accessMs !== null && t.accessMs >= ACCESS.limit))
      table.append(tr)
    }
    if (!shown.length) {
      const tr = el('tr')
      const td = el('td', 'muted', 'A row is added each time you talk and release')
      td.colSpan = 5
      tr.append(td)
      table.append(tr)
    }
    return [cap, table]
  }

  /** 무전 — 누를 때마다 접근 시간 막대 · 300 ms 기준선 */
  private accessBars(): void {
    const cap = el('figcaption')
    const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg')
    svg.setAttribute('role', 'img')
    const shown = this.grants.slice(-BARS_SHOWN)
    const top = drawBars(svg, shown.map((g) => ({ v: g.ms, cls: g.queued ? 'queued' : g.ms < ACCESS.limit ? 'ok' : 'over' })), ACCESS.limit, BARS_SHOWN)
    svg.setAttribute('aria-label', `PTT access time per press, last ${shown.length}, line at ${ACCESS.limit} ms, scale ${top} ms`)
    cap.append(el('span', '', 'PTT access time per press'), el('span', 'key limit', `${ACCESS.limit} ms`), el('span', 'key queued', 'queued'), el('span', 'top mono', `${top} ms`))
    this.graph.replaceChildren(cap, svg)
  }

  /** 회의 · 에코 영상 — 받는 영상 높이(px) · FPS, 해상도가 바뀐 때 세로 표시(받는 simulcast 층이 바뀐 때) */
  private videoTimeline(captioned = true): HTMLElement[] {
    const now = Date.now()
    // 받는 영상이 든 칸(에코는 받는 쪽 클라이언트의 칸) — 없으면 첫 칸
    const all = [...this.views.values()]
    const view = all.find((x) => x.samples.some((s) => s.recvH !== null)) ?? all[0]
    const samples = view?.samples ?? []
    const changes: number[] = []
    let prevH: number | null = null
    for (const s of samples) {
      if (s.recvH !== null && prevH !== null && s.recvH !== prevH) changes.push(s.t)
      if (s.recvH !== null) prevH = s.recvH
    }
    const fig = (title: string, unit: string, values: { t: number; v: number | null }[], markers: number[]): HTMLElement => {
      const f = el('div', 'chart')
      const cap = el('div', 'chart-cap')
      const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg')
      svg.setAttribute('role', 'img')
      const top = drawChart(svg, [{ label: title, cls: 'c1', values }], now, WINDOW_MS, markers)
      svg.setAttribute('aria-label', `${title}, last ${WINDOW_MS / 1000} s, scale ${top} ${unit}`)
      cap.append(el('span', '', title), el('span', 'top mono', `${top} ${unit}`))
      f.append(cap, svg)
      return f
    }
    // 에코에서는 말 표 밑에 붙는다 — 한 figure 에 figcaption 은 하나라 그때는 문단으로
    const cap = el(captioned ? 'figcaption' : 'p', 'video-cap', `Received video, last ${WINDOW_MS / 1000} s — marks show resolution (layer) changes: ${changes.length}`)
    return [cap,
      fig('Received height', 'px', samples.map((s) => ({ t: s.t, v: s.recvH })), changes),
      fig('FPS in', 'fps', samples.map((s) => ({ t: s.t, v: s.fpsIn })), changes)]
  }

  /** 기준 없는 지표 — 값만 */
  private renderOther(): void {
    const last = this.latest()
    const maxOf = (pick: (s: Sample) => number | null): number | null =>
      last.reduce<number | null>((m, s) => { const v = pick(s); return v === null ? m : Math.max(m ?? v, v) }, null)
    const sumOf = (pick: (s: Sample) => number | null): number | null =>
      last.reduce<number | null>((m, s) => { const v = pick(s); return v === null ? m : (m ?? 0) + v }, null)
    const rows: [string, string][] = [
      ['Connection quality', this.quality ? QUALITY[this.quality] : 'Not connected'],
      ['RTT', fmt(maxOf((s) => s.rttMs), 0, ' ms')],
      ['Jitter', fmt(maxOf((s) => s.jitterMs), 1, ' ms')],
      ['Jitter buffer', fmt(maxOf((s) => s.jbMs), 0, ' ms')],
      ['Concealment', fmt(maxOf((s) => s.concealPct), 1, ' %')],
      ['Bitrate out / in', `${fmt(sumOf((s) => s.sendKbps), 0)} / ${fmt(sumOf((s) => s.recvKbps), 0)} kbps`],
    ]
    if (this.kind !== 'echo' || this.hasVideo()) rows.push(['FPS out / in', `${fmt(maxOf((s) => s.fpsOut))} / ${fmt(maxOf((s) => s.fpsIn))}`])
    this.other.replaceChildren(...rows.flatMap(([k, v]) => [el('dt', '', k), el('dd', 'mono', v)]))
  }
}

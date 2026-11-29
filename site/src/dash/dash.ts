// author: kodeholic (powered by Claude)
// 접는 성능 계기판 — 모든 데모 공통. 값은 SDK 가 이미 주는 것만 쓴다:
//   · 서버별 발행 · 수신 · 망 지표 = client.diagnostics.on('stats')(SDK:RULE-DIAG-STATS)
//   · 연결 품질 등급 = client.session.quality · session 사건(SDK:RULE-DIAG-QUALITY — 여러 서버면 최악값)
//   · 누름 → 허가 ms = 발언권 상태(PttState) 바뀜 시각을 여기서 잰다
// 접힌 한 줄(등급 · RTT · 손실 · 누름→허가) / 펴면 서버별 수치와 최근 60초 선 그래프. 그래프 칸은 이 계기판이 받은 값을 쌓는다.
// 좁은 화면은 아래에서 올라오는 시트, 넓은 화면은 오른쪽 옆 패널(배치는 style.css 의 .dash).
import type { OxLensClient, Ptt, PttState, Quality } from '@oxlens/sdk'
import { el } from '../chrome'
import { drawChart, type Series } from './chart'
import { derive, parseStats, type Sample, type ServerRaw } from './stats'

const WINDOW_MS = 60_000
const KEEP_MS = WINDOW_MS + 5_000
const GRANTS_KEPT = 5
const OPEN_KEY = 'oxlens-demo.dash.open'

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

const fmt = (v: number | null, digits = 0, unit = ''): string => (v === null ? '—' : `${v.toFixed(digits)}${unit}`)

function readOpen(): boolean {
  try { return localStorage.getItem(OPEN_KEY) === '1' } catch { return false }
}

function writeOpen(open: boolean): void {
  try { localStorage.setItem(OPEN_KEY, open ? '1' : '0') } catch { /* 기억 못 해도 접힌 채로 정상 동작한다 */ }
}

export class Dash {
  private readonly root = el('aside', 'dash')
  private readonly bar = el('button', 'dash-bar')
  private readonly dot = el('span', 'q-dot')
  private readonly line = el('span', 'dash-line')
  private readonly body = el('div', 'dash-body')
  private readonly pttBox = el('section', 'dash-ptt')
  private readonly servers = el('div', 'dash-servers')
  private readonly note = el('p', 'dash-note muted')
  private readonly views = new Map<string, ServerView>()
  private readonly grants: Grant[] = []
  private readonly grantFns = new Set<(g: Grant) => void>()
  private quality: Quality | null = null
  /** PTT 를 쓰는 데모만 PTT grant latency 칸을 보인다(watchPtt 를 부른 동안) */
  private pttWatched = 0
  private open = readOpen()

  constructor(parent: HTMLElement = document.body) {
    this.bar.type = 'button'
    this.bar.setAttribute('aria-controls', 'dash-body')
    this.body.id = 'dash-body'
    const chev = el('span', 'chev')
    chev.setAttribute('aria-hidden', 'true')
    this.bar.append(this.dot, el('span', 'dash-title', 'Stats'), this.line, chev)
    this.body.append(this.pttBox, this.servers, this.note)
    this.root.append(this.bar, this.body)
    this.root.setAttribute('aria-label', 'Stats panel')
    parent.append(this.root)
    document.body.classList.add('has-dash')
    this.bar.addEventListener('click', () => this.setOpen(!this.open))
    document.addEventListener('keydown', (e) => { if (e.key === 'Escape' && this.open) this.setOpen(false) })
    this.setOpen(this.open)
    this.render()
  }

  /** client 의 stats · session 사건을 받는다 — 돌려준 함수로 뗀다 */
  attach(client: OxLensClient, intervalMs: number): () => void {
    this.note.textContent = `Client-side WebRTC getStats · every ${intervalMs / 1000} s · charts show the last ${WINDOW_MS / 1000} s`
    this.quality = client.session.state === 'active' ? client.session.quality : null
    const offs = [
      client.diagnostics.on('stats', (v) => this.onStats(v)),
      client.on('session', (s) => { this.quality = s.state === 'active' ? s.quality : null; this.render() }),
    ]
    return () => offs.forEach((off) => off())
  }

  /**
   * 누름 → 허가 — 쉬던 상태에서 요청이 움직인 첫 바뀜(마이크 준비 arming 또는 pending_request)부터 has_permission 까지.
   * 사이에 큐(queued)를 거쳤으면 차례 기다림이 섞이므로 따로 표시한다. 허가 없이 쉬는 상태로 돌아가면(거절 · 취소 · 준비 실패) 버린다.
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
        this.grants.unshift(g)
        this.grantFns.forEach((fn) => fn(g))
        this.grants.length = Math.min(this.grants.length, GRANTS_KEPT)
        since = null
        this.render()
        return
      }
      if (idle(s) && (requested || s.lastEnd === 'arm_failed')) since = null
    }
    this.pttWatched++
    this.render()
    const off = ptt.on('state', on)
    return () => { off(); this.pttWatched--; this.render() }
  }

  /** 누름 → 허가가 잴 때마다 받는다(데모 화면이 같은 값을 보인다) — 돌려준 함수로 뗀다 */
  onGrant(fn: (g: Grant) => void): () => void {
    this.grantFns.add(fn)
    return () => { this.grantFns.delete(fn) }
  }

  /** 방을 나가면 쌓은 값을 비운다 */
  reset(): void {
    this.views.clear()
    this.grants.length = 0
    this.quality = null
    this.render()
  }

  private setOpen(open: boolean): void {
    this.open = open
    this.root.dataset['open'] = open ? 'true' : 'false'
    this.bar.setAttribute('aria-expanded', String(open))
    this.bar.setAttribute('aria-label', open ? 'Collapse stats panel' : 'Expand stats panel')
    this.body.hidden = !open
    document.documentElement.classList.toggle('dash-open', open)
    writeOpen(open)
    if (open) this.render()
  }

  private onStats(v: unknown): void {
    const now = Date.now()
    const raw = parseStats(v)
    for (const server of [...this.views.keys()]) if (!raw.has(server)) this.views.delete(server)
    for (const [server, cur] of raw) {
      const view = this.views.get(server) ?? { prev: null, prevT: null, samples: [] }
      view.samples.push(derive(now, cur, view.prev, view.prevT))
      while (view.samples.length && (view.samples[0]?.t ?? now) < now - KEEP_MS) view.samples.shift()
      view.prev = cur
      view.prevT = now
      this.views.set(server, view)
    }
    this.render()
  }

  private latest(): Sample[] {
    return [...this.views.values()].flatMap((v) => (v.samples.length ? [v.samples[v.samples.length - 1] as Sample] : []))
  }

  private render(): void {
    const last = this.latest()
    const maxOf = (pick: (s: Sample) => number | null): number | null =>
      last.reduce<number | null>((m, s) => { const v = pick(s); return v === null ? m : Math.max(m ?? v, v) }, null)
    const q = this.quality
    this.dot.className = `q-dot ${q ?? 'none'}`
    const g = this.grants[0]
    this.line.textContent = [
      q ? QUALITY[q] : 'Not connected',
      `RTT ${fmt(maxOf((s) => s.rttMs), 0, 'ms')}`,
      `Loss ${fmt(maxOf((s) => s.lossPct), 1, '%')}`,
      ...(this.pttWatched > 0 ? [`PTT grant ${g ? `${fmt(g.ms, 0, 'ms')}${g.queued ? ' (queued)' : ''}` : '—'}`] : []),
    ].join(' · ')
    this.pttBox.hidden = this.pttWatched === 0
    if (!this.open) return
    this.renderPtt()
    this.renderServers()
  }

  private renderPtt(): void {
    const h = el('h3', '', 'PTT grant latency')
    const list = el('p', 'mono')
    list.textContent = this.grants.length
      ? this.grants.map((g) => `${g.ms.toFixed(0)} ms${g.queued ? ' (queued)' : ''}`).join('  ')
      : 'Recorded each time a PTT press is granted the floor'
    this.pttBox.replaceChildren(h, list)
  }

  private renderServers(): void {
    if (!this.views.size) {
      this.servers.replaceChildren(el('p', 'muted', 'Join a room to see per-server stats'))
      return
    }
    const now = Date.now()
    const boxes: HTMLElement[] = []
    for (const [server, view] of this.views) {
      const s = view.samples[view.samples.length - 1]
      if (!s) continue
      const box = el('section', 'dash-srv')
      box.append(el('h3', '', `SFU ${server}`))
      const kv = el('dl', 'kv')
      const row = (k: string, v: string): void => { kv.append(el('dt', '', k), el('dd', 'mono', v)) }
      row('RTT', fmt(s.rttMs, 0, ' ms'))
      row('Packet loss', fmt(s.lossPct, 1, ' %'))
      row('Bitrate out', fmt(s.sendKbps, 0, ' kbps'))
      row('Bitrate in', fmt(s.recvKbps, 0, ' kbps'))
      row('Available bandwidth', fmt(s.bweKbps, 0, ' kbps'))
      row('Jitter', fmt(s.jitterMs, 1, ' ms'))
      row('Jitter buffer', fmt(s.jbMs, 0, ' ms'))
      row('Concealment', fmt(s.concealPct, 1, ' %'))
      row('FPS out / in', `${fmt(s.fpsOut)} / ${fmt(s.fpsIn)}`)
      row('Simulcast layers', s.layers ?? '—')
      row('RTP streams out / in', `${s.pubCount} / ${s.subCount}`)
      row('NACK recv / sent', `${s.nackIn} / ${s.nackOut}`)
      row('PLI recv / sent', `${s.pliIn} / ${s.pliOut}`)
      box.append(kv)
      box.append(this.chart('RTT', 'ms', now, [{ label: 'RTT', cls: 'c1', values: view.samples.map((x) => ({ t: x.t, v: x.rttMs })) }]))
      box.append(this.chart('Bitrate', 'kbps', now, [
        { label: 'out', cls: 'c1', values: view.samples.map((x) => ({ t: x.t, v: x.sendKbps })) },
        { label: 'in', cls: 'c2', values: view.samples.map((x) => ({ t: x.t, v: x.recvKbps })) },
      ]))
      boxes.push(box)
    }
    this.servers.replaceChildren(...boxes)
  }

  private chart(title: string, unit: string, now: number, series: readonly Series[]): HTMLElement {
    const fig = el('figure', 'chart')
    const cap = el('figcaption')
    const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg')
    svg.setAttribute('role', 'img')
    const top = drawChart(svg, series, now, WINDOW_MS)
    svg.setAttribute('aria-label', `${title}, last ${WINDOW_MS / 1000} s, scale ${top} ${unit}`)
    cap.append(el('span', '', title))
    for (const s of series) {
      const k = el('span', `key ${s.cls}`, s.label)
      if (series.length > 1) cap.append(k)
    }
    cap.append(el('span', 'top mono', `${top} ${unit}`))
    fig.append(cap, svg)
    return fig
  }
}

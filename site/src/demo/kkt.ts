// author: kodeholic (powered by Claude)
// ④ 쿵쿵따 — 「낱말 + 쿵쿵따」 네 박자 끝말잇기(KBS 「공포의 쿵쿵따」 꼴 · context 202612/20261204a).
// · 차례 = 발언권(반이중). 토큰은 floor_request:false 로 나가고, 심판(앱 서버 쪽 kkt/referee)이 HOOK ctl 로 그 차례 사람 비트만 올린다.
//   이 페이지는 제 마디가 오면 스스로 누르고(마디 시작 0.4초 전 — 앞사람이 쥐고 있으면 큐에 선다 · 승계되면 hold 입력이라 곧바로 수락) 마디 끝에 놓는다.
// · 박자 시계 = 심판의 벽시계 — GET /kkt/time 으로 시각 차를 재고(왕복이 가장 짧은 판) 북소리는 각자 기기에서 WebAudio 로 친다. 말은 SFU 로 간다.
// · 판정은 심판이 한다 — 받아쓰기(AI 브리지 → kkt/ai ASR)한 낱말을 사전 · 끝말 · 글자 수로 본다. 화면은 심판 SSE(/kkt/events)의 상태를 그린다.
// · 지휘봉(짝대기)이 지금 차례인 사람의 방석을 가리킨다 — 마디가 바뀌면 다음 사람으로 돌고 4박 「따」에 툭 친다.
// 값은 SDK 공개 표면(room.ptt · room.permission · client.media)과 심판 HTTP 만 쓴다.
import type { PttState } from '@oxlens/sdk'
import { el } from '../chrome'
import './kkt.css'
import { mountDemo, Notice, type Joined } from './shell'

interface Seat { user: string; kind: 'human' | 'ai'; color: string; penalties: number; present: boolean }
interface Word { bar: number; user: string; ok: boolean; reason: string; word: string; heard: string }
interface RoundView { n: number; t0: number; barMs: number; intro: number; mode: '3' | '32'; order: string[]; words: Word[]; need: string[] }
interface Settings { tempo: 'slow' | 'normal' | 'fast'; mode: '3' | '32'; ai: boolean; level: 'easy' | 'normal' | 'hard' }
interface Fail { user: string; bar: number; reason: string; heard: string; word: string; need: string[]; at: number }
interface View {
  room: string; now: number; phase: 'lobby' | 'play' | 'result'; host: string | null; settings: Settings; ai: string | null; rounds: number
  seats: Seat[]; fail: Fail | null; nextRoundAt: number | null; round?: RoundView
}

const PRESS_LEAD_MS = 400
const RETRY_MS = 250
const ARC_DEG = 62
const REASON: Record<string, string> = {
  silent: 'No word in time',
  length: 'Wrong number of syllables',
  chain: "Didn't start with the last syllable",
  unknown: 'Not in the dictionary',
}
const TEMPO: Record<Settings['tempo'], string> = { slow: 'Slow · 70 BPM', normal: 'Normal · 80 BPM', fast: 'Fast · 95 BPM' }
const LEVEL: Record<Settings['level'], string> = { easy: 'Easy', normal: 'Normal', hard: 'Hard (traps)' }

/** 심판 벽시계 — 시각 차 = 왕복이 가장 짧은 판의 (서버 시각 − 왕복 가운데) */
class Clock {
  offset = 0
  rtt = Infinity
  async sync(n = 5): Promise<void> {
    let best = Infinity
    for (let i = 0; i < n; i++) {
      const a = Date.now()
      const r = await fetch('/kkt/time', { cache: 'no-store' }).then((x) => x.json() as Promise<{ now: number }>)
      const b = Date.now()
      if (b - a < best) { best = b - a; this.offset = r.now - (a + b) / 2 }
    }
    this.rtt = best
  }
  now(): number { return Date.now() + this.offset }
}

/** 북 — 각자 기기에서 친다(반이중이라 남의 소리로는 박자를 맞출 수 없다). 1 · 2박 딸깍 · 3박 쿵 쿵 · 4박 따 */
class Drum {
  ctx: AudioContext | null = null
  private done = new Set<string>()
  volume = 0.7

  unlock(): void {
    if (!this.ctx) this.ctx = new AudioContext()
    void this.ctx.resume()
  }

  /** server ms → AudioContext 시각 */
  private when(clock: Clock, ms: number): number {
    const c = this.ctx as AudioContext
    return c.currentTime + Math.max(0, (ms - clock.now()) / 1000)
  }

  schedule(clock: Clock, r: RoundView | undefined, live: boolean, lookMs = 250): void {
    if (!this.ctx || !r || !live) return
    const now = clock.now()
    const beat = r.barMs / 4
    const first = Math.max(0, Math.floor((now - r.t0) / r.barMs))
    for (let i = first; i <= first + 1; i++) {
      const s = r.t0 + i * r.barMs
      const hits: [number, 'tick' | 'kick' | 'snare' | 'crash'][] = i < r.intro
        ? (i === 0 ? [[0, 'kick'], [beat, 'kick'], [2 * beat, 'snare'], [3.5 * beat, 'tick']] : [[0, 'kick'], [beat, 'kick'], [2 * beat, 'crash']])
        : [[0, 'tick'], [beat, 'tick'], [2 * beat, 'kick'], [2.5 * beat, 'kick'], [3 * beat, 'snare']]
      for (const [off, kind] of hits) {
        const at = s + off
        const key = `${r.n}:${i}:${off}`
        if (at < now - 30 || at > now + lookMs || this.done.has(key)) continue
        this.done.add(key)
        this.hit(kind, this.when(clock, at))
      }
    }
    if (this.done.size > 400) this.done.clear()
  }

  hit(kind: 'tick' | 'kick' | 'snare' | 'crash' | 'buzz', t: number): void {
    const c = this.ctx
    if (!c) return
    const g = c.createGain()
    g.connect(c.destination)
    const v = this.volume
    if (kind === 'kick') {
      const o = c.createOscillator()
      o.frequency.setValueAtTime(140, t)
      o.frequency.exponentialRampToValueAtTime(45, t + 0.22)
      g.gain.setValueAtTime(0.9 * v, t)
      g.gain.exponentialRampToValueAtTime(0.001, t + 0.28)
      o.connect(g); o.start(t); o.stop(t + 0.3)
      return
    }
    if (kind === 'tick') {
      const o = c.createOscillator()
      o.type = 'square'
      o.frequency.setValueAtTime(1500, t)
      g.gain.setValueAtTime(0.08 * v, t)
      g.gain.exponentialRampToValueAtTime(0.001, t + 0.04)
      o.connect(g); o.start(t); o.stop(t + 0.05)
      return
    }
    if (kind === 'buzz') {
      const o = c.createOscillator()
      o.type = 'sawtooth'
      o.frequency.setValueAtTime(220, t)
      o.frequency.linearRampToValueAtTime(110, t + 0.6)
      g.gain.setValueAtTime(0.25 * v, t)
      g.gain.linearRampToValueAtTime(0.001, t + 0.65)
      o.connect(g); o.start(t); o.stop(t + 0.7)
      return
    }
    // snare · crash — 잡음
    const len = kind === 'crash' ? 0.6 : 0.18
    const buf = c.createBuffer(1, Math.ceil(c.sampleRate * len), c.sampleRate)
    const d = buf.getChannelData(0)
    for (let i = 0; i < d.length; i++) d[i] = (Math.random() * 2 - 1) * (1 - i / d.length)
    const src = c.createBufferSource()
    src.buffer = buf
    const f = c.createBiquadFilter()
    f.type = kind === 'crash' ? 'highpass' : 'bandpass'
    f.frequency.value = kind === 'crash' ? 5000 : 1800
    g.gain.setValueAtTime((kind === 'crash' ? 0.35 : 0.6) * v, t)
    g.gain.exponentialRampToValueAtTime(0.001, t + len)
    src.connect(f); f.connect(g); src.start(t)
  }
}

/** 마디 위치 — 구호(intro) 마디는 k < 0 */
function barOf(r: RoundView, now: number): { i: number; k: number; beat: number; start: number } {
  const i = Math.floor((now - r.t0) / r.barMs)
  const start = r.t0 + i * r.barMs
  return { i, k: i - r.intro, beat: Math.floor((now - start) / (r.barMs / 4)), start }
}

function kkt(j: Joined): () => void {
  const { client, room, userId, slot, ticket } = j
  if (!ticket.kkt) throw new Notice('The referee is not running on this server, so Kung-kung-tta is unavailable.')
  const tk = ticket.kkt.ticket
  const floor = room.ptt
  const clock = new Clock()
  const drum = new Drum()
  let view: View | null = null
  let lastPress = 0
  let lastRelease = 0
  let speaker: string | null = null
  let failShownAt = 0
  const offs: (() => void)[] = []
  // 실측(check:kkt) — 마디마다 누름 · 허가 · 놓음 시각(심판 벽시계)
  const marks: { bar: number; round: number; start: number; press?: number; granted?: number; release?: number }[] = []
  const markOf = (round: number, bar: number, start: number) => {
    let m = marks.find((x) => x.round === round && x.bar === bar)
    if (!m) { m = { round, bar, start }; marks.push(m); if (marks.length > 200) marks.shift() }
    return m
  }
  ;(window as unknown as { __kkt: unknown }).__kkt = { get view() { return view }, clock, marks, get speaker() { return speaker } }

  // ── 화면 ────────────────────────────────────────────────────────
  const root = el('section', 'kkt')
  const top = el('div', 'kkt-top')
  const roundLine = el('p', 'kkt-round mono', 'Waiting for players')
  const soundBtn = el('button', 'kkt-sound', 'Tap to enable sound')
  soundBtn.type = 'button'
  top.append(roundLine, soundBtn)

  const stage = el('div', 'kkt-stage')
  const seatsBox = el('div', 'kkt-seats')
  const stick = el('div', 'kkt-stick')
  stick.append(el('span', 'kkt-stick-tip'))
  const center = el('div', 'kkt-center')
  const chant = el('p', 'kkt-chant', '')
  const need = el('p', 'kkt-need', '')
  const beats = el('div', 'kkt-beats')
  const beatDots = [0, 1, 2, 3].map((b) => { const d = el('span', 'kkt-beat', b < 2 ? '•' : b === 2 ? '쿵쿵' : '따'); beats.append(d); return d })
  center.append(chant, need, beats)
  const overlay = el('div', 'kkt-out')
  overlay.hidden = true
  stage.append(seatsBox, stick, el('span', 'kkt-pivot'), overlay)

  const turn = el('p', 'kkt-turn', '')
  turn.setAttribute('aria-live', 'polite')
  const chain = el('ol', 'kkt-chain')
  const chainBox = el('div', 'kkt-chain-box')
  chainBox.append(chain)

  const lobby = el('div', 'kkt-lobby')
  const hostNote = el('p', 'muted', '')
  const tempoSel = el('select')
  for (const [v, t] of Object.entries(TEMPO)) { const o = el('option', '', t); o.value = v; tempoSel.append(o) }
  const modeSel = el('select')
  for (const [v, t] of [['3', '3-3-3 (three syllables)'], ['32', '3-2-3-2 (three, then two)']]) { const o = el('option', '', t); o.value = v; modeSel.append(o) }
  const aiBox = el('input')
  aiBox.type = 'checkbox'
  const levelSel = el('select')
  for (const [v, t] of Object.entries(LEVEL)) { const o = el('option', '', t); o.value = v; levelSel.append(o) }
  const field = (label: string, ctl: HTMLElement) => { const l = el('label', 'kkt-field'); l.append(el('span', '', label), ctl); return l }
  const aiLabel = el('label', 'kkt-field kkt-check')
  aiLabel.append(aiBox, el('span', '', 'AI player (synthesized voice)'))
  const startBtn = el('button', 'primary', 'Start')
  startBtn.type = 'button'
  const stopBtn = el('button', '', 'Stop game')
  stopBtn.type = 'button'
  const cmdErr = el('p', 'error')
  cmdErr.hidden = true
  lobby.append(hostNote, field('Tempo', tempoSel), field('Rule', modeSel), aiLabel, field('AI level', levelSel), startBtn, cmdErr)

  const how = el('details', 'kkt-how')
  how.append(el('summary', '', 'How to play'),
    el('p', '', 'Everyone chants "쿵쿵따~리 쿵쿵따!" and then takes turns in seat order. On your bar, say a Korean noun that starts with the last syllable of the previous word, then (optionally) "쿵쿵따" — the drum plays it for you on beats 3 and 4.'),
    el('p', '', 'Words must be three syllables (or alternate 3-2 in the 3-2-3-2 rule). The initial-sound rule is allowed once (리 → 이, 녀 → 여, 라 → 나). Repeating a word is allowed. You are out if you miss the beat, break the chain, use the wrong length, or say a word that is not in the dictionary.'),
    el('p', 'muted', 'Your turn is the floor: the referee (an app server using OxLENS hooks) raises your floor permission for your bar only, and listens through the AI bridge. Dictionary: Standard Korean Language Dictionary (National Institute of Korean Language). The AI player speaks with a synthesized voice (Supertonic 3).'))

  root.append(top, stage, center, turn, chainBox, lobby, stopBtn, how)
  slot.append(root)

  const cmd = async (c: 'start' | 'stop' | 'config', patch?: Partial<Settings>): Promise<void> => {
    cmdErr.hidden = true
    const r = await fetch('/kkt/cmd', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ room: ticket.roomId, user: userId, ticket: tk, cmd: c, ...(patch ? { patch } : {}) }) })
    if (!r.ok) {
      const b = await r.json().catch(() => ({})) as { error?: string }
      cmdErr.hidden = false
      cmdErr.textContent = b.error === 'players' ? 'Need at least two players — invite someone or turn on the AI player.' : b.error === 'host' ? 'Only the host can do that.' : `Couldn't ${c} — ${b.error ?? r.status}`
    }
  }
  const unlock = (): void => { drum.unlock(); void client.media.startAudio().catch(() => undefined); soundBtn.hidden = true }
  soundBtn.addEventListener('click', unlock)
  startBtn.addEventListener('click', () => { unlock(); void cmd('start') })
  stopBtn.addEventListener('click', () => void cmd('stop'))
  tempoSel.addEventListener('change', () => void cmd('config', { tempo: tempoSel.value as Settings['tempo'] }))
  modeSel.addEventListener('change', () => void cmd('config', { mode: modeSel.value as Settings['mode'] }))
  aiBox.addEventListener('change', () => void cmd('config', { ai: aiBox.checked }))
  levelSel.addEventListener('change', () => void cmd('config', { level: levelSel.value as Settings['level'] }))
  root.addEventListener('pointerdown', () => { if (!drum.ctx) unlock() }, { once: true })

  // ── 좌석 · 지휘봉 ───────────────────────────────────────────────
  const seatEls = new Map<string, HTMLElement>()
  const angleOf = new Map<string, number>()
  const drawSeats = (v: View): void => {
    const list = v.seats.filter((s) => s.present || v.phase !== 'lobby')
    // 로비는 경기 차례와 같게 — 사람(든 차례) 먼저 · AI 마지막(referee game.players)
    const order = v.round && v.phase !== 'lobby' ? v.round.order : [...list.filter((s) => s.kind === 'human'), ...list.filter((s) => s.kind === 'ai')].map((s) => s.user)
    const seats = order.map((u) => list.find((s) => s.user === u)).filter((s): s is Seat => Boolean(s))
    for (const s of list) if (!seats.includes(s)) seats.push(s)
    seatsBox.replaceChildren()
    seatEls.clear(); angleOf.clear()
    const n = seats.length
    seats.forEach((s, i) => {
      const a = n === 1 ? 0 : -ARC_DEG + (2 * ARC_DEG * i) / (n - 1)
      angleOf.set(s.user, a)
      const e = el('div', `kkt-seat kkt-${s.color}`)
      e.style.setProperty('--a', `${a}deg`)
      const cushion = el('div', 'kkt-cushion')
      cushion.append(el('strong', '', s.kind === 'ai' ? 'AI' : s.user))
      e.append(cushion, el('span', 'kkt-pen', s.penalties ? `✕${s.penalties}` : ''))
      if (s.user === userId) e.classList.add('me')
      if (!s.present) e.classList.add('gone')
      if (s.user === v.host) e.title = 'Host'
      seatEls.set(s.user, e)
      seatsBox.append(e)
    })
  }
  const pointAt = (user: string | null): void => {
    const a = user !== null ? angleOf.get(user) : undefined
    stick.style.setProperty('--a', `${a ?? 0}deg`)
    stick.classList.toggle('idle', a === undefined)
    stick.hidden = view?.phase === 'lobby'
    for (const [u, e] of seatEls) e.classList.toggle('turn', u === user)
  }

  const drawChain = (v: View): void => {
    const words = v.round?.words ?? []
    const colors = new Map(v.seats.map((s) => [s.user, s.color]))
    chain.replaceChildren(...words.map((w) => {
      const li = el('li', `kkt-tile kkt-${colors.get(w.user) ?? 'blue'}${w.ok ? '' : ' bad'}`)
      li.append(el('strong', '', w.word || '…'))
      if (w.reason === 'near') li.append(el('small', '', `heard ${w.heard}`))
      else if (!w.ok && w.heard) li.append(el('small', '', `heard ${w.heard}`))
      return li
    }))
    chainBox.scrollLeft = chainBox.scrollWidth
  }

  const drawLobby = (v: View): void => {
    const host = v.host === userId
    const playing = v.phase === 'play'
    lobby.hidden = playing
    stopBtn.hidden = !(host && v.phase !== 'lobby')
    for (const c of [tempoSel, modeSel, aiBox, levelSel, startBtn]) c.disabled = !host
    tempoSel.value = v.settings.tempo
    modeSel.value = v.settings.mode
    aiBox.checked = v.settings.ai
    levelSel.value = v.settings.level
    levelSel.closest('label')!.hidden = !v.settings.ai
    aiLabel.title = v.ai ? '' : 'The AI bridge has not joined yet'
    const n = v.seats.filter((s) => s.present).length
    hostNote.textContent = host ? `You are the host · ${n} in the room` : `Waiting for the host (${v.host ?? '—'}) to start · ${n} in the room`
    startBtn.textContent = v.phase === 'result' ? 'Restart from round 1' : 'Start'
  }

  const onView = (v: View): void => {
    const prevFail = view?.fail?.at
    view = v
    drawSeats(v)
    drawChain(v)
    drawLobby(v)
    if (v.fail && v.fail.at !== prevFail && v.phase === 'result') showOut(v)
    if (v.phase !== 'result') overlay.hidden = true
  }

  const showOut = (v: View): void => {
    const f = v.fail as Fail
    failShownAt = performance.now()
    overlay.hidden = false
    overlay.replaceChildren(el('strong', '', 'OUT!'), el('span', '', `${f.user === userId ? 'You' : f.user === v.ai ? 'AI' : f.user} — ${REASON[f.reason] ?? f.reason}`),
      ...(f.heard ? [el('small', '', `heard "${f.heard}"${f.need.length ? ` · needed ${f.need.join(' / ')}` : ''}`)] : f.need.length ? [el('small', '', `needed ${f.need.join(' / ')}`)] : []))
    seatEls.get(f.user)?.classList.add('splash')
    if (drum.ctx) drum.hit('buzz', drum.ctx.currentTime + 0.02)
  }

  // ── 차례 — 제 마디에 누르고 마디 끝에 놓는다 ─────────────────────
  const myWindow = (v: View, now: number): { k: number; start: number; end: number } | null => {
    const r = v.round
    if (!r || v.phase !== 'play') return null
    const n = r.order.length
    const cur = Math.floor((now - r.t0) / r.barMs) - r.intro
    for (const k of [cur, cur + 1]) {
      if (k < 0 || r.order[k % n] !== userId) continue
      const start = r.t0 + (r.intro + k) * r.barMs
      const end = start + r.barMs
      if (now >= start - PRESS_LEAD_MS && now < end) return { k, start, end }
    }
    return null
  }
  const steer = (): void => {
    const v = view
    const now = clock.now()
    const w = v ? myWindow(v, now) : null
    const s: PttState = floor.state
    const holding = s.phase === 'has_permission' || s.phase === 'queued' || s.phase === 'pending_request'
    if (w && v?.round) {
      const m = markOf(v.round.n, w.k, w.start)
      if (s.acceptPending && now - lastPress > RETRY_MS) { lastPress = now; void floor.press({ source: 'app' }).catch(() => undefined); return }
      if (!holding && !s.arming && (s.phase === 'no_permission' || s.phase === 'off') && room.permission.floorRequest && now - lastPress > RETRY_MS) {
        lastPress = now
        m.press ??= now
        void floor.press({ source: 'app' }).catch(() => undefined)
      }
    } else if (holding && now - lastRelease > RETRY_MS) {
      lastRelease = now
      const last = marks[marks.length - 1]
      if (last && last.release === undefined) last.release = now
      void floor.release().catch(() => undefined)
    }
  }

  // ── 매 프레임 — 지휘봉 · 박 · 안내 ──────────────────────────────
  let raf = 0
  const frame = (): void => {
    raf = requestAnimationFrame(frame)
    const v = view
    const now = clock.now()
    const r = v?.round
    drum.schedule(clock, r, v?.phase === 'play')
    if (!v || !r || v.phase !== 'play') {
      pointAt(v?.phase === 'result' ? v.fail?.user ?? null : null)
      beatDots.forEach((d) => d.classList.remove('on'))
      chant.textContent = v?.phase === 'result' && v.nextRoundAt ? `Next round in ${Math.max(0, Math.ceil((v.nextRoundAt - now) / 1000))}` : ''
      need.textContent = ''
      turn.textContent = ''
      turn.classList.remove('mine')
      roundLine.textContent = v ? `${v.phase === 'lobby' ? 'Lobby' : `Round ${v.rounds}`} · ${TEMPO[v.settings.tempo]} · ${v.settings.mode === '3' ? '3-3-3' : '3-2-3-2'}` : 'Connecting to the referee…'
      if (v?.phase === 'result' && performance.now() - failShownAt > 4500) overlay.hidden = true
      return
    }
    const b = barOf(r, now)
    roundLine.textContent = `Round ${r.n} · ${TEMPO[v.settings.tempo]} · ${r.mode === '3' ? '3-3-3' : '3-2-3-2'}`
    beatDots.forEach((d, i) => d.classList.toggle('on', b.i >= 0 && i === b.beat))
    if (b.i < 0) {
      chant.textContent = 'Get ready…'
      need.textContent = ''
      pointAt(null)
      return
    }
    if (b.k < 0) {
      chant.textContent = b.k === -2 ? '쿵쿵따~리' : '쿵쿵따!'
      need.textContent = ''
      stick.style.setProperty('--a', `${b.beat % 2 ? 25 : -25}deg`)
      stick.classList.remove('idle')
      return
    }
    const n = r.order.length
    const who = r.order[b.k % n] as string
    pointAt(who)
    stick.classList.toggle('tap', b.beat === 3)
    const len = r.mode === '3' || b.k % 2 === 0 ? 3 : 2
    const judgedUpTo = r.words.length
    const needTxt = b.k === 0 ? 'any word' : judgedUpTo >= b.k && r.need.length ? `starts with ${r.need.join(' / ')}` : 'listen…'
    chant.textContent = b.beat >= 2 ? (b.beat === 2 ? '쿵 쿵' : '따!') : ''
    need.textContent = `${len} syllables · ${needTxt}`
    turn.textContent = who === userId ? `Your turn — ${needTxt === 'listen…' ? 'say your word' : needTxt}!` : `${who === v.ai ? 'AI' : who}'s turn`
    turn.classList.toggle('mine', who === userId)
  }
  raf = requestAnimationFrame(frame)
  const steerTimer = setInterval(steer, 20)
  offs.push(() => { cancelAnimationFrame(raf); clearInterval(steerTimer) })

  // ── 발언권 사건 → 실측 · 말하는 사람 고리 ─────────────────────────
  offs.push(floor.on('granted', () => {
    const v = view
    const w = v ? myWindow(v, clock.now()) : null
    if (w && v?.round) markOf(v.round.n, w.k, w.start).granted = clock.now()
  }))
  offs.push(floor.on('speaker', (e) => {
    speaker = e.userId
    for (const [u, s] of seatEls) s.classList.toggle('talking', u === speaker)
  }))

  // ── 심판 ────────────────────────────────────────────────────────
  let es: EventSource | null = null
  void (async () => {
    // 반이중 마이크를 미리 발행해 두고 식히지 않는다 — 첫 마디부터 첫 음절이 잘리지 않게
    await floor.enable().catch(() => undefined)
    floor.keepWarm(Infinity)
    await clock.sync()
    const q = new URLSearchParams({ room: ticket.roomId, user: userId, ticket: tk })
    es = new EventSource(`/kkt/events?${q}`)
    es.onmessage = (m) => {
      const v = JSON.parse(m.data as string) as View & { type: string }
      if (v.type === 'state') onView(v)
    }
  })()
  const resync = setInterval(() => void clock.sync(3).catch(() => undefined), 30_000)
  offs.push(() => { clearInterval(resync); es?.close() })

  return () => { offs.forEach((f) => f()); void floor.release().catch(() => undefined); void drum.ctx?.close() }
}

mountDemo('kkt', { dash: 'ptt', onJoined: kkt, client: { micColdAfterMs: Number.POSITIVE_INFINITY, pttTailMs: 0 } })

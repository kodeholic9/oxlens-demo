// author: kodeholic (powered by Claude)
// ④ AI 대화 — 탭하고 말하고 다시 탭하면, 방에 든 AI 가 발언권을 잡고 한국어로 답한다(context 202612/20261205a).
// AI 는 대화 서비스(talk/agent)가 이 방에 띄우는 에이전트 브리지(oxbridge-ai · participant_type 2)다 — 코어 수정 없이 브리지 이음매만 쓴다.
// 브리지는 이 페이지가 대화 서비스 SSE(`/talk/events` · 앱 서버가 중계)를 여는 동안 산다. 대화는 한 방씩이라 다른 방이 쓰는 중이면 줄을 선다(busy · 순번).
// 화면: PTT 버튼(탭으로 켜고 끔 · 에코와 같은 toggle 입력) · 상태 · 주고받은 글 줄(들은 말 · AI 답) · 지연(허가까지 · 말 끝 → AI 첫 음성 도착 · 서버 몫 ASR · LLM 첫 문장 · TTS 첫 조각).
//   · 말 끝 → AI 첫 음성 = 멈춤을 탭한 때부터 받는 트랙에 AI 소리 첫 패킷이 든 때까지(받는 트랙 getStats 20ms · echo.ts 와 같은 방법 — 에코 페이지는 고치지 않고 여기 따로 둔다)
// 값은 SDK 공개 표면만 쓴다(room.ptt · participants · RemoteTrack.getStats).
import { OxLensError, type RemoteTrack } from '@oxlens/sdk'
import { el } from '../chrome'
import { mountDemo, type Joined } from './shell'
import { bindTap } from './tap'
import './talk.css'

const RETURN_POLL_MS = 20
const RETURN_GIVE_UP_MS = 20_000
/** 생각 중이 이만큼 이어지면(대화 서비스 알림이 끊김) 버튼을 다시 연다 */
const THINK_GIVE_UP_MS = 25_000

type Svc = 'connecting' | 'busy' | 'starting' | 'ready' | 'listening' | 'thinking' | 'speaking' | 'unavailable' | 'idle'
type View = 'preparing' | 'waiting' | 'busy' | 'idle' | 'requesting' | 'talking' | 'thinking' | 'speaking' | 'blocked' | 'unavailable'

const LABEL: Record<View, string> = {
  preparing: 'Preparing microphone',
  waiting: 'Waiting for the AI to join',
  busy: 'The AI is talking with someone else',
  idle: 'Your turn',
  requesting: 'Requesting floor',
  talking: 'Talking',
  thinking: 'AI is thinking',
  speaking: 'AI is speaking',
  blocked: 'Microphone unavailable',
  unavailable: 'AI unavailable',
}

const BUTTON: Record<View, string> = {
  preparing: 'Preparing',
  waiting: 'Please wait',
  busy: 'Please wait',
  idle: 'Tap to talk',
  requesting: 'Tap to cancel',
  talking: 'Tap to stop',
  thinking: 'Thinking',
  speaking: 'Listening',
  blocked: 'Mic off',
  unavailable: 'Unavailable',
}

interface Line {
  readonly who: 'you' | 'ai'
  readonly key: string
  text: string
  note?: string
  cancelled?: boolean
}

interface Timing {
  readonly asr_ms: number | null
  readonly llm_first_sentence_ms: number | null
  readonly tts_first_ms: number | null
  readonly first_audio_ms: number | null
}

interface SvcEvent {
  readonly type: string
  readonly state?: Svc
  readonly position?: number
  readonly turn?: number
  readonly reply?: string
  readonly user?: string
  readonly text?: string
  readonly why?: string
  readonly cancelled?: boolean
  readonly error?: string | null
  readonly timing?: Timing
}

/** 시험 · 실측용(scripts/check-talk.mjs) */
interface Probe {
  svc: Svc
  view: View
  lines: Line[]
  turns: { grantMs: number | null; firstVoiceMs: number | null; timing: Timing | null }[]
}

declare global {
  interface Window { __talk?: Probe }
}

async function packets(t: RemoteTrack): Promise<{ n: number; lastAt: number | null }> {
  let n = 0
  let lastAt: number | null = null
  ;(await t.getStats()).forEach((s: { type?: string; kind?: string; packetsReceived?: number; lastPacketReceivedTimestamp?: number }) => {
    if (s.type !== 'inbound-rtp' || s.kind !== 'audio') return
    n += s.packetsReceived ?? 0
    if (typeof s.lastPacketReceivedTimestamp === 'number') lastAt = Math.max(lastAt ?? 0, s.lastPacketReceivedTimestamp)
  })
  return { n, lastAt }
}

const ms = (v: number | null | undefined): string => (typeof v === 'number' ? `${Math.round(v)} ms` : '—')

function talk(j: Joined): () => void {
  const { client, room, userId, slot, dash, ticket } = j
  const ptt = room.ptt
  ptt.input = 'toggle'

  const box = el('section', 'echo talk')
  const state = el('p', 'echo-state', LABEL.preparing)
  state.setAttribute('aria-live', 'polite')
  const btn = el('button', 'ptt-big', BUTTON.preparing)
  btn.type = 'button'
  btn.disabled = true
  const sound = el('p', 'echo-sound')
  sound.hidden = true
  sound.textContent = 'Sound is off. Tap the screen once to turn it on.'
  const chat = el('ol', 'talk-lines')
  chat.setAttribute('aria-live', 'polite')
  const empty = el('p', 'muted talk-empty', 'Say hello in Korean — for example 「안녕하세요, 오늘 뭐 하세요?」')
  const figs = el('dl', 'echo-figs')
  const grantV = el('dd', 'mono', '—')
  const voiceV = el('dd', 'mono', '—')
  const asrV = el('dd', 'mono', '—')
  const llmV = el('dd', 'mono', '—')
  const ttsV = el('dd', 'mono', '—')
  figs.append(el('dt', '', 'Floor grant'), grantV, el('dt', '', 'Stop → first AI audio'), voiceV,
    el('dt', '', 'Speech recognition'), asrV, el('dt', '', 'LLM first sentence'), llmV, el('dt', '', 'TTS first chunk'), ttsV)
  const note = el('p', 'muted echo-note', 'Stop → first AI audio is measured on this page, from tapping stop to the first packet of the AI voice. The other three are server-side, counted from the end of your turn.')
  const disclose = el('p', 'muted talk-disclose', 'Korean conversation. The AI voice is synthesized (Supertonic 3). What you say is transcribed on this demo server and the text goes to its log (local test builds also keep the audio).')
  const err = el('p', 'error')
  err.hidden = true
  box.append(state, btn, sound, chat, empty, figs, note, disclose, err)
  slot.append(box)

  const probe: Probe = { svc: 'connecting', view: 'preparing', lines: [], turns: [] }
  window.__talk = probe
  let svc: Svc = 'connecting'
  let queuePos = 0
  let view: View = 'preparing'
  let ready = false
  let speaker: string | null = null
  let latched = false
  let watch = 0
  let grantMs: number | null = null
  let thinkTimer: ReturnType<typeof setTimeout> | null = null
  const lines = new Map<string, { line: Line; li: HTMLLIElement }>()
  const offs: (() => void)[] = []

  const aiHere = (list: readonly { participantType: string }[]): boolean => list.some((p) => p.participantType === 'bot')
  let ai = aiHere(room.participants)

  const draw = (): void => {
    const s = ptt.state
    if (!ready) view = view === 'blocked' ? 'blocked' : 'preparing'
    else if (svc === 'unavailable') view = 'unavailable'
    else if (svc === 'busy') view = 'busy'
    else if (!ai || svc === 'connecting' || svc === 'starting') view = 'waiting'
    else if (speaker && speaker !== userId) view = 'speaking'
    else if (s.phase === 'has_permission') view = 'talking'
    else if (s.arming || s.phase === 'pending_request' || s.phase === 'queued') view = 'requesting'
    else if (svc === 'thinking') view = 'thinking'
    else view = 'idle'
    state.textContent = view === 'busy' && queuePos > 0 ? `${LABEL.busy} · you are #${queuePos} in line` : LABEL[view]
    state.dataset['view'] = view
    btn.dataset['view'] = view
    btn.textContent = view === 'talking' && !latched ? 'Finishing' : view === 'requesting' && s.acceptPending ? 'Tap to talk' : BUTTON[view]
    btn.disabled = !['idle', 'requesting', 'talking'].includes(view)
    btn.setAttribute('aria-pressed', String(latched))
    probe.view = view
  }
  const fail = (text: string | null): void => { err.hidden = text === null; err.textContent = text ?? '' }

  const put = (key: string, who: Line['who'], text: string, extra: Partial<Line> = {}): void => {
    let e = lines.get(key)
    if (!e) {
      const line: Line = { who, key, text }
      const li = el('li', `talk-line ${who}`)
      e = { line, li }
      lines.set(key, e)
      probe.lines.push(line)
      chat.append(li)
      empty.hidden = true
    }
    Object.assign(e.line, { text }, extra)
    const l = e.line
    e.li.replaceChildren(el('span', 'talk-who', who === 'you' ? 'You' : 'AI'), el('span', 'talk-text', l.text || '…'),
      ...(l.note ? [el('small', 'muted', l.note)] : []))
    e.li.classList.toggle('cancelled', Boolean(l.cancelled))
    e.li.scrollIntoView({ block: 'nearest' })
  }

  const thinking = (on: boolean): void => {
    if (thinkTimer) clearTimeout(thinkTimer)
    thinkTimer = on ? setTimeout(() => { if (svc === 'thinking') { svc = 'ready'; draw() } }, THINK_GIVE_UP_MS) : null
  }

  /** 멈춤을 탭한 때부터 AI 소리 첫 패킷까지 — 다시 탭하면 그 판은 버린다 */
  const watchVoice = async (t0: number, turn: Probe['turns'][number]): Promise<void> => {
    const my = ++watch
    const t = room.tracks.find((x) => x.type === 'slot' && x.kind === 'audio')
    if (!t) return
    const base = await packets(t).catch(() => null)
    if (base === null) return
    voiceV.textContent = 'Measuring…'
    while (my === watch && performance.now() - t0 < RETURN_GIVE_UP_MS) {
      await new Promise((r) => setTimeout(r, RETURN_POLL_MS))
      const seenAt = performance.now()
      const n = await packets(t).catch(() => base)
      if (my !== watch) return
      if (n.n > base.n && speaker && speaker !== userId) {
        const at = n.lastAt !== null && n.lastAt - performance.timeOrigin >= t0 ? n.lastAt - performance.timeOrigin : seenAt
        turn.firstVoiceMs = Math.round(at - t0)
        voiceV.textContent = ms(turn.firstVoiceMs)
        return
      }
      if (n.n > base.n) base.n = n.n
    }
    if (my === watch) voiceV.textContent = '—'
  }

  const press = (): void => { ptt.press({ source: 'user' }).catch((e: unknown) => { if (e instanceof OxLensError) fail(`Couldn't start talking — ${e.name}`) }) }
  const tap = (): void => {
    void client.media.startAudio().catch(() => undefined)
    if (btn.disabled) return
    const s = ptt.state
    if (s.phase === 'queued' && s.acceptPending) { latched = true; press(); draw(); return }
    if (latched) { stop(); return }
    latched = true
    if (s.phase === 'has_permission') { press(); draw(); return }
    watch++
    grantMs = null
    fail(null)
    press()
    draw()
  }
  const stop = (): void => {
    latched = false
    const talked = ptt.state.phase === 'has_permission'
    const liftedAt = performance.now()
    draw()
    void ptt.release().catch(() => undefined).then(() => {
      if (!talked || latched) return
      const turn = { grantMs, firstVoiceMs: null, timing: null }
      probe.turns.push(turn)
      void watchVoice(liftedAt, turn)
    })
  }

  // 대화 서비스 알림 — 페이지가 여는 동안 AI 가 이 방에 있다
  const q = new URLSearchParams({ room: room.id, user: userId, ticket: ticket.talk?.ticket ?? '' })
  const es = new EventSource(`/talk/events?${q}`)
  es.onmessage = (m: MessageEvent<string>) => {
    let ev: SvcEvent
    try { ev = JSON.parse(m.data) as SvcEvent } catch { return }
    if (ev.type === 'state' && ev.state) {
      svc = ev.state
      queuePos = ev.position ?? 0
      thinking(svc === 'thinking')
    } else if (ev.type === 'heard') {
      put(`h${ev.turn}`, 'you', ev.text ?? '', ev.user && ev.user !== userId ? { note: ev.user } : {})
    } else if (ev.type === 'reply' && ev.reply) {
      put(ev.reply, 'ai', ev.text ?? '')
    } else if (ev.type === 'reply_done' && ev.reply) {
      put(ev.reply, 'ai', ev.text || (ev.error ? "Sorry, I couldn't answer that." : ''), { cancelled: Boolean(ev.cancelled), ...(ev.error ? { note: 'error' } : ev.cancelled ? { note: 'cut off' } : {}) })
      const tm = ev.timing ?? null
      asrV.textContent = ms(tm?.asr_ms); llmV.textContent = ms(tm?.llm_first_sentence_ms); ttsV.textContent = ms(tm?.tts_first_ms)
      const last = probe.turns[probe.turns.length - 1]
      if (last && !last.timing) last.timing = tm
    } else if (ev.type === 'skip') {
      if (ev.why === 'silent' || ev.why === 'empty') fail("The AI didn't hear anything. Tap, speak, then tap again.")
    }
    probe.svc = svc
    draw()
  }
  es.onerror = () => { if (es.readyState === EventSource.CLOSED) { svc = 'unavailable'; draw() } }
  offs.push(() => es.close())

  offs.push(bindTap(btn, tap))
  const wake = (): void => { void client.media.startAudio().catch(() => undefined) }
  document.addEventListener('pointerdown', wake)
  offs.push(() => document.removeEventListener('pointerdown', wake))
  offs.push(ptt.on('state', () => draw()))
  offs.push(ptt.on('speaker', (e) => { speaker = e.userId; draw() }))
  offs.push(ptt.on('denied', () => fail("You can't talk right now. Tap again in a moment.")))
  offs.push(room.on('participants', (list) => {
    const here = aiHere(list)
    if (ai && !here && latched) { latched = false; void ptt.release().catch(() => undefined) }
    ai = here
    draw()
  }))
  offs.push(client.on('audioPlayback', (ok) => { sound.hidden = ok }))
  offs.push(dash.onGrant((g) => { grantMs = g.queued ? null : Math.round(g.ms); grantV.textContent = `${g.ms.toFixed(0)} ms${g.queued ? ' (includes queue wait)' : ''}` }))

  ptt.enable(j.capture ? { capture: j.capture } : undefined)
    .then(() => { ready = true; draw() })
    .catch((e: unknown) => {
      view = 'blocked'
      draw()
      fail(e instanceof OxLensError && e.category === 'device'
        ? "Can't use the microphone. Allow microphone access for this site in your browser, then join again."
        : `Couldn't prepare the microphone — ${e instanceof OxLensError ? e.name : String(e)}`)
    })
  draw()

  return () => {
    watch++
    thinking(false)
    offs.forEach((off) => off())
    delete window.__talk
  }
}

/** 말끝 보냄 — 대화 페이지 기본 150 ms(A/B AB3: SDK 기본 300 보다 첫 음성 약 0.15~0.3초 빠르고, 말 끝나는 순간 멈춰도 끝 음절 16/16 남음) · `?tail=<ms>`(0~1000)로 바꿔 견준다 */
const TAIL_DEFAULT = 150
const TAIL = ((): number | null => {
  const raw = new URLSearchParams(location.search).get('tail')
  const v = raw === null ? NaN : Number(raw)
  return Number.isInteger(v) && v >= 0 && v <= 1000 ? v : null
})()

mountDemo('talk', { onJoined: talk, dash: 'ptt', client: { pttTailMs: TAIL ?? TAIL_DEFAULT } })

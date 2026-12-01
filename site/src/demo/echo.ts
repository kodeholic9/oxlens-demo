// author: kodeholic (powered by Claude)
// ③ 음성 에코 — 누르고 말하고 놓으면, 에코 봇이 받아 둔 말을 발언권을 잡고 그대로 돌려준다. 방은 앱 서버가 봇 방(`bot:"echo"`)으로 짓고 봇은 hub 의 봇 유닛이 스스로 들인다(연:RULE-ROOM-BOT-ROOM).
// 봇이 들기 전의 말은 되돌아오지 않는다 — 명단에 봇(participantType 'bot')이 보이면 말하기를 켠다.
// 「카메라 켜기」를 누르면 영상 갈래(./vecho.ts)가 붙는다 — 내 카메라 · SFU 를 거쳐 돌아온 영상을 좌우로, 층 상태 표 · 층 고르기를 PTT 아래로. 처음은 카메라 권한을 묻지 않는다.
// 화면: PTT 버튼(누르는 동안 말하기) · 지금 상태(듣는 중 · 말하는 중 · 되돌려 주는 중) · 지연 둘(context 202611/20261129a §5 ③ E-a):
//   · 말하기 허가까지 = 계기판의 PTT grant latency 와 같은 값(Dash.onGrant)
//   · 목소리가 돌아오기까지 = 허가를 쥔 채 손을 뗀 때부터 돌아온 소리의 첫 패킷 도착까지 — 받는 트랙 getStats 를 20ms 마다 보고, 패킷 수가 처음 는 보고의
//     `lastPacketReceivedTimestamp`(그 묶음의 마지막 패킷 도착 시각 · 페이지와 같은 시계)를 쓴다. 크로뮴은 수가 묶음으로 늘어(약 50ms 간격) 묶음 안 첫 패킷보다
//     최대 그 묶음 길이만큼 크게 나온다. 그 필드가 없으면 처음 는 것을 본 시각.
// 말할 때마다 계기판에 한 줄(dash.addTurn): 보낸 음성 프레임과 돌아온 되울림 프레임을 내용으로 맞대어 말 앞 · 말 끝 손실을 낸다(../dash/clip.ts · 기준 3GPP TS 22.179 R-6.15.3.2-016 · -017 0 ms).
//   보낸 창 = 누른 때 ~ 실제로 놓은 때 + 500ms · 돌아온 창 = 손을 뗀 때 ~ 되울림이 끝난 때 + 1s(check:echo 와 같은 창).
// 값은 SDK 공개 표면만 쓴다(room.ptt 의 state · speaker 사건 · RemoteTrack.getStats). 프레임은 이 페이지가 건 통과 변환(../diag/probe.ts)으로 읽는다.
import { OxLensError, type PttState, type RemoteTrack } from '@oxlens/sdk'
import { el } from '../chrome'
import { measureClip } from '../dash/clip'
import { audioFrames, framing } from '../diag/probe'
import { mountDemo, type Joined } from './shell'
import { EchoCamera, videoEcho } from './vecho'

const RETURN_POLL_MS = 20
const RETURN_GIVE_UP_MS = 15_000
/** 되울림이 끝난 뒤 늦게 닿는 프레임을 기다리는 시간 */
const SETTLE_MS = 1000
/** 놓은 뒤 이만큼 되울림이 안 오면 그 판은 버린다(봇이 들은 것이 없다) */
const TURN_GIVE_UP_MS = 20_000
const abs = (): number => performance.timeOrigin + performance.now()

interface PendingTurn {
  readonly pressAt: number
  readonly liftAt: number
  /** 실제로 놓은 때 — SDK 가 말끝(pttTailMs)을 보낸 뒤 release() 가 풀린 때 */
  readonly releaseAt: number
  readonly accessMs: number | null
  echoing: boolean
  readonly expire: ReturnType<typeof setTimeout>
}

type View = 'preparing' | 'waiting' | 'idle' | 'requesting' | 'talking' | 'echoing' | 'blocked'

const LABEL: Record<View, string> = {
  preparing: 'Preparing microphone',
  waiting: 'Waiting for the echo bot',
  idle: 'Listening',
  requesting: 'Requesting floor',
  talking: 'Talking',
  echoing: 'Playing back',
  blocked: 'Microphone unavailable',
}

const BUTTON: Record<View, string> = {
  preparing: 'Preparing',
  waiting: 'Please wait',
  idle: 'Hold to talk',
  requesting: 'Hold to talk',
  talking: 'Talking',
  echoing: 'Listening',
  blocked: 'Mic off',
}

interface Inbound {
  readonly packets: number
  /** 마지막 패킷 도착 시각(performance.timeOrigin 기준 ms) */
  readonly lastAt: number | null
}

async function inbound(t: RemoteTrack): Promise<Inbound> {
  let packets = 0
  let lastAt: number | null = null
  ;(await t.getStats()).forEach((s: { type?: string; kind?: string; packetsReceived?: number; lastPacketReceivedTimestamp?: number }) => {
    if (s.type !== 'inbound-rtp' || s.kind !== 'audio') return
    packets += s.packetsReceived ?? 0
    if (typeof s.lastPacketReceivedTimestamp === 'number') lastAt = Math.max(lastAt ?? 0, s.lastPacketReceivedTimestamp)
  })
  return { packets, lastAt }
}

function slotAudio(j: Joined): RemoteTrack | undefined {
  return j.room.tracks.find((t) => t.type === 'slot' && t.kind === 'audio')
}

function echo(j: Joined): () => void {
  const { client, room, userId, slot, dash } = j
  const ptt = room.ptt
  ptt.input = 'hold'

  const box = el('section', 'echo')
  const state = el('p', 'echo-state', LABEL.preparing)
  state.setAttribute('aria-live', 'polite')
  const hint = el('p', 'muted echo-hint', 'Hold the button while you talk. Let go, and the bot plays back exactly what it heard.')
  const btn = el('button', 'ptt-big', BUTTON.preparing)
  btn.type = 'button'
  btn.disabled = true
  const sound = el('p', 'echo-sound')
  sound.hidden = true
  sound.textContent = 'Sound is off. Tap the screen once to turn it on.'
  const figs = el('dl', 'echo-figs')
  const grantV = el('dd', 'mono', '—')
  const returnV = el('dd', 'mono', '—')
  figs.append(el('dt', '', 'Floor grant'), grantV, el('dt', '', 'Echo return'), returnV)
  const note = el('p', 'muted echo-note', 'Echo return is the time from releasing the button to the first packet of the returned audio.')
  const err = el('p', 'error')
  err.hidden = true
  box.append(state, btn, sound, figs, note, hint, err)
  // 영상 갈래 — 꺼져 있으면 두 칸이 비어 음성 에코 화면 그대로다. 켜면 두 영상은 PTT 위, 층 표는 아래
  const vTop = el('div', 'echo-video top')
  const vBelow = el('div', 'echo-video below')
  const camRow = el('div', 'echo-cam')
  const camBtn = el('button', '', 'Turn on camera')
  camBtn.type = 'button'
  camBtn.setAttribute('aria-pressed', 'false')
  const camNote = el('p', 'muted echo-cam-note', 'Turn it on to watch your camera video return through the SFU, next to its simulcast layers.')
  camRow.append(camBtn, camNote)
  slot.append(vTop, box, camRow, vBelow)
  // 카메라는 페이지 동안 발행 하나 — 처음 켤 때 발행하고 끄고 켜기는 setMuted(./vecho.ts EchoCamera)
  const camera = new EchoCamera(client)
  let video: (() => Promise<void>) | null = null
  let camBusy = false
  const drawCam = (): void => {
    camBtn.textContent = video ? 'Turn off camera' : 'Turn on camera'
    camBtn.setAttribute('aria-pressed', String(video !== null))
    camBtn.disabled = camBusy
    camNote.hidden = video !== null
  }

  let view: View = 'preparing'
  let ready = false
  let speaker: string | null = null
  let holding = false
  let watch = 0
  // 이번 판 — 누른 때 · 마지막 접근 시간 · 놓은 뒤 되울림을 기다리는 판
  let pressAt: number | null = null
  let accessMs: number | null = null
  let pending: PendingTurn | null = null
  const timers = new Set<ReturnType<typeof setTimeout>>()
  const settle = (t: PendingTurn, endAt: number): void => {
    clearTimeout(t.expire)
    const h = setTimeout(() => {
      timers.delete(h)
      if (!framing('tx') || !framing('rx')) { dash.addTurn({ accessMs: t.accessMs, clip: null, why: 'no-frames' }); return }
      const clip = measureClip(audioFrames('tx', t.pressAt, t.releaseAt + 500), audioFrames('rx', t.liftAt, endAt + SETTLE_MS))
      dash.addTurn(clip ? { accessMs: t.accessMs, clip } : { accessMs: t.accessMs, clip: null, why: 'unmatched' })
    }, SETTLE_MS)
    timers.add(h)
  }
  const botIn = (list: readonly { participantType: string }[]): boolean => list.some((p) => p.participantType === 'bot')
  let botHere = botIn(room.participants)
  const offs: (() => void)[] = []

  const draw = (): void => {
    const s = ptt.state
    if (!ready) view = view === 'blocked' ? 'blocked' : 'preparing'
    else if (!botHere) view = 'waiting'
    else if (speaker && speaker !== userId) view = 'echoing'
    else if (s.phase === 'has_permission') view = 'talking'
    else if (s.arming || s.phase === 'pending_request' || s.phase === 'queued') view = 'requesting'
    else view = 'idle'
    state.textContent = LABEL[view]
    state.dataset['view'] = view
    btn.dataset['view'] = view
    btn.textContent = BUTTON[view]
    btn.disabled = !ready || view === 'echoing' || view === 'waiting'
    btn.setAttribute('aria-pressed', String(view === 'talking'))
  }
  const fail = (text: string | null): void => { err.hidden = text === null; err.textContent = text ?? '' }

  /** 손을 뗀 때부터 돌아온 소리의 첫 패킷까지 — 다시 누르면 그 판은 버린다 */
  const watchReturn = async (t0: number): Promise<void> => {
    const my = ++watch
    const t = slotAudio(j)
    if (!t) return
    const base = await inbound(t).catch(() => null)
    if (base === null) return
    returnV.textContent = 'Measuring…'
    while (my === watch && performance.now() - t0 < RETURN_GIVE_UP_MS) {
      await new Promise((r) => setTimeout(r, RETURN_POLL_MS))
      const seenAt = performance.now()
      const n = await inbound(t).catch(() => base)
      if (my !== watch) return
      if (n.packets > base.packets) {
        const at = n.lastAt !== null && n.lastAt - performance.timeOrigin >= t0 ? n.lastAt - performance.timeOrigin : seenAt
        returnV.textContent = `${(at - t0).toFixed(0)} ms`
        return
      }
    }
    if (my === watch) returnV.textContent = '—'
  }

  const down = (): void => {
    void client.media.startAudio().catch(() => undefined)
    if (!ready || !botHere || view === 'echoing' || holding) return
    // 말끝을 보내는 동안(손을 뗐는데 아직 has_permission) 다시 눌렀다 — SDK 가 말끝을 거두고 말을 잇는다(SDK:RULE-FLR-TALK-TAIL) · 같은 판이다
    if (ptt.state.phase === 'has_permission') {
      holding = true
      ptt.press({ source: 'user' }).catch((e: unknown) => { if (e instanceof OxLensError) fail(`Couldn't start talking — ${e.name}`) })
      return
    }
    holding = true
    watch++
    pressAt = abs()
    accessMs = null
    fail(null)
    ptt.press({ source: 'user' }).catch((e: unknown) => { if (e instanceof OxLensError) fail(`Couldn't start talking — ${e.name}`) })
  }
  const up = (): void => {
    if (!holding) return
    holding = false
    // 허가 전이면(아직 말을 못 했다) SDK 가 곧바로 놓는다. 쥔 채 뗐으면 SDK 가 말끝(pttTailMs)을 보낸 뒤 놓고 그때 release() 가 풀린다(SDK:RULE-FLR-TALK-TAIL)
    const talked = ptt.state.phase === 'has_permission'
    const liftedAt = performance.now()
    const liftAbs = abs()
    void ptt.release().catch(() => undefined).then(() => {
      // 말끝 중에 다시 눌렀다 — SDK 가 놓지 않고 말을 이었다(같은 판이 이어진다)
      if (!talked || holding) return
      if (pressAt !== null) {
        if (pending) clearTimeout(pending.expire)
        const expire = setTimeout(() => { if (pending?.expire === expire) pending = null }, TURN_GIVE_UP_MS)
        pending = { pressAt, liftAt: liftAbs, releaseAt: abs(), accessMs, echoing: false, expire }
        pressAt = null
      }
      // 「목소리가 돌아오기까지」는 손을 뗀 때부터 잰다 — 사람이 느끼는 시점(이어 보낸 시간이 들어간다)
      void watchReturn(liftedAt)
    })
  }

  const on = <K extends keyof HTMLElementEventMap>(t: EventTarget, name: K, fn: (e: HTMLElementEventMap[K]) => void): void => {
    t.addEventListener(name, fn as EventListener)
    offs.push(() => t.removeEventListener(name, fn as EventListener))
  }
  on(btn, 'pointerdown', (e) => { e.preventDefault(); btn.setPointerCapture(e.pointerId); down() })
  on(btn, 'pointerup', () => up())
  on(btn, 'pointercancel', () => up())
  on(btn, 'lostpointercapture', () => up())
  on(btn, 'contextmenu', (e) => e.preventDefault())
  on(btn, 'keydown', (e) => { if ((e.key === ' ' || e.key === 'Enter') && !e.repeat) { e.preventDefault(); down() } })
  on(btn, 'keyup', (e) => { if (e.key === ' ' || e.key === 'Enter') { e.preventDefault(); up() } })
  on(document, 'pointerdown', () => { void client.media.startAudio().catch(() => undefined) })
  on(camBtn, 'click', () => {
    if (camBusy) return
    if (!video) { video = videoEcho(j, { top: vTop, below: vBelow }, camera); drawCam(); return }
    const stop = video
    video = null
    camBusy = true
    drawCam()
    void stop().finally(() => { camBusy = false; drawCam() })
  })

  offs.push(ptt.on('state', (_s: PttState) => draw()))
  offs.push(ptt.on('speaker', (e) => {
    speaker = e.userId
    const p = pending
    if (p && e.userId !== null && e.userId !== userId) p.echoing = true
    else if (p?.echoing) { pending = null; settle(p, abs()) }
    draw()
  }))
  offs.push(ptt.on('denied', () => fail("You can't talk right now. Press again in a moment.")))
  // 봇이 명단에 서면 말하기를 켠다 · 봇이 빠지면(봇 유닛이 다시 붙는 사이) 다시 기다린다 — 누르던 중이면 놓는다
  offs.push(room.on('participants', (list) => {
    const here = botIn(list)
    if (botHere && !here && holding) { holding = false; void ptt.release().catch(() => undefined) }
    botHere = here
    draw()
  }))
  offs.push(client.on('audioPlayback', (ok) => { sound.hidden = ok }))
  offs.push(dash.onGrant((g) => { accessMs = g.queued ? null : g.ms; grantV.textContent = `${g.ms.toFixed(0)} ms${g.queued ? ' (includes queue wait)' : ''}` }))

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
  drawCam()

  return () => {
    const v = video
    video = null
    void (v ? v() : Promise.resolve()).finally(() => void camera.dispose())
    watch++
    if (pending) clearTimeout(pending.expire)
    timers.forEach((h) => clearTimeout(h))
    offs.forEach((off) => off())
  }
}

mountDemo('echo', { onJoined: echo, dash: 'echo', frames: true, adaptiveStream: false })

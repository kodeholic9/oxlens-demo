// author: kodeholic (powered by Claude)
// ② 음성무전 — 방 코드로 여럿이 든다. 반이중 음성(PTT · 발언권) · 같은 마이크를 full/half duplex 로 전환 · 전이중 영상 켜고 끄기 · 혼자면 에코 봇 부르기.
// · 마이크는 하나다 — ptt.enable() 이 반이중으로 발행한 LocalTrack 을 LocalTrack.setDuplex('full'|'half') 로 바꾼다. 다시 발행 · 재협상 없이 트랙 설정 요청 하나(SDK:RULE-PUB-DUPLEX-SWITCH).
//   full 이면 상대에게 내 개인 소리 트랙이 살아나고(active) 발언권 없이 들린다. half 로 돌아가면 그 트랙이 잠들고 소리는 다시 발언권을 따른다.
// · 영상은 전이중 카메라 하나(client.media.enableCamera · 단일 레이어) — 켜면 상대 격자에 칸이 생기고 끄면(stop) 사라진다. 영상무전(반이중 영상)은 넣지 않는다(20260624 보류).
// · 에코 봇은 음성 에코의 bots/echo 를 그대로 쓴다 — 앱 서버 POST /bot 이 이 방에 들인다. 봇은 발언권으로 들은 말만 되돌려 준다(full duplex 소리는 되돌리지 않는다).
// · 손을 떼면 곧바로 놓지 않고 말끝까지 더 보낸 뒤 놓는다(./tail.ts — 에코와 같은 처리 · 실측 근거는 그 머리). full duplex 에는 놓을 발언권이 없어 쓰지 않는다.
// · 늦은 호 진입(계기판 · 3GPP TS 22.179 KPI 4a) — 다른 사람이 말하는 중에 들어왔으면, 방 입장 요청(joinAt)부터 그 말의 첫 패킷이 이 브라우저에 닿을 때까지.
// 값은 SDK 공개 표면만 쓴다(room.ptt · client.media · LocalTrack · RemoteTrack).
import { OxLensError, type LocalTrack, type PttState, type RemoteTrack } from '@oxlens/sdk'
import { el } from '../chrome'
import { noteTail, postRaw } from '../diag/probe'
import { bindHold } from './hold'
import { TailHold } from './tail'
import { mountDemo, Notice, type Joined } from './shell'
import { CameraSwitch } from './camswitch'
import { Tiles } from './tiles'

// 화면은 SDK 발언권 상태(PttState)를 그대로 보인다(상태를 숨기거나 앞질러 칠하지 않는다). 앱이 따로 든 사실은 둘뿐이고 따로 적는다:
//   · 말끝 이어 보내기(tail) — SDK 는 has_permission 그대로라 실제로 보내는 중이다 → 「말하는 중 · 마무리」
//   · 손가락이 버튼을 누르고 있는가(holding) — 버튼 테두리(data-held)로만 보인다. SDK 상태 글자를 바꾸지 않는다
// 길마다(20261129 부장님 「버튼이랑 듣는중 상태가 안맞네」 진단):
//   · 놓는 중(pending_release · 서버 확인까지 T100 500ms × 재전송)에 누르면 SDK 는 그 누름을 버린다(FLR.C.any.press_drop — 규격).
//     전에는 이 상태를 「듣는 중」으로 칠하고 누름도 사라져, 손을 누른 채 「듣는 중」이 되었다 → 「놓는 중 · 이어서 요청」으로 보이고, 쉬는 상태로 돌아오면 손이 아직 눌려 있을 때 누름을 넣는다
//   · 거절 · 회수 · 무응답 · 준비 실패로 끝났는데 손이 아직 눌려 있으면 → 「손을 떼고 다시 누르세요」(SDK 는 다시 요청하지 않는다)
//   · 듣는 쪽 — 발언권은 늘 no_permission 이라 SDK 상태만 보면 남이 말해도 그대로다(20261129 부장님 「듣는쪽은 계속 상태가 동일함」).
//     그래서 SDK speaker 사건(방의 지금 화자)을 함께 본다: 남이 말하는 중 = 「듣는 중 · 이름」 · 버튼 「누르면 대기」(누르면 서버가 대기열에 넣는다) · 아무도 안 말함 = 「말할 수 있음」
//   · 대기 중에 손을 뗌 → SDK release(대기 철회) · 대기 중 차례가 오면 hold 입력이라 SDK 가 스스로 잇는다(intentOwed)
type View = 'preparing' | 'idle' | 'listening' | 'requesting' | 'queued' | 'talking' | 'finishing' | 'releasing' | 'stopped' | 'full' | 'switching' | 'blocked'

const LABEL: Record<View, string> = {
  preparing: 'Preparing microphone',
  idle: 'Ready to talk',
  listening: 'Listening',
  requesting: 'Requesting floor',
  queued: 'Queued',
  talking: 'Talking',
  finishing: 'Talking · finishing',
  releasing: 'Releasing',
  stopped: "Can't talk · release and press again",
  full: 'In a call · full duplex',
  switching: 'Switching',
  blocked: 'Microphone unavailable',
}

const BUTTON: Record<View, string> = {
  preparing: 'Preparing',
  idle: 'Hold to talk',
  listening: 'Hold to queue',
  requesting: 'Requesting',
  queued: 'Queued',
  talking: 'Talking',
  finishing: 'Finishing',
  releasing: 'Releasing',
  stopped: 'Release the button',
  full: 'Talk freely',
  switching: 'Switching',
  blocked: 'Mic off',
}

/** 끝난 이유 → 손이 아직 눌려 있을 때의 문구 */
const STOPPED: Partial<Record<NonNullable<PttState['lastEnd']>, string>> = {
  denied: 'Denied · release and press again',
  revoked: 'Revoked · release and press again',
  no_response: 'No response · release and press again',
  t132_expired: 'Your turn expired · release and press again',
  arm_failed: 'Microphone failed · release and press again',
}

const BOT_ERROR: Record<string, string> = {
  bot_unreachable: "Couldn't start the echo bot. Please try again in a moment.",
  bot_failed: "Couldn't start the echo bot. Please try again in a moment.",
  bot_busy: 'The echo bot is busy right now. Please try again in a moment.',
}

const LATE_POLL_MS = 20
/** 들어간 뒤 이 안에 남의 말이 알려지면 「들어올 때 이미 말하는 중」으로 본다(입장 응답의 발언권 상태) */
const LATE_SPEAKER_MS = 500
const LATE_GIVE_UP_MS = 5000

async function summonBot(code: string): Promise<void> {
  const r = await fetch('/bot', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ demo: 'ptt', code }) })
  if (r.ok) return
  const b = (await r.json().catch(() => ({}))) as { error?: string }
  throw new Notice(BOT_ERROR[String(b.error)] ?? `Couldn't call the echo bot — ${String(b.error ?? r.status)}`)
}

/** 진단 판(로컬)에서만 — 무전 버튼 · 상태 사건을 모아 3초마다 POST /diag(kind ptt-ui · .local/log/diag.jsonl). 진단 판이 아니면 아무것도 안 한다 */
class UiLog {
  private readonly on: boolean
  private readonly t0 = performance.now()
  private buf: Record<string, unknown>[] = []
  private readonly timer: ReturnType<typeof setInterval> | null

  constructor(private readonly j: Joined) {
    this.on = j.ticket.diag === true
    this.timer = this.on ? setInterval(() => this.flush(), 3000) : null
  }

  note(e: Record<string, unknown>): void {
    if (this.on) this.buf.push({ t: Math.round(performance.now() - this.t0), ...e })
  }

  private flush(): void {
    if (!this.buf.length) return
    const events = this.buf
    this.buf = []
    postRaw({ kind: 'ptt-ui', demo: 'ptt', room: this.j.room.id, user: this.j.userId, at: Date.now(), joinedAtMs: Math.round(performance.timeOrigin + this.t0), events })
  }

  close(): void {
    if (this.timer) clearInterval(this.timer)
    this.flush()
  }
}

function seg(label: string, sub: string): HTMLButtonElement {
  const b = el('button', 'seg')
  b.type = 'button'
  b.append(el('strong', '', label), el('span', '', sub))
  return b
}

function ptt(j: Joined): () => void {
  const { client, room, userId, slot, dash, ticket } = j
  const floor = room.ptt
  floor.input = 'hold'

  const box = el('section', 'radio')
  const now = el('p', 'radio-now')
  const nowName = el('strong', '', 'nobody')
  now.append('Talking now: ', nowName)
  const state = el('p', 'radio-state', LABEL.preparing)
  state.setAttribute('aria-live', 'polite')
  const btn = el('button', 'ptt-big', BUTTON.preparing)
  btn.type = 'button'
  btn.disabled = true

  const modes = el('div', 'segs')
  modes.setAttribute('role', 'group')
  modes.setAttribute('aria-label', 'Talk mode')
  const halfBtn = seg('half duplex', 'Talk while holding the button')
  const fullBtn = seg('full duplex', 'Talk freely, like a phone call')
  modes.append(halfBtn, fullBtn)

  const tools = el('div', 'radio-tools')
  const muteBtn = el('button', '', 'Mute mic')
  muteBtn.type = 'button'
  muteBtn.hidden = true
  const camBtn = el('button', '', 'Turn on video')
  camBtn.type = 'button'
  const botBtn = el('button', '', 'Call echo bot')
  botBtn.type = 'button'
  tools.append(muteBtn, camBtn, botBtn)

  const talkers = el('p', 'muted radio-full')
  talkers.hidden = true
  const grant = el('p', 'muted radio-grant')
  grant.hidden = true
  const sound = el('p', 'echo-sound', 'Sound is off. Tap the screen once to turn it on.')
  sound.hidden = true
  const hint = el('p', 'muted radio-hint', 'On your own? Call the echo bot. It plays back whatever you say while holding the button.')
  const err = el('p', 'error')
  err.setAttribute('role', 'alert')
  err.hidden = true

  const tiles = new Tiles(userId, { keepEmpty: false, strip: true })
  box.append(now, state, btn, modes, tools, talkers, grant, sound, err, hint)
  slot.append(tiles.root, box)

  let ready = false
  let blocked = false
  let switching = false
  let holding = false
  let speaker: string | null = null
  let mic: LocalTrack | null = null
  let cam: LocalTrack | null = null
  let camBusy = false
  let botBusy = false
  const offs: (() => void)[] = []
  /** 놓는 중에 눌렀다 — SDK 가 쉬는 상태로 돌아오면 누름을 넣는다 */
  let wantPress = false
  /** press 를 불렀고 SDK 상태가 아직 움직이지 않았다(press 는 비동기 — 그 틈을 「듣는 중」으로 칠하지 않는다) */
  let pressPending = false
  let lastLabel = ''
  // 진단 판이면 버튼 사건 · 발언권 상태 · 화면 상태 바뀜을 시각과 함께 남긴다(부장님 실기 재현을 기록으로 맞춘다)
  const ui = new UiLog(j)
  offs.push(() => ui.close())
  /** 들어간 뒤 처음 알려진 남의 말 시각 — 늦은 호 진입 판단 */
  let lateSpeakerAt: number | null = null
  // 손을 뗀 뒤 말끝까지 더 보내고 놓는다(./tail.ts)
  const tail = new TailHold(() => mic?.mediaStreamTrack ?? null)

  const fail = (text: string | null): void => { err.hidden = text === null; err.textContent = text ?? '' }
  // 카메라 전환(폰 전면 ↔ 후면) — 영상을 켜면 내 칸 위에 뜬다
  const camSwitch = new CameraSwitch(client, () => cam, () => { if (cam) tiles.setLocal(cam) }, fail)
  tiles.setLocalAction(camSwitch.button)
  offs.push(() => camSwitch.dispose())
  const describe = (e: unknown): string => (e instanceof Notice ? e.message : e instanceof OxLensError ? e.name : String(e))

  const view = (): View => {
    if (blocked) return 'blocked'
    if (!ready || !mic) return 'preparing'
    if (switching) return 'switching'
    if (mic.duplex === 'full') return 'full'
    const s = floor.state
    if (s.phase === 'has_permission') return tail.hanging ? 'finishing' : 'talking'
    if (s.phase === 'queued') return 'queued'
    if (s.arming || s.phase === 'pending_request') return 'requesting'
    // 놓는 중에 눌렀고 아직 누름을 넣기 전(SDK 가 쉬는 상태로 막 돌아온 같은 처리 안 포함)
    if (s.phase === 'pending_release' || (holding && wantPress)) return 'releasing'
    if (holding && pressPending) return 'requesting'
    if (holding && !wantPress && s.lastEnd !== undefined && STOPPED[s.lastEnd]) return 'stopped'
    if (speaker !== null && speaker !== userId) return 'listening'
    return 'idle'
  }

  const draw = (): void => {
    const v = view()
    const s: PttState = floor.state
    let label = LABEL[v]
    if (v === 'queued') label = s.acceptPending ? "It's your turn · press again" : `Queued${s.queue ? ` · #${s.queue.position}` : ''}`
    if (v === 'full' && mic?.muted) label = 'Mic off · full duplex'
    if (v === 'releasing' && wantPress) label = 'Releasing · will request again'
    if (v === 'listening' && speaker) label = `Listening · ${speaker}`
    if (v === 'stopped' && s.lastEnd) label = STOPPED[s.lastEnd] ?? label
    state.textContent = label
    state.dataset['view'] = v
    btn.dataset['view'] = v
    btn.dataset['held'] = String(holding)
    if (label !== lastLabel) { lastLabel = label; ui.note({ ev: 'view', view: v, label }) }
    btn.textContent = BUTTON[v]
    btn.disabled = v === 'preparing' || v === 'blocked' || v === 'full' || v === 'switching'
    btn.setAttribute('aria-pressed', String(v === 'talking'))
    nowName.textContent = speaker === null ? 'nobody' : speaker === userId ? `${speaker} (you)` : speaker
    now.dataset['on'] = String(speaker !== null)
    const d = mic?.duplex ?? 'half'
    halfBtn.setAttribute('aria-pressed', String(d === 'half'))
    fullBtn.setAttribute('aria-pressed', String(d === 'full'))
    halfBtn.disabled = fullBtn.disabled = !ready || !mic || switching
    muteBtn.hidden = d !== 'full'
    muteBtn.textContent = mic?.muted ? 'Unmute mic' : 'Mute mic'
    muteBtn.setAttribute('aria-pressed', String(mic?.muted ?? false))
    camBtn.textContent = cam ? 'Turn off video' : 'Turn on video'
    camBtn.setAttribute('aria-pressed', String(cam !== null))
    camBtn.disabled = camBusy
    const botHere = room.participants.some((p) => p.participantType === 'bot')
    botBtn.textContent = botHere ? 'Echo bot is here' : 'Call echo bot'
    botBtn.disabled = botBusy || botHere
  }

  /** full duplex 로 말하는 사람 — 살아 있는 개인 소리 트랙의 주인 */
  const drawTalkers = (): void => {
    const who = room.tracks.filter((t: RemoteTrack) => t.type === 'individual' && t.kind === 'audio' && t.active && t.userId).map((t) => t.userId as string)
    if (mic?.duplex === 'full') who.unshift(`${userId} (you)`)
    talkers.hidden = who.length === 0
    talkers.textContent = `Talking in full duplex: ${[...new Set(who)].join(', ')}`
  }

  const press = (): void => {
    pressPending = true
    floor.press({ source: 'user' }).catch((e: unknown) => { pressPending = false; draw(); if (e instanceof OxLensError) fail(`Couldn't start talking — ${e.name}`) })
  }
  const down = (): void => {
    void client.media.startAudio().catch(() => undefined)
    // 말끝을 이어 보내는 동안 다시 눌렀다 — 놓지 않고 그대로 이어 말한다
    if (tail.hanging) { tail.cancel(); holding = true; ui.note({ ev: 'down', act: 'resume-tail' }); draw(); return }
    const v = view()
    if (holding || (v !== 'idle' && v !== 'listening' && v !== 'queued' && v !== 'requesting' && v !== 'releasing')) { ui.note({ ev: 'down', act: 'ignored', view: v, holding }); return }
    holding = true
    fail(null)
    tail.start()
    // 놓는 중에는 SDK 가 누름을 버린다(규격 press_drop) — 쉬는 상태로 돌아오면 넣는다(floor state 에서)
    if (v === 'releasing') { wantPress = true; ui.note({ ev: 'down', act: 'wait-release' }); draw(); return }
    ui.note({ ev: 'down', act: 'press' })
    press()
    draw()
  }
  const up = (): void => {
    if (!holding) { ui.note({ ev: 'up', act: 'ignored' }); return }
    holding = false
    pressPending = false
    // 아직 넣지 않은 누름 — 버린다
    if (wantPress) { wantPress = false; ui.note({ ev: 'up', act: 'drop-pending' }); draw(); return }
    // 허가 전이면(아직 말을 못 했다) 곧바로 놓는다
    if (floor.state.phase !== 'has_permission') { ui.note({ ev: 'up', act: 'release', phase: floor.state.phase }); void floor.release().catch(() => undefined); draw(); return }
    ui.note({ ev: 'up', act: 'tail' })
    void tail.finish().then((r) => {
      noteTail(r)
      ui.note({ ev: 'tail', ...r })
      if (r.reason === 'canceled') return
      void floor.release().catch(() => undefined)
    })
    draw()
  }

  const setDuplex = async (d: 'full' | 'half'): Promise<void> => {
    if (!mic || switching || mic.duplex === d) return
    switching = true
    fail(null)
    draw()
    tail.cancel()
    wantPress = false
    if (holding || floor.state.phase === 'has_permission') { holding = false; await floor.release().catch(() => undefined) }
    try {
      await mic.setDuplex(d)
    } catch (e) {
      fail(`Couldn't switch talk mode — ${describe(e)}`)
    } finally {
      switching = false
      draw()
      drawTalkers()
    }
  }

  const toggleMute = async (): Promise<void> => {
    if (!mic) return
    try { await mic.setMuted(!mic.muted) } catch (e) { fail(`Couldn't change the microphone — ${describe(e)}`) }
    draw()
  }

  const toggleCam = async (): Promise<void> => {
    if (camBusy) return
    camBusy = true
    fail(null)
    draw()
    try {
      if (cam) {
        const c = cam
        cam = null
        tiles.setLocal(null)
        await c.stop()
      } else {
        cam = await client.media.enableCamera({ simulcast: false })
        offs.push(cam.on('ended', () => { cam = null; tiles.setLocal(null); void camSwitch.refresh(); draw() }))
        tiles.setLocal(cam)
        void camSwitch.refresh()
      }
    } catch (e) {
      cam = null
      tiles.setLocal(null)
      fail(e instanceof OxLensError && e.category === 'device'
        ? "Can't use the camera. Allow camera access for this site in your browser."
        : `Couldn't turn on video — ${describe(e)}`)
    } finally {
      camBusy = false
      draw()
    }
  }

  const callBot = async (): Promise<void> => {
    if (botBusy) return
    botBusy = true
    fail(null)
    draw()
    try { await summonBot(ticket.code) } catch (e) { fail(describe(e)) } finally { botBusy = false; draw() }
  }

  offs.push(bindHold(btn, down, up))
  // 진단 — 버튼 원 사건(터치 취소 · 포인터 놓침 · 길게 누름 메뉴로 뗌이 빠지는지 본다)
  for (const name of ['pointerdown', 'pointerup', 'pointercancel', 'lostpointercapture', 'contextmenu', 'keydown', 'keyup'] as const) {
    const fn = (e: Event): void => { ui.note({ ev: `dom.${name}`, ...(e instanceof PointerEvent ? { pointer: e.pointerType, id: e.pointerId } : {}), ...(e instanceof KeyboardEvent ? { key: e.key, repeat: e.repeat } : {}), disabled: btn.disabled }) }
    btn.addEventListener(name, fn, { capture: true })
    offs.push(() => btn.removeEventListener(name, fn, { capture: true }))
  }
  const click = (b: HTMLElement, fn: () => void): void => { b.addEventListener('click', fn); offs.push(() => b.removeEventListener('click', fn)) }
  click(halfBtn, () => void setDuplex('half'))
  click(fullBtn, () => void setDuplex('full'))
  click(muteBtn, () => void toggleMute())
  click(camBtn, () => void toggleCam())
  click(botBtn, () => void callBot())
  const wake = (): void => { void client.media.startAudio().catch(() => undefined) }
  document.addEventListener('pointerdown', wake)
  offs.push(() => document.removeEventListener('pointerdown', wake))

  offs.push(floor.on('state', (s) => {
    ui.note({ ev: 'state', phase: s.phase, arming: s.arming, ...(s.armingStage ? { stage: s.armingStage } : {}), ...(s.lastEnd ? { lastEnd: s.lastEnd } : {}), ...(s.queue ? { queue: s.queue.position } : {}), ...(s.acceptPending ? { acceptPending: true } : {}), mic: s.mic, holding, tail: tail.hanging, wantPress })
    if (s.arming || (s.phase !== 'no_permission' && s.phase !== 'off')) pressPending = false
    // 놓는 중에 눌렀던 누름 — SDK 가 쉬는 상태로 돌아왔고 손이 아직 눌려 있으면 넣는다
    if (wantPress && holding && (s.phase === 'no_permission' || s.phase === 'off') && !s.arming) { wantPress = false; ui.note({ ev: 'press', act: 'after-release' }); press() }
    draw()
  }))
  offs.push(floor.on('speaker', (e) => {
    speaker = e.userId
    ui.note({ ev: 'speaker', userId: e.userId })
    if (e.userId !== null && e.userId !== userId && lateSpeakerAt === null) lateSpeakerAt = performance.now()
    draw()
  }))
  offs.push(floor.on('denied', () => fail("You can't talk right now. Press again when the other person has finished.")))
  // 회수 — 손이 아직 눌려 있으면 holding 은 그대로 둔다(뗄 때까지 「손을 떼고 다시 누르세요」 · 뗌은 SDK 가 쉬는 상태라 아무 일도 안 한다)
  offs.push(floor.on('revoked', () => { tail.cancel(); fail('Your floor was revoked. Press again.') }))
  offs.push(floor.on('granted', () => fail(null)))
  offs.push(room.on('participants', () => draw()))
  offs.push(client.on('audioPlayback', (ok) => { sound.hidden = ok }))
  offs.push(dash.onGrant((g) => { grant.hidden = false; grant.textContent = `Floor grant ${g.ms.toFixed(0)} ms${g.queued ? ' (includes queue wait)' : ''}` }))
  tiles.follow(room, drawTalkers)

  // 늦은 호 진입 — 들어간 직후 남의 말이 이미 흐르고 있었으면 첫 패킷 도착까지를 잰다
  const joinedAt = performance.now()
  let lateDone = false
  const lateTick = setInterval(() => {
    const t = room.tracks.find((x) => x.type === 'slot' && x.kind === 'audio')
    if (lateDone) return
    if (performance.now() - joinedAt > LATE_GIVE_UP_MS || (lateSpeakerAt === null && performance.now() - joinedAt > LATE_SPEAKER_MS) || (lateSpeakerAt !== null && lateSpeakerAt - joinedAt > LATE_SPEAKER_MS)) {
      lateDone = true; clearInterval(lateTick); return
    }
    if (!t || lateSpeakerAt === null) return
    void t.getStats().then((rep) => {
      if (lateDone) return
      let at: number | null = null
      rep.forEach((s: { type?: string; kind?: string; packetsReceived?: number; lastPacketReceivedTimestamp?: number }) => {
        if (s.type === 'inbound-rtp' && s.kind === 'audio' && (s.packetsReceived ?? 0) > 0) at = typeof s.lastPacketReceivedTimestamp === 'number' ? s.lastPacketReceivedTimestamp - performance.timeOrigin : performance.now()
      })
      if (at === null) return
      lateDone = true
      clearInterval(lateTick)
      dash.noteLateEntry(Math.max(0, (at as number) - j.joinAt))
    }).catch(() => undefined)
  }, LATE_POLL_MS)
  offs.push(() => clearInterval(lateTick))

  floor.enable(j.capture ? { capture: j.capture } : undefined)
    .then(() => {
      mic = client.media.tracks.find((t) => t.kind === 'audio' && t.duplex === 'half') ?? null
      ready = true
      draw()
    })
    .catch((e: unknown) => {
      blocked = true
      draw()
      fail(e instanceof OxLensError && e.category === 'device'
        ? "Can't use the microphone. Allow microphone access for this site in your browser, then join again."
        : `Couldn't prepare the microphone — ${describe(e)}`)
    })
  draw()

  return () => {
    offs.forEach((off) => off())
    tail.close()
    tiles.dispose()
  }
}

mountDemo('ptt', { onJoined: ptt, dash: 'ptt' })

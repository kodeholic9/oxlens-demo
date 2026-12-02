// author: kodeholic (powered by Claude)
// ② 음성무전 — 방 코드로 여럿이 든다. 반이중 음성(PTT · 발언권) · 같은 마이크를 full/half duplex 로 전환 · 전이중 영상 켜고 끄기.
// · 마이크는 하나다 — ptt.enable() 이 반이중으로 발행한 LocalTrack 을 LocalTrack.setDuplex('full'|'half') 로 바꾼다. 다시 발행 · 재협상 없이 트랙 설정 요청 하나(SDK:RULE-PUB-DUPLEX-SWITCH).
//   full 이면 상대에게 내 개인 소리 트랙이 살아나고(active) 발언권 없이 들린다. half 로 돌아가면 그 트랙이 잠들고 소리는 다시 발언권을 따른다.
// · 영상은 전이중 카메라 하나(client.media.enableCamera · 단일 레이어) — 켜면 상대 격자에 칸이 생기고 끄면(stop) 사라진다. 영상무전(반이중 영상)은 넣지 않는다(20260624 보류).
// · 무전 버튼은 탭으로 켜고 끈다(토글 — 한 번 탭하면 말하기 요청 · 다시 탭하면 멈춤). 화면 아래에 떠 있어 스크롤해도 누를 수 있다(20261203 부장님 지시).
// · 멈춤을 탭하면 SDK 가 말끝(pttTailMs 300ms)을 보낸 뒤 놓는다(SDK:RULE-FLR-TALK-TAIL) — 그동안 발언권은 has_permission 그대로 · 그 사이 다시 탭하면 말을 잇는다.
// · 늦은 호 진입(계기판 · 3GPP TS 22.179 KPI 4a) — 다른 사람이 말하는 중에 들어왔으면, 방 입장 요청(joinAt)부터 그 말의 첫 패킷이 이 브라우저에 닿을 때까지.
// 값은 SDK 공개 표면만 쓴다(room.ptt · client.media · LocalTrack · RemoteTrack).
import { OxLensError, type LocalTrack, type PttState, type RemoteTrack } from '@oxlens/sdk'
import { el } from '../chrome'
import { postRaw } from '../diag/probe'
import { bindTap } from './tap'
import { mountDemo, Notice, type Joined } from './shell'
import { CameraSwitch } from './camswitch'
import { Tiles } from './tiles'

// 화면은 SDK 발언권 상태(PttState)를 그대로 보인다(상태를 숨기거나 앞질러 칠하지 않는다). 앱이 따로 든 사실은 둘뿐이고 따로 적는다:
//   · 토글이 켜져 있는가(latched — 탭해 말하기를 켰고 아직 멈춤을 탭하지 않았다) — 버튼 테두리(data-latched)로만 보인다. SDK 상태 글자를 바꾸지 않는다
//   · 말끝(멈춤을 탭했는데 SDK 가 아직 has_permission — 말끝을 보내는 중) — 멈춤을 탭한 것은 앱이 안다(!latched) → 「말하는 중 · 마무리」
// 길마다(20261129 부장님 「버튼이랑 듣는중 상태가 안맞네」 진단 · 20261203 토글로 바꿈):
//   · 놓는 중(pending_release · 서버 확인까지 T100 500ms × 재전송)에 탭하면 SDK 는 그 누름을 버린다(FLR.C.any.press_drop — 규격).
//     그래서 「놓는 중 · 이어서 요청」으로 보이고, 쉬는 상태로 돌아왔을 때 토글이 아직 켜져 있으면 누름을 넣는다(그 전에 다시 탭하면 넣지 않는다)
//   · 거절 · 회수 · 무응답 · 승계 시한 만료 · 준비 실패로 끝났는데 토글이 아직 켜져 있으면 → 「다시 탭하세요」(SDK 는 다시 요청하지 않는다) · 다음 탭은 새 요청이다
//   · 듣는 쪽 — 발언권은 늘 no_permission 이라 SDK 상태만 보면 남이 말해도 그대로다(20261129 부장님 「듣는쪽은 계속 상태가 동일함」).
//     그래서 SDK speaker 사건(방의 지금 화자)을 함께 본다: 남이 말하는 중 = 「듣는 중 · 이름」 · 버튼 「탭하면 대기」(서버가 대기열에 넣는다) · 아무도 안 말함 = 「말할 수 있음」
//   · 요청 중 · 대기 중에 탭 → SDK release(요청 취소 · 대기 철회). 대기 중 차례가 오면(acceptPending · 승계 시한) toggle 입력이라 SDK 는 스스로 잇지 않는다 —
//     그때의 탭이 수락이다(press → 입구 intent · SDK:IMPL-FLR-BUTTON `ptt.input`). 탭하지 않으면 승계 시한 만료로 끝난다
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
  stopped: "Can't talk · tap to try again",
  full: 'In a call · full duplex',
  switching: 'Switching',
  blocked: 'Microphone unavailable',
}

const BUTTON: Record<View, string> = {
  preparing: 'Preparing',
  idle: 'Tap to talk',
  listening: 'Tap to queue',
  requesting: 'Tap to cancel',
  queued: 'Tap to cancel',
  talking: 'Tap to stop',
  finishing: 'Finishing',
  releasing: 'Releasing',
  stopped: 'Tap to talk',
  full: 'Talk freely',
  switching: 'Switching',
  blocked: 'Mic off',
}

/** 끝난 이유 → 토글이 아직 켜져 있을 때의 문구 */
const STOPPED: Partial<Record<NonNullable<PttState['lastEnd']>, string>> = {
  denied: 'Denied · tap to try again',
  revoked: 'Revoked · tap to talk again',
  no_response: 'No response · tap to try again',
  t132_expired: 'Your turn expired · tap to queue again',
  arm_failed: 'Microphone failed · tap to try again',
}

const LATE_POLL_MS = 20
/** 들어간 뒤 이 안에 남의 말이 알려지면 「들어올 때 이미 말하는 중」으로 본다(입장 응답의 발언권 상태) */
const LATE_SPEAKER_MS = 500
const LATE_GIVE_UP_MS = 5000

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
  const { client, room, userId, slot, dash } = j
  const floor = room.ptt
  // 탭으로 켜고 끈다 — 대기 중 차례가 오면 탭이 수락이다(SDK:IMPL-FLR-BUTTON)
  floor.input = 'toggle'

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
  const halfBtn = seg('half duplex', 'Tap to talk, tap again to stop')
  const fullBtn = seg('full duplex', 'Talk freely, like a phone call')
  modes.append(halfBtn, fullBtn)

  const tools = el('div', 'radio-tools')
  const muteBtn = el('button', '', 'Mute mic')
  muteBtn.type = 'button'
  muteBtn.hidden = true
  const camBtn = el('button', '', 'Turn on video')
  camBtn.type = 'button'
  tools.append(muteBtn, camBtn)

  const talkers = el('p', 'muted radio-full')
  talkers.hidden = true
  const grant = el('p', 'muted radio-grant')
  grant.hidden = true
  const sound = el('p', 'echo-sound', 'Sound is off. Tap the screen once to turn it on.')
  sound.hidden = true
  const err = el('p', 'error')
  err.setAttribute('role', 'alert')
  err.hidden = true

  const tiles = new Tiles(userId, { keepEmpty: false, strip: true })
  box.append(now, state, btn, modes, tools, talkers, grant, sound, err)
  slot.append(tiles.root, box)

  let ready = false
  let blocked = false
  let switching = false
  /** 토글이 켜져 있다 — 탭해 말하기를 켰고 아직 멈춤을 탭하지 않았다 */
  let latched = false
  let speaker: string | null = null
  let mic: LocalTrack | null = null
  let cam: LocalTrack | null = null
  let camBusy = false
  const offs: (() => void)[] = []
  /** 놓는 중에 탭했다 — SDK 가 쉬는 상태로 돌아오면 누름을 넣는다 */
  let wantPress = false
  /** press 를 불렀고 SDK 상태가 아직 움직이지 않았다(press 는 비동기 — 그 틈을 「듣는 중」으로 칠하지 않는다) */
  let pressPending = false
  let lastLabel = ''
  // 진단 판이면 버튼 사건 · 발언권 상태 · 화면 상태 바뀜을 시각과 함께 남긴다(부장님 실기 재현을 기록으로 맞춘다)
  const ui = new UiLog(j)
  offs.push(() => ui.close())
  /** 들어간 뒤 처음 알려진 남의 말 시각 — 늦은 호 진입 판단 */
  let lateSpeakerAt: number | null = null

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
    if (s.phase === 'has_permission') return latched ? 'talking' : 'finishing'
    if (s.phase === 'queued') return 'queued'
    if (s.arming || s.phase === 'pending_request') return 'requesting'
    // 놓는 중에 탭했고 아직 누름을 넣기 전(SDK 가 쉬는 상태로 막 돌아온 같은 처리 안 포함)
    if (s.phase === 'pending_release' || (latched && wantPress)) return 'releasing'
    if (latched && pressPending) return 'requesting'
    if (latched && !wantPress && s.lastEnd !== undefined && STOPPED[s.lastEnd]) return 'stopped'
    if (speaker !== null && speaker !== userId) return 'listening'
    return 'idle'
  }

  const draw = (): void => {
    const v = view()
    const s: PttState = floor.state
    let label = LABEL[v]
    if (v === 'queued') label = s.acceptPending ? "It's your turn · tap to talk" : `Queued${s.queue ? ` · #${s.queue.position}` : ''}`
    if (v === 'full' && mic?.muted) label = 'Mic off · full duplex'
    if (v === 'releasing' && wantPress) label = 'Releasing · will request again'
    if (v === 'listening' && speaker) label = `Listening · ${speaker}`
    if (v === 'stopped' && s.lastEnd) label = STOPPED[s.lastEnd] ?? label
    state.textContent = label
    state.dataset['view'] = v
    btn.dataset['view'] = v
    btn.dataset['latched'] = String(latched)
    if (label !== lastLabel) { lastLabel = label; ui.note({ ev: 'view', view: v, label }) }
    btn.textContent = v === 'queued' && s.acceptPending ? 'Tap to talk' : BUTTON[v]
    btn.disabled = v === 'preparing' || v === 'blocked' || v === 'full' || v === 'switching'
    btn.setAttribute('aria-pressed', String(latched))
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
  /** 탭 — 토글이 꺼져 있으면 켜고(말하기 요청) 켜져 있으면 끈다(멈춤 · 요청 취소 · 대기 철회) */
  const tap = (): void => {
    void client.media.startAudio().catch(() => undefined)
    const v = view()
    // 말끝을 보내는 동안 다시 탭했다 — SDK 가 말끝을 거두고 말을 잇는다(SDK:RULE-FLR-TALK-TAIL)
    if (v === 'finishing' && !latched) {
      latched = true
      ui.note({ ev: 'tap', act: 'press', why: 'resume-tail' })
      floor.press({ source: 'user' }).catch((e: unknown) => { if (e instanceof OxLensError) fail(`Couldn't start talking — ${e.name}`) })
      draw()
      return
    }
    // 대기 중 차례가 왔다(승계 시한 중) — 이 탭이 수락이다(toggle 입력의 press = 입구 intent)
    if (v === 'queued' && floor.state.acceptPending) {
      latched = true
      ui.note({ ev: 'tap', act: 'press', why: 'accept' })
      press()
      draw()
      return
    }
    if (latched && v !== 'stopped') { stop(); return }
    if (v !== 'idle' && v !== 'listening' && v !== 'releasing' && v !== 'stopped') { ui.note({ ev: 'tap', act: 'ignored', view: v, latched }); return }
    // 거절 · 회수 등으로 끝난 뒤의 탭 — 새 요청이다
    latched = true
    fail(null)
    // 놓는 중에는 SDK 가 누름을 버린다(규격 press_drop) — 쉬는 상태로 돌아오면 넣는다(floor state 에서)
    if (v === 'releasing') { wantPress = true; ui.note({ ev: 'tap', act: 'press', why: 'wait-release' }); draw(); return }
    ui.note({ ev: 'tap', act: 'press', ...(v === 'stopped' ? { why: 'again' } : {}) })
    press()
    draw()
  }
  const stop = (): void => {
    latched = false
    pressPending = false
    // 아직 넣지 않은 누름 — 버린다
    if (wantPress) { wantPress = false; ui.note({ ev: 'tap', act: 'release', why: 'drop-pending' }); draw(); return }
    // 허가 전이면 SDK 가 곧바로 놓고(요청 취소 · 대기 철회), 허가를 쥐고 있으면 말끝을 보낸 뒤 놓는다(그동안 「말하는 중 · 마무리」)
    ui.note({ ev: 'tap', act: 'release', why: floor.state.phase === 'has_permission' ? 'tail' : 'cancel', phase: floor.state.phase })
    void floor.release().catch(() => undefined)
    draw()
  }

  const setDuplex = async (d: 'full' | 'half'): Promise<void> => {
    if (!mic || switching || mic.duplex === d) return
    switching = true
    fail(null)
    draw()
    wantPress = false
    if (latched || floor.state.phase === 'has_permission') { latched = false; await floor.release().catch(() => undefined) }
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

  offs.push(bindTap(btn, tap))
  // 진단 — 버튼 원 사건(터치 취소 · 길게 누름 메뉴로 탭이 빠지는지 본다)
  for (const name of ['pointerdown', 'pointerup', 'pointercancel', 'click', 'contextmenu', 'keydown', 'keyup'] as const) {
    const fn = (e: Event): void => { ui.note({ ev: `dom.${name}`, ...(e instanceof PointerEvent ? { pointer: e.pointerType, id: e.pointerId } : {}), ...(e instanceof KeyboardEvent ? { key: e.key, repeat: e.repeat } : {}), disabled: btn.disabled }) }
    btn.addEventListener(name, fn, { capture: true })
    offs.push(() => btn.removeEventListener(name, fn, { capture: true }))
  }
  const click = (b: HTMLElement, fn: () => void): void => { b.addEventListener('click', fn); offs.push(() => b.removeEventListener('click', fn)) }
  click(halfBtn, () => void setDuplex('half'))
  click(fullBtn, () => void setDuplex('full'))
  click(muteBtn, () => void toggleMute())
  click(camBtn, () => void toggleCam())
  const wake = (): void => { void client.media.startAudio().catch(() => undefined) }
  document.addEventListener('pointerdown', wake)
  offs.push(() => document.removeEventListener('pointerdown', wake))

  offs.push(floor.on('state', (s) => {
    ui.note({ ev: 'state', phase: s.phase, arming: s.arming, ...(s.armingStage ? { stage: s.armingStage } : {}), ...(s.lastEnd ? { lastEnd: s.lastEnd } : {}), ...(s.queue ? { queue: s.queue.position } : {}), ...(s.acceptPending ? { acceptPending: true } : {}), mic: s.mic, latched, wantPress })
    if (s.arming || (s.phase !== 'no_permission' && s.phase !== 'off')) pressPending = false
    // 놓는 중에 탭했던 누름 — SDK 가 쉬는 상태로 돌아왔고 토글이 아직 켜져 있으면 넣는다
    if (wantPress && latched && (s.phase === 'no_permission' || s.phase === 'off') && !s.arming) { wantPress = false; ui.note({ ev: 'press', act: 'after-release' }); press() }
    draw()
  }))
  offs.push(floor.on('speaker', (e) => {
    speaker = e.userId
    ui.note({ ev: 'speaker', userId: e.userId })
    if (e.userId !== null && e.userId !== userId && lateSpeakerAt === null) lateSpeakerAt = performance.now()
    draw()
  }))
  offs.push(floor.on('denied', () => fail("You can't talk right now. Tap again when the other person has finished.")))
  // 회수 — 토글이 켜져 있으면 latched 는 그대로 둔다(다음 탭까지 「다시 탭하세요」 · 다음 탭은 새 요청)
  offs.push(floor.on('revoked', () => fail('Your floor was revoked. Tap to talk again.')))
  offs.push(floor.on('granted', () => fail(null)))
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
    tiles.dispose()
  }
}

mountDemo('ptt', { onJoined: ptt, dash: 'ptt' })

// author: kodeholic (powered by Claude)
// ① 화상회의 — 방 코드로 여럿이 든다. 마이크 · 카메라(simulcast)를 전이중으로 발행하고 사람마다 칸 하나인 영상 격자를 그린다.
// · 끄고 켜기는 LocalTrack.setMuted — 발행은 그대로 두고 보내기만 멈춘다. 상대 칸에는 받는 트랙의 muted 로 「마이크 꺼짐 · 카메라 꺼짐」이 뜬다.
// · simulcast 층은 계기판 Simulcast layers(보내는 쪽 rid 중 바이트가 오간 것)와 FPS out / in 에 보인다.
// · 채팅은 앱 서버가 이 방의 채팅 공간(space_id = room_id)을 마련하고 나를 멤버로 넣었을 때만 보인다(ticket.chat — server/server.mjs 머리).
// 값은 SDK 공개 표면만 쓴다(client.media · LocalTrack · RemoteTrack · client.chat).
import { OxLensError, type ChatMessage, type LocalTrack } from '@oxlens/sdk'
import { el } from '../chrome'
import { markVideo, startVideoDiag } from '../diag/video'
import { CameraSwitch } from './camswitch'
import { mountDemo, type Joined } from './shell'
import { Tiles } from './tiles'

const HISTORY = 30

function chatPanel(j: Joined): { root: HTMLElement; close(): void } {
  const { client, ticket, userId } = j
  const chat = client.chat
  const space = ticket.roomId
  const root = el('section', 'chat')
  root.append(el('h2', '', '채팅'))
  const list = el('ol', 'chat-list')
  list.setAttribute('aria-live', 'polite')
  const form = el('form', 'chat-form')
  const input = el('input')
  input.name = 'text'; input.maxLength = 500; input.placeholder = '메시지 입력'; input.setAttribute('autocomplete', 'off')
  input.setAttribute('aria-label', '메시지')
  const send = el('button', 'primary', '보내기')
  send.type = 'submit'
  form.append(input, send)
  const err = el('p', 'error')
  err.hidden = true
  root.append(list, form, err)

  const posts = new Map<string, ChatMessage>()
  const fail = (text: string | null): void => { err.hidden = text === null; err.textContent = text ?? '' }
  const draw = (): void => {
    const stick = list.scrollTop + list.clientHeight >= list.scrollHeight - 4
    const shown = [...posts.values()].filter((m) => m.kind === undefined && !m.deleted).sort((a, b) => a.t - b.t)
    list.replaceChildren(...(shown.length ? shown.map((m) => {
      const li = el('li', m.userId === userId ? 'mine' : '')
      li.append(el('span', 'chat-who', m.userId === userId ? '나' : m.userId), el('span', 'chat-text', m.content))
      return li
    }) : [el('li', 'muted chat-empty', '아직 메시지가 없습니다')]))
    if (stick) list.scrollTop = list.scrollHeight
  }
  const take = (msgs: readonly ChatMessage[]): void => { for (const m of msgs) if (m.spaceId === space) posts.set(m.msgId, m); draw() }

  const offs = [
    chat.on('messages', (sid, msgs) => { if (sid === space) take(msgs) }),
    chat.on('updates', (sid, msgs) => { if (sid === space) take(msgs) }),
  ]
  const submit = (ev: Event): void => {
    ev.preventDefault()
    const text = input.value.trim()
    if (!text) return
    input.value = ''
    fail(null)
    chat.send(space, text).then((m) => take([m])).catch((e: unknown) => fail(`보내지 못했습니다 — ${e instanceof OxLensError ? e.name : String(e)}`))
  }
  form.addEventListener('submit', submit)
  draw()
  void (async () => {
    try {
      const page = await chat.history(space, { limit: HISTORY })
      take(page.messages)
      await chat.catchup({ spaceId: space })
    } catch (e) {
      fail(`채팅을 열지 못했습니다 — ${e instanceof OxLensError ? e.name : String(e)}`)
    }
  })()
  return {
    root,
    close: () => { offs.forEach((off) => off()); form.removeEventListener('submit', submit) },
  }
}

function meet(j: Joined): () => void {
  const { client, room, userId, slot } = j
  const tiles = new Tiles(userId, { keepEmpty: true })
  const tools = el('div', 'meet-tools')
  const micBtn = el('button', '', '마이크 끄기')
  micBtn.type = 'button'
  const camBtn = el('button', '', '카메라 끄기')
  camBtn.type = 'button'
  tools.append(micBtn, camBtn)
  const sound = el('p', 'echo-sound', '소리가 꺼져 있습니다. 화면을 한 번 눌러 주세요.')
  sound.hidden = true
  const err = el('p', 'error')
  err.setAttribute('role', 'alert')
  err.hidden = true
  slot.append(tools, sound, err, tiles.root)
  const panel = j.ticket.chat ? chatPanel(j) : null
  if (panel) slot.append(panel.root)

  let mic: LocalTrack | null = null
  let cam: LocalTrack | null = null
  let busy = false
  const offs: (() => void)[] = []
  const fail = (text: string | null): void => { err.hidden = text === null; err.textContent = text ?? '' }

  const draw = (): void => {
    micBtn.textContent = !mic ? '마이크 없음' : mic.muted ? '마이크 켜기' : '마이크 끄기'
    micBtn.setAttribute('aria-pressed', String(mic?.muted ?? false))
    micBtn.disabled = !mic || busy
    camBtn.textContent = !cam ? '카메라 없음' : cam.muted ? '카메라 켜기' : '카메라 끄기'
    camBtn.setAttribute('aria-pressed', String(cam?.muted ?? false))
    camBtn.disabled = !cam || busy
    tiles.setLocal(cam, { videoOff: cam?.muted ?? true, micOff: mic?.muted ?? true })
  }

  const toggle = async (t: LocalTrack | null): Promise<void> => {
    if (!t || busy) return
    busy = true
    fail(null)
    draw()
    try { await t.setMuted(!t.muted) } catch (e) { fail(`바꾸지 못했습니다 — ${e instanceof OxLensError ? e.name : String(e)}`) }
    busy = false
    draw()
  }

  const camSwitch = new CameraSwitch(client, () => cam, () => draw(), fail)
  tiles.setLocalAction(camSwitch.button)
  offs.push(() => camSwitch.dispose())

  const click = (b: HTMLElement, fn: () => void): void => { b.addEventListener('click', fn); offs.push(() => b.removeEventListener('click', fn)) }
  click(micBtn, () => void toggle(mic))
  click(camBtn, () => void toggle(cam))
  const wake = (): void => { void client.media.startAudio().catch(() => undefined) }
  document.addEventListener('pointerdown', wake)
  offs.push(() => document.removeEventListener('pointerdown', wake))
  offs.push(client.on('audioPlayback', (ok) => { sound.hidden = ok }))
  tiles.follow(room)
  // 로컬 진단 판에서만 — 영상 화질을 가르는 수치(인코더 · QP · 그린 모양)를 5초마다 남긴다(diag/video.ts)
  if (j.ticket.diag) {
    offs.push(startVideoDiag({ client, room, userId, demo: 'meet' }))
    // 진단 판 — 이 방의 영상 코덱(방 코드 끝 -vp8 · -h264 로 고른다 · server/server.mjs mediaCodecsFor)
    const codec = el('p', 'muted meet-codec mono', `Video codec ${room.mediaCodecs.video ?? '—'} · room ${j.ticket.code} (local diagnostics) `)
    // 구간 경계 표시 — 「가만히 → 흔들기 → 가만히」 바뀔 때마다 누른다(npm run diag:video -- --timeline 이 구간별로 가른다)
    const mark = el('button', 'meet-mark', 'Mark 0')
    mark.type = 'button'
    let marks = 0
    const onMark = (): void => { marks++; markVideo({ room, userId, demo: 'meet' }, marks); mark.textContent = `Mark ${marks}` }
    mark.addEventListener('click', onMark)
    offs.push(() => mark.removeEventListener('click', onMark))
    codec.append(mark)
    slot.prepend(codec)
  }
  draw()

  const deviceText = (what: string, e: unknown): string => (e instanceof OxLensError && e.category === 'device'
    ? `${what}를 쓸 수 없습니다. 브라우저에서 이 사이트의 ${what} 사용을 허용한 뒤 다시 들어와 주세요.`
    : `${what}를 켜지 못했습니다 — ${e instanceof OxLensError ? e.name : String(e)}`)
  void (async () => {
    const problems: string[] = []
    try {
      mic = await client.media.enableMicrophone(j.capture ? { capture: j.capture } : undefined)
      offs.push(mic.on('ended', () => { mic = null; draw() }))
    } catch (e) { problems.push(deviceText('마이크', e)) }
    draw()
    try {
      cam = await client.media.enableCamera({ simulcast: true })
      void camSwitch.refresh()
      offs.push(cam.on('ended', () => { cam = null; void camSwitch.refresh(); draw() }))
    } catch (e) { problems.push(deviceText('카메라', e)) }
    draw()
    if (problems.length) fail(problems.join(' '))
  })()

  return () => {
    offs.forEach((off) => off())
    panel?.close()
    tiles.dispose()
  }
}

mountDemo('meet', { onJoined: meet, dash: 'meet' })

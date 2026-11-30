// author: kodeholic (powered by Claude)
// 에코 페이지의 영상 갈래 — 「카메라 켜기」를 누르면 그때 붙는다(../demo/echo.ts). 처음 화면은 음성 에코 그대로다(부장님 20261129 「영상 에코랑 음성에코를 합칠까? 봇만 들이면 되자나」 → 「그렇게 합쳐」).
// · 내 카메라를 simulcast 전이중으로 발행하고(음성은 PTT 반이중 그대로 — 음성무전 데모와 같은 짝), 같은 페이지의 두 번째 클라이언트(수신 전용)가 SFU 에서 그 영상을 받아 바로 옆에 보인다.
//   자기 트랙은 구독할 수 없으므로(연:TRK.C.any.mine_other) 앱 서버가 같은 방에 `receiver-<코드>` 토큰을 하나 더 낸다. 봇은 영상을 다루지 않는다(bots/echo 는 오디오만 본다).
// · ★수신 전용 클라이언트는 소리를 내지 않는다 — 방의 슬롯 오디오를 받으면 내 PTT 소리가 실시간으로 다시 나와 하울링 고리가 생긴다. 방 소리(room.audio)를 끄고 받는 오디오 트랙 volume 0.
//   그 클라이언트가 받는 슬롯 오디오는 되울림의 사본이라 계기판의 말 앞뒤 손실 잼에서도 뺀다(../diag/probe.ts foreignClient).
// · 화면 폭과 상관없이(폰 포함) 두 영상을 좌우로 같은 크기 · 같은 비율로 둔다 — 눈으로 지연 · 화질을 견주게(부장님 20261129 「좌/우로 보이게 해야 모바일에서는 비교가 가능」).
//   칸 비율은 내 카메라 원본 비율을 따른다(세로로 든 폰이면 세로 칸 둘). 두 영상은 PTT 버튼 위(top), 층 상태 표 · 층 고르기는 아래(below).
// · 받을 층은 받는 쪽이 RemoteTrack.setLayer 로 고른다 — 값은 상한이고 실제 층은 SFU 가 고른다(연:RULE-SUB-LAYER-PROC).
//   받는 쪽 클라이언트는 adaptiveStream 을 끈다: 켜 두면 SDK 가 보기의 가시성 · 크기로 setLayer 를 대신 내서 손으로 고른 층을 덮는다(SDK 정의서 §10 attach).
//   Auto = 상한 없음(가장 높은 층까지 · SFU 가 대역을 보고 고른다) · h / m / l = 그 층을 상한으로.
// · 보내는 쪽 rid 별 상태는 LocalTrack.getStats() 의 outbound-rtp(active · 해상도 · FPS · qualityLimitationReason), 받는 쪽은 RemoteTrack.getStats() 의 inbound-rtp.
//   받는 영상이 어느 rid 인지는 받는 해상도를 보내는 rid 해상도와 맞대어 정한다(서버가 rid 를 알려 주지 않는다).
// · 카메라는 페이지 동안 발행 하나(EchoCamera) — 끄기 · 켜기는 setMuted(SDK 가 연 카메라는 음소거 = 캡처 정지 · 불 꺼짐, 풀면 같은 장치로 다시 잡는다 — SDK:RULE-SRC-CAMERA-MUTE) ·
//   전환은 SDK switchDevice(./camswitch.ts). 끄면 이 갈래(수신 클라이언트 · 칸)는 걷고 발행은 muted 로 남는다.
// · 약한 폰 부담 — 진단 판이면 카메라를 켠 동안 영상 진단(../diag/video.ts: 보내는 층마다 1초 fps · qualityLimitationReason)을 남긴다.
// 값은 SDK 공개 표면만 쓴다.
import { createClient, OxLensError, type LocalTrack, type OxLensClient, type RemoteTrack, type Room } from '@oxlens/sdk'
import { el } from '../chrome'
import { CameraSwitch } from './camswitch'
import { foreignClient } from '../diag/probe'
import { startVideoDiag } from '../diag/video'
import type { Joined } from './shell'

const POLL_MS = 1000
const STATS_INTERVAL_MS = 1000
/** 층 바꿈이 해상도로 드러나기를 기다리는 시한 — 넘으면 「바뀌지 않음」 */
const SWITCH_WAIT_MS = 5000
const CAPS = ['auto', 'h', 'm', 'l'] as const
type Cap = (typeof CAPS)[number]
/** rid → spatial 인덱스(낮은 화질부터 l=0 · m=1 · h=2 — 연:§9 rid 표) */
const SPATIAL: Record<Exclude<Cap, 'auto'>, number> = { l: 0, m: 1, h: 2 }
const RID_RANK: Record<string, number> = { l: 0, m: 1, h: 2 }
const CAP_TEXT: Record<Cap, string> = { auto: 'Auto', h: 'h', m: 'm', l: 'l' }

interface OutRow {
  readonly rid: string
  readonly active: boolean | null
  readonly w: number | null
  readonly h: number | null
  readonly fps: number | null
  readonly kbps: number | null
  readonly limit: string | null
}

interface InVideo {
  readonly w: number | null
  readonly h: number | null
  readonly fps: number | null
}

const num = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) ? v : null)
const res = (w: number | null, h: number | null): string => (w !== null && h !== null ? `${w}×${h}` : '—')

/** 받는 높이를 보내는 rid 해상도와 맞댄다 — 같은 높이가 여럿이면 상한 안에서 가장 높은 것 · 같은 것이 없으면 가장 가까운 것 */
function matchLayer(recvH: number | null, rows: readonly OutRow[], cap: Cap): string | null {
  if (recvH === null) return null
  const live = rows.filter((r) => r.h !== null && r.active !== false)
  if (!live.length) return null
  const top = cap === 'auto' ? 2 : SPATIAL[cap]
  const exact = live.filter((r) => r.h === recvH).sort((a, b) => (RID_RANK[b.rid] ?? 0) - (RID_RANK[a.rid] ?? 0))
  if (exact.length) return (exact.find((r) => (RID_RANK[r.rid] ?? 0) <= top) ?? exact[exact.length - 1] as OutRow).rid
  const near = [...live].sort((a, b) => Math.abs((a.h as number) - recvH) - Math.abs((b.h as number) - recvH))[0] as OutRow
  return `${near.rid}?`
}

function videoFrame(caption: string): { box: HTMLElement; video: HTMLVideoElement; wait: HTMLElement } {
  const box = el('div', 'vecho-frame')
  const video = el('video')
  video.autoplay = true; video.muted = true; video.playsInline = true
  video.setAttribute('playsinline', '')
  video.setAttribute('aria-label', caption)
  const wait = el('div', 'vecho-wait')
  box.append(video, wait)
  return { box, video, wait }
}

/**
 * 에코의 카메라 — 페이지 동안 발행 하나. 처음 켤 때 시뮬캐스트로 발행하고, 끄고 켜기는 LocalTrack.setMuted 로 한다.
 * SDK 가 연 카메라는 음소거 = 캡처 정지(불 꺼짐) · 발행 · SSRC 그대로, 풀면 같은 장치로 다시 잡는다(SDK:RULE-SRC-CAMERA-MUTE) — 풀면 mediaStreamTrack 이 새 트랙이라 미리보기는 다시 읽는다.
 */
export class EchoCamera {
  private pub: LocalTrack | null = null

  constructor(private readonly client: OxLensClient) {}

  async on(): Promise<LocalTrack> {
    const p = this.pub
    if (p) { await p.setMuted(false); return p }
    const t = await this.client.media.enableCamera({ simulcast: true })
    this.pub = t
    // 서버가 발행을 지웠거나 세션이 끝나 핸들이 끝나면 다음 켜기는 새로 발행한다
    t.on('ended', () => { if (this.pub === t) this.pub = null })
    return t
  }

  async off(): Promise<void> {
    await this.pub?.setMuted(true)
  }

  /** 페이지를 떠날 때 — 발행을 내린다 */
  async dispose(): Promise<void> {
    const p = this.pub
    this.pub = null
    await p?.stop()
  }
}

/** 영상 갈래를 붙인다 — top 에 두 영상, below 에 층 표 · 층 고르기. 돌려준 함수가 카메라 · 수신 클라이언트를 다 정리한다 */
export function videoEcho(j: Joined, place: { readonly top: HTMLElement; readonly below: HTMLElement }, camera: EchoCamera): () => Promise<void> {
  const { client, ticket, userId, room, dash } = j
  const offs: (() => void)[] = []
  const err = el('p', 'error')
  err.setAttribute('role', 'alert')
  err.hidden = true
  const fail = (text: string | null): void => { err.hidden = text === null; err.textContent = text ?? '' }

  // 두 영상 — 좌: 내 카메라 미리보기 · 우: SFU 를 거쳐 돌아온 영상. 같은 칸 크기
  const mine = el('section', 'vecho-side mine')
  const mineView = videoFrame('My camera preview')
  mineView.wait.textContent = 'Turning on camera…'
  mine.append(el('h2', '', 'My camera'), mineView.box)
  const back = el('section', 'vecho-side back')
  const backView = videoFrame('Video returned through the SFU')
  backView.wait.textContent = 'Waiting for the returned video…'
  back.append(el('h2', '', 'Returned video'), backView.box)
  // 카메라 전환(폰 전면 ↔ 후면) — 미리보기 위. 영상 에코는 두 영상을 그대로 견주므로 전면이어도 반전하지 않는다
  const camSwitch = new CameraSwitch(client, () => cam, () => { if (cam) mineView.video.srcObject = new MediaStream([cam.mediaStreamTrack]) }, (text) => fail(text))
  mineView.box.append(camSwitch.button)
  offs.push(() => camSwitch.dispose())

  // 아래 — 내 쪽 rid 별 송신 상태 · 돌아온 쪽 받는 층 · 층 고르기
  const outWrap = el('div', 'table-wrap')
  const outTable = el('table', 'layers mono')
  outTable.setAttribute('aria-label', 'Sent simulcast layers')
  outWrap.append(outTable)
  const sent = el('section', 'vecho-panel sent')
  sent.append(el('h3', 'vecho-sub', 'Sent simulcast layers'), outWrap)
  const recv = el('dl', 'kv vecho-recv')
  const seg = el('div', 'caps')
  seg.setAttribute('role', 'radiogroup')
  seg.setAttribute('aria-label', 'Receive layer')
  const capBtns = new Map<Cap, HTMLButtonElement>()
  for (const c of CAPS) {
    const b = el('button', '', CAP_TEXT[c])
    b.type = 'button'
    b.dataset['cap'] = c
    b.setAttribute('role', 'radio')
    capBtns.set(c, b)
    seg.append(b)
  }
  const help = el('p', 'muted vecho-help', 'Pick h, m or l to cap the layer you receive. Auto lets the SFU choose from the available bandwidth.')
  const got = el('section', 'vecho-panel received')
  got.append(el('h3', 'vecho-sub', 'Receive layer'), seg, help, el('h3', 'vecho-sub', 'Received'), recv)

  const grid = el('div', 'vecho')
  grid.append(mine, back)
  const note = el('p', 'muted vecho-note', 'Left: your camera. Right: the same video after a round trip through the SFU. Both are shown unmirrored, in the original aspect ratio.')
  const detail = el('div', 'vecho-detail')
  detail.append(got, sent)
  const topHost = el('div', 'vecho-host')
  topHost.append(err, grid, note)
  const belowHost = el('div', 'vecho-host')
  belowHost.append(detail)
  place.top.append(topHost)
  place.below.append(belowHost)
  offs.push(() => { topHost.remove(); belowHost.remove() })

  // 칸 비율 = 내 카메라 원본 비율(모르면 돌아온 영상 · 그것도 모르면 16:9). 두 칸이 같은 값을 쓴다
  const fitRatio = (): void => {
    const v = mineView.video.videoWidth && mineView.video.videoHeight ? mineView.video : backView.video
    if (!v.videoWidth || !v.videoHeight) return
    grid.style.setProperty('--vecho-ar', String(v.videoWidth / v.videoHeight))
    grid.dataset['shape'] = v.videoWidth < v.videoHeight ? 'portrait' : 'landscape'
  }
  for (const v of [mineView.video, backView.video]) {
    v.addEventListener('resize', fitRatio)
    v.addEventListener('loadedmetadata', fitRatio)
    offs.push(() => { v.removeEventListener('resize', fitRatio); v.removeEventListener('loadedmetadata', fitRatio) })
  }

  let cam: LocalTrack | null = null
  let rx: OxLensClient | null = null
  let rxRoom: Room | null = null
  let back1: RemoteTrack | null = null
  let cap: Cap = 'auto'
  let outRows: OutRow[] = []
  let inVideo: InVideo = { w: null, h: null, fps: null }
  let layer: string | null = null
  let switching: { cap: Cap; at: number; fromH: number | null } | null = null
  let switchText = '—'
  const prevBytes = new Map<string, { bytes: number; t: number }>()
  let closed = false

  const drawCaps = (): void => {
    for (const [c, b] of capBtns) {
      b.setAttribute('aria-checked', String(c === cap))
      b.disabled = !back1
    }
  }

  const drawOut = (): void => {
    const head = el('tr')
    for (const h of ['Layer', 'Active', 'Resolution', 'FPS', 'kbps', 'Limitation']) head.append(el('th', '', h))
    const body = outRows.length
      ? outRows.map((r) => {
        const tr = el('tr')
        if (layer !== null && layer.replace('?', '') === r.rid) tr.classList.add('now')
        tr.append(el('td', '', r.rid), el('td', '', r.active === null ? '—' : r.active ? 'yes' : 'no'), el('td', '', res(r.w, r.h)),
          el('td', '', r.fps === null ? '—' : r.fps.toFixed(0)), el('td', '', r.kbps === null ? '—' : r.kbps.toFixed(0)), el('td', '', r.limit ?? '—'))
        return tr
      })
      : [(() => { const tr = el('tr'); const td = el('td', 'muted', cam ? 'Waiting for sending to start' : '—'); td.colSpan = 6; tr.append(td); return tr })()]
    outTable.replaceChildren(head, ...body)
  }

  const drawRecv = (): void => {
    const rows: [string, string][] = [
      ['Received layer', layer ?? '—'],
      ['Resolution', res(inVideo.w, inVideo.h)],
      ['FPS', inVideo.fps === null ? '—' : inVideo.fps.toFixed(0)],
      ['Layer cap', CAP_TEXT[cap]],
      ['Layer switch', switchText],
    ]
    recv.replaceChildren(...rows.flatMap(([k, v]) => {
      const dd = el('dd', 'mono', v)
      dd.dataset['k'] = k
      return [el('dt', '', k), dd]
    }))
  }

  const draw = (): void => { drawCaps(); drawOut(); drawRecv() }

  /** 받을 층 상한을 낸다 — Auto 는 가장 높은 층까지 */
  const applyCap = async (c: Cap): Promise<void> => {
    const t = back1
    if (!t) return
    await t.setLayer({ spatial: c === 'auto' ? 2 : SPATIAL[c], temporal: 2, paused: false })
  }

  const choose = (c: Cap): void => {
    if (!back1) return
    const before = cap
    cap = c
    fail(null)
    switching = { cap: c, at: performance.now(), fromH: backView.video.videoHeight || null }
    switchText = '…'
    draw()
    applyCap(c).catch((e: unknown) => {
      cap = before
      switching = null
      switchText = '—'
      fail(`Couldn't switch layer — ${e instanceof OxLensError ? e.name : String(e)}`)
      draw()
    })
  }
  for (const [c, b] of capBtns) {
    const fn = (): void => choose(c)
    b.addEventListener('click', fn)
    offs.push(() => b.removeEventListener('click', fn))
  }

  // 돌아온 영상의 해상도가 바뀌는 순간 — 고른 뒤 처음 바뀐 때까지를 층 바꿈 시간으로 본다
  const onResize = (): void => {
    const s = switching
    const h = backView.video.videoHeight || null
    if (!s || h === null || h === s.fromH) return
    switchText = `${Math.round(performance.now() - s.at)} ms`
    switching = null
    drawRecv()
  }
  backView.video.addEventListener('resize', onResize)
  offs.push(() => backView.video.removeEventListener('resize', onResize))

  const attachBack = (t: RemoteTrack): void => {
    if (!t.active || !t.mediaStreamTrack) {
      t.detach(backView.video)
      backView.wait.hidden = false
      backView.wait.textContent = 'Waiting for the returned video…'
      return
    }
    t.attach(backView.video)
    backView.wait.hidden = true
  }

  const takeTrack = (t: RemoteTrack): void => {
    // 받는 오디오(방 슬롯)는 소리를 내지 않는다 — 내 말이 실시간으로 다시 나오는 하울링 고리를 끊는다
    if (t.kind === 'audio') { t.volume = 0; return }
    if (t.userId !== userId || back1 === t) return
    back1?.detach(backView.video)
    back1 = t
    offs.push(t.on('active', () => attachBack(t)), t.on('ended', () => {
      if (back1 !== t) return
      t.detach(backView.video)
      back1 = null
      backView.wait.hidden = false
      backView.wait.textContent = 'Waiting for the returned video…'
      draw()
    }))
    attachBack(t)
    applyCap(cap).catch(() => undefined)
    draw()
  }

  const poll = async (): Promise<void> => {
    const now = performance.now()
    if (cam) {
      const report = await cam.getStats().catch(() => null)
      const rows: OutRow[] = []
      report?.forEach((s: Record<string, unknown>) => {
        if (s['type'] !== 'outbound-rtp' || s['kind'] !== 'video') return
        const rid = typeof s['rid'] === 'string' ? s['rid'] : '—'
        const bytes = num(s['bytesSent'])
        const prev = prevBytes.get(rid)
        const kbps = bytes !== null && prev && bytes >= prev.bytes && now > prev.t ? ((bytes - prev.bytes) * 8) / (now - prev.t) : null
        if (bytes !== null) prevBytes.set(rid, { bytes, t: now })
        rows.push({
          rid, active: typeof s['active'] === 'boolean' ? s['active'] : null,
          w: num(s['frameWidth']), h: num(s['frameHeight']), fps: num(s['framesPerSecond']), kbps,
          limit: typeof s['qualityLimitationReason'] === 'string' ? s['qualityLimitationReason'] : null,
        })
      })
      outRows = rows.sort((a, b) => (RID_RANK[b.rid] ?? -1) - (RID_RANK[a.rid] ?? -1))
    }
    const t = back1
    if (t) {
      const report = await t.getStats().catch(() => null)
      let v: InVideo = { w: null, h: null, fps: null }
      report?.forEach((s: Record<string, unknown>) => {
        if (s['type'] === 'inbound-rtp' && s['kind'] === 'video') v = { w: num(s['frameWidth']), h: num(s['frameHeight']), fps: num(s['framesPerSecond']) }
      })
      inVideo = v
    } else inVideo = { w: null, h: null, fps: null }
    if (switching && now - switching.at > SWITCH_WAIT_MS) { switching = null; switchText = 'no change' }
    layer = matchLayer(inVideo.h, outRows, cap)
    dash.noteLayer(layer)
    if (!closed) draw()
  }
  const timer = setInterval(() => { void poll() }, POLL_MS)
  offs.push(() => clearInterval(timer))
  draw()

  const deviceText = (e: unknown): string => (e instanceof OxLensError && e.category === 'device'
    ? "Can't use the camera. Allow camera access for this site in your browser, then join again."
    : `Couldn't turn on the camera — ${e instanceof OxLensError ? e.name : String(e)}`)

  // 이 클라이언트의 연결 · 받는 트랙은 계기판 말 앞뒤 손실 잼에서 뺀다(같은 되울림의 사본)
  const foreignTap = foreignClient(() => rxRoom ? rxRoom.tracks.map((t) => t.mediaStreamTrack) : [])
  offs.push(() => foreignTap.release())
  if (ticket.diag) { try { offs.push(startVideoDiag({ client, room, userId, demo: 'echo' })) } catch (e) { console.warn('[diag] 영상 진단을 시작하지 못함', e) } }

  const started = (async () => {
    try {
      // 처음엔 발행 · 다시 켤 때는 음소거를 푼다(SDK 가 같은 장치로 다시 잡는다)
      cam = await camera.on()
      if (closed) return
      mineView.video.srcObject = new MediaStream([cam.mediaStreamTrack])
      mineView.wait.hidden = true
      void camSwitch.refresh()
      offs.push(cam.on('ended', () => { cam = null; mineView.video.srcObject = null; mineView.wait.hidden = false; mineView.wait.textContent = 'Camera turned off'; void camSwitch.refresh(); draw() }))
    } catch (e) {
      mineView.wait.textContent = 'No camera'
      fail(deviceText(e))
      return
    }
    // 받는 쪽 — 같은 방에 두 번째 참가자로 든다(듣기 · 발행 없음)
    const peer = ticket.peer
    if (!peer) { fail("Couldn't set up the returned video — the app server sent no receiver token"); return }
    try {
      const c = createClient({ base: ticket.base, token: peer.token, statsIntervalMs: STATS_INTERVAL_MS, adaptiveStream: false })
      rx = c
      offs.push(dash.attachPeer(c))
      offs.push(c.on('tokenRequired', () => { void j.renew().then((n) => { if (n.peer) c.setToken(n.peer.token) }).catch(() => undefined) }))
      offs.push(c.on('closed', (e) => { if (!e.retryable) fail(`Returned video disconnected — ${e.code} ${e.name}`) }))
      const r = await foreignTap.claim((async () => {
        try {
          await c.connect()
        } catch (e) {
          if (!(e instanceof OxLensError && e.code === 2003)) throw e
          const n = await j.renew()
          if (n.peer) c.setToken(n.peer.token)
          await c.connect()
        }
        if (closed) return null
        const joined = await c.join(ticket.roomId, { mode: 'listen' })
        joined.audio.setMuted(true)
        return joined
      })())
      if (!r) return
      rxRoom = r
      if (closed) return
      r.tracks.forEach(takeTrack)
      offs.push(r.on('track', takeTrack))
    } catch (e) {
      fail(`Couldn't receive the returned video — ${e instanceof OxLensError ? `${e.code} ${e.name}` : String(e)}`)
    }
  })()

  return async () => {
    closed = true
    await started
    offs.forEach((off) => off())
    dash.noteLayer(null)
    back1?.detach(backView.video)
    mineView.video.srcObject = null
    const c = rx
    const r = rxRoom
    rx = null; rxRoom = null; back1 = null; cam = null
    // 카메라는 발행을 둔 채 끄고(muted — SDK 가 캡처를 멈춘다) 받는 쪽은 방을 나가 닫는다 — 음성 에코는 그대로 이어진다
    await Promise.all([
      camera.off().catch(() => undefined),
      (r ? r.leave().catch(() => undefined) : Promise.resolve()).finally(() => c?.close().catch(() => undefined)),
    ])
  }
}

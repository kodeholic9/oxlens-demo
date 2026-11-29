// author: kodeholic (powered by Claude)
// ⑤ 영상 에코 — 내 카메라를 simulcast 로 발행하고, 같은 페이지의 두 번째 클라이언트(수신 전용)가 SFU 에서 그 영상을 받아 바로 옆에 보인다.
// · 화면 폭과 상관없이(폰 포함) 두 영상을 좌우로 같은 크기 · 같은 비율로 둔다 — 눈으로 지연 · 화질을 견주게(부장님 20261129 「좌/우로 보이게 해야 모바일에서는 비교가 가능」).
//   칸 비율은 내 카메라 원본 비율을 따른다(세로로 든 폰이면 세로 칸 둘). 층 상태 표 · 층 고르기는 두 영상 아래.
// · 봇 없이 한다(context 202611/20261129a §5 ⑤). 자기 트랙은 구독할 수 없으므로(연:TRK.C.any.mine_other) 앱 서버가 같은 방에 `receiver-<코드>` 토큰을 하나 더 낸다.
// · 받을 층은 받는 쪽이 RemoteTrack.setLayer 로 고른다 — 값은 상한이고 실제 층은 SFU 가 고른다(연:RULE-SUB-LAYER-PROC).
//   받는 쪽 클라이언트는 adaptiveStream 을 끈다: 켜 두면 SDK 가 보기의 가시성 · 크기로 setLayer 를 대신 내서 손으로 고른 층을 덮는다(SDK 정의서 §10 attach).
//   Auto = 상한 없음(가장 높은 층까지 · SFU 가 대역을 보고 고른다) · h / m / l = 그 층을 상한으로.
// · 보내는 쪽 rid 별 상태는 LocalTrack.getStats() 의 outbound-rtp(active · 해상도 · FPS · qualityLimitationReason), 받는 쪽은 RemoteTrack.getStats() 의 inbound-rtp.
//   받는 영상이 어느 rid 인지는 받는 해상도를 보내는 rid 해상도와 맞대어 정한다(서버가 rid 를 알려 주지 않는다).
// 값은 SDK 공개 표면만 쓴다.
import { createClient, OxLensError, type LocalTrack, type OxLensClient, type RemoteTrack, type Room } from '@oxlens/sdk'
import { el } from '../chrome'
import { CameraSwitch } from './camswitch'
import { mountDemo, type Joined } from './shell'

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

function videoEcho(j: Joined): () => void {
  const { client, ticket, userId, slot, dash } = j
  const offs: (() => void)[] = []
  const err = el('p', 'error')
  err.setAttribute('role', 'alert')
  err.hidden = true
  const fail = (text: string | null): void => { err.hidden = text === null; err.textContent = text ?? '' }

  // 두 영상 — 좌: 내 카메라 미리보기 · 우: SFU 를 거쳐 돌아온 영상. 같은 칸 크기
  const mine = el('section', 'vecho-side mine')
  const mineView = videoFrame('내 카메라 미리보기')
  mineView.wait.textContent = '카메라를 켜는 중…'
  mine.append(el('h2', '', '내 카메라'), mineView.box)
  const back = el('section', 'vecho-side back')
  const backView = videoFrame('SFU 를 거쳐 돌아온 영상')
  backView.wait.textContent = '돌아오는 영상을 기다리는 중…'
  back.append(el('h2', '', '돌아온 영상'), backView.box)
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
  seg.setAttribute('aria-label', '받을 층')
  const capBtns = new Map<Cap, HTMLButtonElement>()
  for (const c of CAPS) {
    const b = el('button', '', CAP_TEXT[c])
    b.type = 'button'
    b.dataset['cap'] = c
    b.setAttribute('role', 'radio')
    capBtns.set(c, b)
    seg.append(b)
  }
  const help = el('p', 'muted vecho-help', 'h · m · l 을 고르면 그 층까지만 받습니다. Auto 는 상한 없이 SFU 가 대역을 보고 고릅니다.')
  const got = el('section', 'vecho-panel received')
  got.append(el('h3', 'vecho-sub', '받을 층'), seg, help, el('h3', 'vecho-sub', 'Received'), recv)

  const grid = el('div', 'vecho')
  grid.append(mine, back)
  const note = el('p', 'muted vecho-note', '왼쪽은 내 카메라, 오른쪽은 SFU 를 거쳐 돌아온 같은 영상입니다. 좌우 반전 없이 원본 비율 그대로 보입니다.')
  const detail = el('div', 'vecho-detail')
  detail.append(got, sent)
  const host = el('div', 'vecho-host')
  host.append(grid, note, detail)
  slot.append(err, host)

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
      : [(() => { const tr = el('tr'); const td = el('td', 'muted', cam ? '보내기 시작을 기다리는 중' : '—'); td.colSpan = 6; tr.append(td); return tr })()]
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
      fail(`층을 바꾸지 못했습니다 — ${e instanceof OxLensError ? e.name : String(e)}`)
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
      backView.wait.textContent = '돌아오는 영상을 기다리는 중…'
      return
    }
    t.attach(backView.video)
    backView.wait.hidden = true
  }

  const takeTrack = (t: RemoteTrack): void => {
    if (t.kind !== 'video' || t.userId !== userId || back1 === t) return
    back1?.detach(backView.video)
    back1 = t
    offs.push(t.on('active', () => attachBack(t)), t.on('ended', () => {
      if (back1 !== t) return
      t.detach(backView.video)
      back1 = null
      backView.wait.hidden = false
      backView.wait.textContent = '돌아오는 영상을 기다리는 중…'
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
    ? '카메라를 쓸 수 없습니다. 브라우저에서 이 사이트의 카메라 사용을 허용한 뒤 다시 들어와 주세요.'
    : `카메라를 켜지 못했습니다 — ${e instanceof OxLensError ? e.name : String(e)}`)

  void (async () => {
    try {
      cam = await client.media.enableCamera({ simulcast: true })
      if (closed) return
      mineView.video.srcObject = new MediaStream([cam.mediaStreamTrack])
      mineView.wait.hidden = true
      void camSwitch.refresh()
      offs.push(cam.on('ended', () => { cam = null; mineView.video.srcObject = null; mineView.wait.hidden = false; mineView.wait.textContent = '카메라가 꺼졌습니다'; void camSwitch.refresh(); draw() }))
    } catch (e) {
      mineView.wait.textContent = '카메라 없음'
      fail(deviceText(e))
      return
    }
    // 받는 쪽 — 같은 방에 두 번째 참가자로 든다(듣기 · 발행 없음)
    const peer = ticket.peer
    if (!peer) { fail('돌아오는 영상을 받을 준비를 하지 못했습니다 — 앱 서버가 받는 쪽 토큰을 주지 않았습니다'); return }
    try {
      const c = createClient({ base: ticket.base, token: peer.token, statsIntervalMs: STATS_INTERVAL_MS, adaptiveStream: false })
      rx = c
      offs.push(dash.attachPeer(c))
      offs.push(c.on('tokenRequired', () => { void j.renew().then((n) => { if (n.peer) c.setToken(n.peer.token) }).catch(() => undefined) }))
      offs.push(c.on('closed', (e) => { if (!e.retryable) fail(`돌아오는 영상의 연결이 끊겼습니다 — ${e.code} ${e.name}`) }))
      try {
        await c.connect()
      } catch (e) {
        if (!(e instanceof OxLensError && e.code === 2003)) throw e
        const n = await j.renew()
        if (n.peer) c.setToken(n.peer.token)
        await c.connect()
      }
      if (closed) return
      const r = await c.join(ticket.roomId, { mode: 'listen' })
      rxRoom = r
      if (closed) return
      r.tracks.forEach(takeTrack)
      offs.push(r.on('track', takeTrack))
    } catch (e) {
      fail(`돌아오는 영상을 받지 못했습니다 — ${e instanceof OxLensError ? `${e.code} ${e.name}` : String(e)}`)
    }
  })()

  return () => {
    closed = true
    offs.forEach((off) => off())
    back1?.detach(backView.video)
    mineView.video.srcObject = null
    const c = rx
    const r = rxRoom
    rx = null; rxRoom = null; back1 = null
    void (r ? r.leave().catch(() => undefined) : Promise.resolve()).finally(() => void c?.close().catch(() => undefined))
  }
}

mountDemo('video-echo', { onJoined: videoEcho, dash: 'video-echo' })

// author: kodeholic (powered by Claude)
// 영상 격자 — 사람마다 칸 하나(이름 · 영상 · 마이크/카메라 꺼짐 표시). 음성무전의 전이중 영상과 화상회의가 같이 쓴다.
// 받는 영상은 RemoteTrack.attach(video) 로 붙인다 — 줄(mid)이 바뀌어 mediaStreamTrack 이 갈리면 SDK 가 다시 붙인다(SDK:RULE-PUB-DUPLEX-SWITCH 「상대가 보는 것」).
// 칸 모양은 원본과 무관하게 한 가지다(좁은 화면 3:4 · 넓은 화면 16:9 — style.css). 원본은 칸 안에 잘라 채우지 않고 맞춰 넣는다(contain) —
// 세로 원본을 가로 칸에 잘라 채우면 가운데 4 할만 보이고 2 배 넘게 확대돼 뭉개져 보였다(20261129). 원본 모양을 칸에 그대로 쓰면 격자가 길쭉해 어색했다(20261129 부장님).
// 원본과 칸 모양이 다르면 남는 곳을 같은 영상을 흐리게 깔아 채운다(.tile-bg — 같은 MediaStream 을 요소 하나 더에 붙인다 · 받는 디코딩은 그대로 하나다).
// 주소에 ?blur=0 이면 흐린 바탕 없이 검은 띠(그리기 비용 A/B — diag/video.ts 가 페이지 fps · 긴 프레임 · 버린 프레임을 남긴다).
// 칸을 누르면 그 칸만 원본 모양 그대로 한 줄을 다 써서 크게 보인다(다시 누르면 돌아간다 · 음성무전 줄은 없음).
// ★화면 밖 칸 — SDK adaptiveStream 은 안 보이는 칸을 paused 로 요청하고, 서버는 paused 트랙의 줄을 내리며(연:RULE-SUB-FILL 「줄을 원하는 트랙 = paused:false」),
//   SDK 는 줄을 잃은 핸들을 끝낸다(ended · SDK 정의서 §10 정체성 표 — 요소 관찰도 같이 끝난다). 그러면 다시 받자고 할 쪽이 없어 칸이 굳는다(20261129 늦게 든 폰의 셋째 칸).
//   그래서 trackUnreachable 로 온 「있는데 지금 안 받는 영상」은 칸(크기 · 자리)을 남겨 「영상 불러오는 중」으로 두고, 칸을 이 파일의 IntersectionObserver 로 보다가
//   보이면 그 트랙의 마지막 핸들로 setLayer({ paused: false }) 를 요청한다 — 서버가 줄을 다시 주면 새 핸들이 track 으로 오고 attach 가 SDK 관찰을 다시 건다.
//   「카메라 꺼짐」은 상대가 끈 것(muted)이거나 영상 트랙이 아예 없을 때만이다.
// 내 영상은 LocalTrack.mediaStreamTrack 을 그대로 비춘다(소리 없음). 좌우 반전은 전면(또는 방향을 모르는) 카메라일 때만 — 후면 카메라는 반전하지 않는다(업계 관례).
import type { LocalTrack, RemoteInfo, RemoteTrack, Room } from '@oxlens/sdk'
import { el } from '../chrome'
import { currentFacing } from './camswitch'

const BLUR = (() => { try { return new URLSearchParams(location.search).get('blur') !== '0' } catch { return true } })()
/** 원본과 칸의 가로세로 비가 이만큼 넘게 다르면 흐린 바탕을 깐다 */
const FILL_TOLERANCE = 0.06

interface Tile {
  readonly box: HTMLElement
  readonly video: HTMLVideoElement
  readonly bg: HTMLVideoElement
  readonly face: HTMLElement
  readonly badges: HTMLElement
  remote: RemoteTrack | null
  videoOff: boolean
  micOff: boolean
  /** 있는데 지금 안 받는 영상(줄 없음) — 보이면 이 핸들로 다시 받자고 한다 */
  waking: RemoteTrack | null
  /** 마지막으로 본 원본 모양 — 불러오는 동안 칸 모양을 유지한다 */
  ar: string | null
  visible: boolean
  /** 보이는 동안 다시 받자고 한 횟수 — 넘으면 트랙이 그사이 내려간 것으로 보고 「영상 없음」(끝난 핸들에는 더 올 사건이 없다) */
  wakes: number
  lost: boolean
  /** 기다리는 트랙을 상대가 껐다(끝난 핸들에도 muted 는 온다) — 「카메라 꺼짐」으로 보이고 기다림은 그대로 */
  wakingMuted: boolean
}

const WAKE_RETRY_MS = 3000
const WAKE_TRIES = 4

export class Tiles {
  readonly root = el('div', 'tiles')
  private readonly tiles = new Map<string, Tile>()
  private readonly watched = new Set<string>()
  private readonly offs: (() => void)[] = []
  private localAction: HTMLElement | null = null
  /** track_id → 마지막 핸들(끝난 것 포함) — trackUnreachable 은 정체만 싣는다 */
  private readonly handles = new Map<string, RemoteTrack>()
  /** 끝난 핸들 — 그 뒤에도 SDK 가 같은 핸들에 muted 를 내므로 살아 있는 트랙으로 붙이지 않는다 */
  private readonly dead = new WeakSet<RemoteTrack>()
  /** 사람마다 마지막 원본 모양 — 칸을 지웠다 다시 지어도(음성무전 줄) 같은 모양으로 시작한다 */
  private readonly lastAr = new Map<string, string>()
  private readonly io: IntersectionObserver | null = typeof IntersectionObserver === 'function'
    ? new IntersectionObserver((es) => { for (const e of es) this.onSeen(e.target as HTMLElement, e.isIntersecting) })
    : null
  private wakeTimer: ReturnType<typeof setInterval> | null = null
  /** 칸 크기가 바뀌면 흐린 바탕이 필요한지 다시 본다 */
  private readonly ro: ResizeObserver | null = typeof ResizeObserver === 'function'
    ? new ResizeObserver((es) => { for (const e of es) { const t = [...this.tiles.values()].find((x) => x.box === e.target); if (t) this.fill(t) } })
    : null

  /** keepEmpty = 영상이 없어도 사람 칸을 둔다(화상회의) · strip = 작은 칸을 가로 한 줄로(음성무전 — PTT 버튼이 화면 밖으로 밀리지 않게) */
  constructor(private readonly me: string, private readonly opts: { keepEmpty: boolean; strip?: boolean }) {
    this.root.dataset['count'] = '0'
    if (opts.strip) this.root.classList.add('strip')
  }

  /** 방의 받는 개인 트랙을 따라간다 — 지금 있는 것과 새로 오는 것 */
  follow(room: Room, onChange: () => void = () => undefined): void {
    const take = (t: RemoteTrack): void => {
      if (t.type !== 'individual' || this.watched.has(t.id)) return
      this.watched.add(t.id)
      this.handles.set(t.id, t)
      const sync = (): void => { this.syncRemote(t); onChange() }
      this.offs.push(t.on('active', sync), t.on('muted', sync), t.on('ended', () => { this.dead.add(t); this.watched.delete(t.id); this.dropRemote(t); onChange() }))
      sync()
    }
    if (this.opts.keepEmpty) for (const p of room.participants) if (p.participantType !== 'bot') this.tile(p.userId)
    room.tracks.forEach(take)
    this.offs.push(room.on('track', take))
    this.offs.push(room.on('trackUnreachable', (info) => { this.unreachable(info); onChange() }))
    this.offs.push(room.on('participants', (list) => {
      // 나간 사람의 칸은 거둔다(트랙 ended 가 먼저 오지 않는 경우까지)
      const here = new Set(list.map((p) => p.userId))
      for (const id of [...this.tiles.keys()]) if (id !== this.me && !here.has(id)) this.remove(id)
      if (this.opts.keepEmpty) for (const p of list) if (p.participantType !== 'bot') this.tile(p.userId)
      onChange()
    }))
  }

  /** 내 칸 — 카메라가 없으면 null(칸은 keepEmpty 일 때만 남는다) */
  setLocal(cam: LocalTrack | null, o: { videoOff?: boolean; micOff?: boolean } = {}): void {
    if (!cam && !this.opts.keepEmpty) { this.remove(this.me); return }
    const t = this.tile(this.me)
    t.box.classList.add('mine')
    const want = cam ? cam.mediaStreamTrack : null
    const cur = t.video.srcObject instanceof MediaStream ? t.video.srcObject.getVideoTracks()[0] ?? null : null
    if (want !== cur) t.video.srcObject = want ? new MediaStream([want]) : null
    this.syncBg(t)
    t.box.dataset['mirror'] = currentFacing(want) === 'back' ? 'off' : 'on'
    if (this.localAction && this.localAction.parentElement !== t.box) t.box.append(this.localAction)
    t.videoOff = !cam || (o.videoOff ?? false)
    t.micOff = o.micOff ?? false
    this.paint(t)
  }

  /** 내 칸 위에 얹을 조작(카메라 전환 버튼) — null 이면 뗀다 */
  setLocalAction(node: HTMLElement | null): void {
    if (this.localAction && this.localAction !== node) this.localAction.remove()
    this.localAction = node
    const t = this.tiles.get(this.me)
    if (node && t) t.box.append(node)
  }

  /** 사람 칸의 마이크 꺼짐 표시(받는 소리 트랙의 muted) */
  setMicOff(userId: string, off: boolean): void {
    const t = this.tiles.get(userId)
    if (!t) return
    t.micOff = off
    this.paint(t)
  }

  /** 영상이 보이는 칸 수(받는 쪽 확인용) */
  get showing(): number { return [...this.tiles.values()].filter((t) => !t.videoOff).length }

  dispose(): void {
    this.io?.disconnect()
    this.ro?.disconnect()
    if (this.wakeTimer) { clearInterval(this.wakeTimer); this.wakeTimer = null }
    this.offs.forEach((off) => off())
    this.offs.length = 0
    for (const id of [...this.tiles.keys()]) this.remove(id)
    this.watched.clear()
  }

  private syncRemote(t: RemoteTrack): void {
    const id = t.userId
    if (!id || id === this.me) return
    if (this.dead.has(t)) {
      const w = this.tiles.get(id)
      if (w && w.waking === t) {
        w.wakingMuted = t.muted === true
        this.paint(w)
        // 기다리던 사이 다시 켰다 — 보이는 칸이면 3초 주기를 기다리지 않고 바로 다시 받자고 한다
        if (!w.wakingMuted && w.visible) this.wake(w)
      }
      return
    }
    if (t.kind === 'audio') {
      if (this.opts.keepEmpty) this.tile(id)
      this.setMicOff(id, !t.active || t.muted === true)
      return
    }
    if (!t.active) { this.dropRemote(t); return }
    const tile = this.tile(id)
    tile.waking = null
    tile.wakes = 0
    tile.lost = false
    tile.wakingMuted = false
    if (tile.remote !== t) {
      tile.remote?.detach(tile.video)
      tile.remote = t
      t.attach(tile.video)
      this.syncBg(tile)
    }
    tile.videoOff = t.muted === true
    this.paint(tile)
  }

  private dropRemote(t: RemoteTrack): void {
    const id = t.userId
    if (!id || t.kind !== 'video') return
    const tile = this.tiles.get(id)
    if (!tile || tile.remote !== t) return
    t.detach(tile.video)
    tile.remote = null
    tile.videoOff = true
    if (this.opts.keepEmpty) this.paint(tile)
    else this.remove(id)
  }

  /** 있는데 지금 안 받는 영상 — 칸을 남기고 「영상 불러오는 중」 · 보이면 다시 받자고 한다 */
  private unreachable(info: RemoteInfo): void {
    if (info.kind !== 'video' || info.type !== 'individual' || !info.userId || info.userId === this.me) return
    const h = this.handles.get(info.id)
    if (!h) return
    const tile = this.tile(info.userId)
    if (tile.remote && tile.remote !== h) return
    tile.remote = null
    tile.waking = h
    tile.wakes = 0
    tile.lost = false
    tile.wakingMuted = h.muted === true
    tile.videoOff = false
    this.paint(tile)
    if (tile.visible) this.wake(tile)
    this.wakeTimer ??= setInterval(() => { for (const t of this.tiles.values()) if (t.waking && t.visible) this.wake(t) }, WAKE_RETRY_MS)
  }

  private onSeen(box: HTMLElement, visible: boolean): void {
    const t = [...this.tiles.values()].find((x) => x.box === box)
    if (!t) return
    t.visible = visible
    if (visible && t.waking) this.wake(t)
  }

  private wake(t: Tile): void {
    if (!t.waking) return
    if (++t.wakes > WAKE_TRIES) {
      const id = t.box.dataset['user'] ?? ''
      t.waking = null
      t.videoOff = true
      t.lost = true
      if (this.opts.keepEmpty) this.paint(t)
      else this.remove(id)
      return
    }
    t.waking.setLayer({ paused: false }).catch(() => undefined)
  }

  private tile(userId: string): Tile {
    const have = this.tiles.get(userId)
    if (have) return have
    const box = el('figure', 'tile')
    box.dataset['user'] = userId
    const video = el('video')
    video.autoplay = true
    video.muted = true
    video.playsInline = true
    video.setAttribute('playsinline', '')
    const bg = el('video', 'tile-bg')
    bg.autoplay = true
    bg.muted = true
    bg.playsInline = true
    bg.setAttribute('playsinline', '')
    bg.setAttribute('aria-hidden', 'true')
    bg.tabIndex = -1
    const face = el('div', 'tile-face', (userId[0] ?? '?').toUpperCase())
    face.setAttribute('aria-hidden', 'true')
    const cap = el('figcaption')
    const badges = el('span', 'tile-badges')
    cap.append(el('span', 'tile-name', userId === this.me ? `${userId} (you)` : userId), badges)
    box.append(bg, video, face, cap)
    const t: Tile = { box, video, bg, face, badges, remote: null, videoOff: true, micOff: false, waking: null, ar: this.lastAr.get(userId) ?? null, visible: false, wakes: 0, lost: false, wakingMuted: false }
    this.io?.observe(box)
    this.ro?.observe(box)
    const shape = (): void => { this.shape(t); this.syncBg(t) }
    video.addEventListener('loadedmetadata', shape)
    video.addEventListener('resize', shape)
    video.addEventListener('emptied', () => { this.syncBg(t); this.paint(t) })
    video.addEventListener('loadeddata', () => this.paint(t))
    // 누르면 원본 모양 그대로 크게(격자만 · 칸 위 단추는 그 단추의 일)
    if (!this.opts.strip) box.addEventListener('click', (e) => {
      if ((e.target as HTMLElement).closest('button')) return
      const on = !box.classList.contains('zoom')
      for (const x of this.tiles.values()) x.box.classList.remove('zoom')
      box.classList.toggle('zoom', on)
      this.fill(t)
    })
    this.tiles.set(userId, t)
    if (userId === this.me) this.root.prepend(box)
    else this.root.append(box)
    this.root.dataset['count'] = String(this.tiles.size)
    this.paint(t)
    return t
  }

  private remove(userId: string): void {
    const t = this.tiles.get(userId)
    if (!t) return
    this.io?.unobserve(t.box)
    this.ro?.unobserve(t.box)
    t.remote?.detach(t.video)
    t.video.srcObject = null
    t.bg.srcObject = null
    t.box.remove()
    this.tiles.delete(userId)
    this.root.dataset['count'] = String(this.tiles.size)
  }

  /** 원본 모양을 칸에 — 그림이 없는 동안(꺼짐 · 다시 받는 중)은 마지막 모양을 그대로 둬 자리가 출렁이지 않게 한다. 한 번도 그림이 없었으면 기본 모양 */
  private shape(t: Tile): void {
    const w = t.video.videoWidth, h = t.video.videoHeight
    if (!t.videoOff && t.waking === null && w && h) {
      t.ar = `${w} / ${h}`
      this.lastAr.set(t.box.dataset['user'] ?? '', t.ar)
    }
    if (t.ar) {
      // --ar · --arn 은 크게 보기(.zoom)만 쓴다 — 격자의 칸 모양은 원본과 무관하다
      const [aw, ah] = t.ar.split('/').map(Number)
      t.box.style.setProperty('--ar', t.ar)
      t.box.style.setProperty('--arn', String((aw ?? 16) / (ah || 9)))
      t.box.dataset['shape'] = (ah ?? 0) > (aw ?? 0) ? 'portrait' : 'landscape'
    } else { t.box.style.removeProperty('--ar'); t.box.style.removeProperty('--arn'); delete t.box.dataset['shape'] }
    this.fill(t)
  }

  /** 흐린 바탕은 원본과 칸 모양이 다를 때만(그릴 것이 있을 때만) — 같으면 contain 이 칸을 다 채운다 */
  private fill(t: Tile): void {
    const w = t.video.videoWidth, h = t.video.videoHeight
    const bw = t.box.clientWidth, bh = t.box.clientHeight
    const need = BLUR && t.box.dataset['video'] === 'on' && !!w && !!h && !!bw && !!bh && Math.abs((w / h) / (bw / bh) - 1) > FILL_TOLERANCE
    t.box.dataset['fill'] = need ? 'blur' : ''
    if (need) this.syncBg(t)
    else if (t.bg.srcObject) t.bg.srcObject = null
  }

  /** 흐린 바탕 요소에 같은 MediaStream — SDK 가 다시 붙여 srcObject 가 바뀌면 따라간다. SDK 는 이 요소를 모른다(관찰 · 층 고르기는 앞 요소만) */
  private syncBg(t: Tile): void {
    if (t.box.dataset['fill'] !== 'blur') return
    const so = t.video.srcObject
    if (t.bg.srcObject !== so) t.bg.srcObject = so
  }

  private paint(t: Tile): void {
    const off = t.videoOff || (t.waking !== null && t.wakingMuted)
    // 다시 받아 붙였는데 첫 프레임 전(readyState < HAVE_CURRENT_DATA)도 「불러오는 중」 — 그 사이 뱃지 없는 검은 칸이 보이지 않게
    const loading = !off && (t.waking !== null || t.video.readyState < 2)
    t.box.dataset['video'] = loading ? 'loading' : off ? 'off' : 'on'
    this.shape(t)
    // ★video 요소는 숨기지 않는다 — 숨기면(display:none) SDK adaptiveStream 이 「안 보임」으로 보고 paused 를 요청해 서버가 줄을 내린다.
    //   카메라 꺼짐 동안 0.5초마다 내림 · 다시 받기가 돌고(20261129 실측), 예전에는 다시 켜도 재개할 길이 없어 뱃지 없는 검은 칸이 됐다.
    //   꺼짐 · 불러오는 중은 불투명한 얼굴 칸(.tile-face)이 요소를 덮는다 — 요소의 자리 · 크기 · 가시성은 그대로다.
    t.face.hidden = !off && !loading
    t.video.hidden = false
    const b: string[] = []
    if (t.micOff) b.push('Mic off')
    if (off && this.opts.keepEmpty) b.push(t.lost ? 'No video' : 'Camera off')
    t.badges.textContent = b.join(' · ')
    t.box.dataset['note'] = loading ? 'Loading video' : ''
    t.box.dataset['track'] = t.remote?.id ?? t.waking?.id ?? ''
  }
}

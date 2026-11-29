// author: kodeholic (powered by Claude)
// 영상 격자 — 사람마다 칸 하나(이름 · 영상 · 마이크/카메라 꺼짐 표시). 음성무전의 전이중 영상과 화상회의가 같이 쓴다.
// 받는 영상은 RemoteTrack.attach(video) 로 붙인다 — 줄(mid)이 바뀌어 mediaStreamTrack 이 갈리면 SDK 가 다시 붙인다(SDK:RULE-PUB-DUPLEX-SWITCH 「상대가 보는 것」).
// 칸 모양은 원본 모양을 따른다(video 의 videoWidth/videoHeight · resize 사건 — 폰을 돌리면 같이 바뀐다). 세로 원본을 가로 칸에 잘라 채우면 가운데 4 할만 보이고
// 2 배 넘게 확대돼 화질이 뭉개져 보였다(20261129 폰 → PC). 칸 안은 contain — 높이 상한에 걸려도 자르지 않고 남는 곳은 비운다.
// 내 영상은 LocalTrack.mediaStreamTrack 을 그대로 비춘다(소리 없음). 좌우 반전은 전면(또는 방향을 모르는) 카메라일 때만 — 후면 카메라는 반전하지 않는다(업계 관례).
import type { LocalTrack, RemoteTrack, Room } from '@oxlens/sdk'
import { el } from '../chrome'
import { currentFacing } from './camswitch'

interface Tile {
  readonly box: HTMLElement
  readonly video: HTMLVideoElement
  readonly face: HTMLElement
  readonly badges: HTMLElement
  remote: RemoteTrack | null
  videoOff: boolean
  micOff: boolean
}

export class Tiles {
  readonly root = el('div', 'tiles')
  private readonly tiles = new Map<string, Tile>()
  private readonly watched = new Set<string>()
  private readonly offs: (() => void)[] = []
  private localAction: HTMLElement | null = null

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
      const sync = (): void => { this.syncRemote(t); onChange() }
      this.offs.push(t.on('active', sync), t.on('muted', sync), t.on('ended', () => { this.watched.delete(t.id); this.dropRemote(t); onChange() }))
      sync()
    }
    if (this.opts.keepEmpty) for (const p of room.participants) if (p.participantType !== 'bot') this.tile(p.userId)
    room.tracks.forEach(take)
    this.offs.push(room.on('track', take))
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
    this.offs.forEach((off) => off())
    this.offs.length = 0
    for (const id of [...this.tiles.keys()]) this.remove(id)
    this.watched.clear()
  }

  private syncRemote(t: RemoteTrack): void {
    const id = t.userId
    if (!id || id === this.me) return
    if (t.kind === 'audio') {
      if (this.opts.keepEmpty) this.tile(id)
      this.setMicOff(id, !t.active || t.muted === true)
      return
    }
    if (!t.active) { this.dropRemote(t); return }
    const tile = this.tile(id)
    if (tile.remote !== t) {
      tile.remote?.detach(tile.video)
      tile.remote = t
      t.attach(tile.video)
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
    const face = el('div', 'tile-face', (userId[0] ?? '?').toUpperCase())
    face.setAttribute('aria-hidden', 'true')
    const cap = el('figcaption')
    const badges = el('span', 'tile-badges')
    cap.append(el('span', 'tile-name', userId === this.me ? `${userId} (나)` : userId), badges)
    box.append(video, face, cap)
    const t: Tile = { box, video, face, badges, remote: null, videoOff: true, micOff: false }
    const shape = (): void => this.shape(t)
    video.addEventListener('loadedmetadata', shape)
    video.addEventListener('resize', shape)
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
    t.remote?.detach(t.video)
    t.video.srcObject = null
    t.box.remove()
    this.tiles.delete(userId)
    this.root.dataset['count'] = String(this.tiles.size)
  }

  /** 원본 모양을 칸에 — 영상이 꺼져 있으면 기본 모양으로 돌린다 */
  private shape(t: Tile): void {
    const w = t.video.videoWidth, h = t.video.videoHeight
    if (t.videoOff || !w || !h) {
      t.box.style.removeProperty('--ar')
      delete t.box.dataset['shape']
      return
    }
    t.box.style.setProperty('--ar', `${w} / ${h}`)
    t.box.dataset['shape'] = h > w ? 'portrait' : 'landscape'
  }

  private paint(t: Tile): void {
    t.box.dataset['video'] = t.videoOff ? 'off' : 'on'
    this.shape(t)
    t.face.hidden = !t.videoOff
    t.video.hidden = t.videoOff
    const b: string[] = []
    if (t.micOff) b.push('마이크 꺼짐')
    if (t.videoOff && this.opts.keepEmpty) b.push('카메라 꺼짐')
    t.badges.textContent = b.join(' · ')
  }
}

// author: kodeholic (powered by Claude)
// 카메라 전환(전면 ↔ 후면) — 카메라를 쓰는 데모(영상 에코 · 화상회의 · 음성무전 영상)가 같이 쓴다. 부장님 20261129 「폰에서는 카메라 방향을 바꿀수 있어야지」.
// · SDK 공개 표면만 쓴다: 장치 목록 = client.media.devices.list({ kind: 'videoinput' }) · 바꾸기 = client.media.switchDevice('videoinput', id)(산 트랙에 바로 적용 · 발행은 그대로).
// · 고를 장치: 라벨로 전면 · 후면을 가를 수 있으면 그 둘 사이를 오간다(후면이 여럿인 폰은 첫 후면). 못 가르면 장치 순서대로 돌린다. 장치가 하나면 버튼을 숨긴다.
// · switchDevice 는 새 장치를 먼저 연 뒤 옛 트랙을 멈춘다(oxlens-sdk-web src/domain/pub/local.ts switchTo). 카메라 둘을 한꺼번에 못 여는 기기에서 그게 실패하면,
//   지금 카메라 트랙을 먼저 멈추고 한 번 더 부른다. MediaStreamTrack.stop() 은 ended 사건을 내지 않으므로 SDK 의 발행 상태는 그대로다(잠깐 영상이 멈춘다).
//   그것도 실패하면 원래 장치로 되돌린다.
import { OxLensError, type LocalTrack, type OxLensClient } from '@oxlens/sdk'
import { el } from '../chrome'

export type Facing = 'front' | 'back' | null

/** 라벨로 본 방향 — Android Chrome 「camera2 1, facing front」 · iOS 「Front Camera」 · 「후면 카메라」 꼴. 모르면 null */
export function facingOf(label: string): Facing {
  if (/front|user|전면|셀카|face ?time/i.test(label)) return 'front'
  if (/back|rear|environment|후면|world/i.test(label)) return 'back'
  return null
}

/** 다음에 쓸 장치 — 전면 · 후면이 다 보이면 반대쪽 첫 장치, 아니면 목록에서 다음 장치(돌림) */
export function nextCamera(list: readonly { deviceId: string; label: string }[], curId: string | null, curFacing: Facing): string | null {
  if (list.length < 2) return null
  const front = list.filter((d) => facingOf(d.label) === 'front')
  const back = list.filter((d) => facingOf(d.label) === 'back')
  const cur = list.find((d) => d.deviceId === curId)
  const facing = curFacing ?? (cur ? facingOf(cur.label) : null)
  if (front.length && back.length && facing) return ((facing === 'front' ? back : front)[0] as { deviceId: string }).deviceId
  const i = list.findIndex((d) => d.deviceId === curId)
  return (list[(i + 1) % list.length] as { deviceId: string }).deviceId
}

/** 지금 카메라가 보는 방향 — 브라우저 getSettings().facingMode 가 먼저, 없으면 라벨 */
export function currentFacing(track: MediaStreamTrack | null): Facing {
  if (!track) return null
  const f = track.getSettings?.().facingMode
  if (f === 'user') return 'front'
  if (f === 'environment') return 'back'
  return facingOf(track.label)
}

export class CameraSwitch {
  readonly button = el('button', 'cam-switch')
  private list: MediaDeviceInfo[] = []
  private busy = false
  private readonly offs: (() => void)[] = []

  /**
   * cam = 지금 카메라 트랙(없으면 null) · switched = 바꾼 뒤(미리보기를 새 트랙으로 다시 붙이는 곳) · fail = 화면에 보일 문구(null 이면 지움)
   * switchTo = 장치 바꾸기를 데모가 직접 할 때(에코 — 트랙 주인이 external 이라 SDK switchDevice 가 듣지 않는다 · ./echocam.ts) · 없으면 SDK switchDevice
   */
  constructor(private readonly client: OxLensClient, private readonly cam: () => LocalTrack | null, private readonly switched: () => void, private readonly fail: (text: string | null) => void,
    private readonly switchTo: ((deviceId: string) => Promise<void>) | null = null) {
    this.button.type = 'button'
    this.button.innerHTML = '<svg viewBox="0 0 24 24" aria-hidden="true" width="20" height="20"><path fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" d="M4 8h3l2-3h6l2 3h3v11H4z M9.5 13a2.5 2.5 0 0 1 4.6-1.3M14.5 13a2.5 2.5 0 0 1-4.6 1.3M14.6 10.3v1.5h-1.5M9.4 15.7v-1.5h1.5"/></svg><span class="cam-switch-text">Switch camera</span>'
    this.button.setAttribute('aria-label', 'Switch camera')
    this.button.hidden = true
    const click = (): void => { void this.flip() }
    this.button.addEventListener('click', click)
    this.offs.push(() => this.button.removeEventListener('click', click))
    this.offs.push(client.media.devices.on('change', () => { void this.refresh() }))
  }

  /** 장치 목록을 다시 읽어 버튼을 보이거나 숨긴다 — 카메라를 켠 뒤(라벨이 생긴 뒤) 부른다 */
  async refresh(): Promise<void> {
    this.list = await this.client.media.devices.list({ kind: 'videoinput' }).catch(() => [])
    this.draw()
  }

  dispose(): void {
    this.offs.forEach((off) => off())
    this.offs.length = 0
    this.button.remove()
  }

  private draw(): void {
    this.button.hidden = !this.cam() || this.list.length < 2
    this.button.disabled = this.busy
    this.button.setAttribute('aria-busy', String(this.busy))
  }

  private async flip(): Promise<void> {
    const t = this.cam()
    if (!t || this.busy) return
    const curId = t.mediaStreamTrack.getSettings?.().deviceId ?? null
    const target = nextCamera(this.list, curId, currentFacing(t.mediaStreamTrack))
    if (!target || target === curId) return
    this.busy = true
    this.fail(null)
    this.draw()
    try {
      if (this.switchTo) await this.switchTo(target)
      else try {
        await this.client.media.switchDevice('videoinput', target)
      } catch (e) {
        // 카메라 둘을 한꺼번에 못 여는 기기 — 지금 것을 먼저 놓고 다시
        if (!(e instanceof OxLensError && e.category === 'device')) throw e
        this.cam()?.mediaStreamTrack.stop()
        try {
          await this.client.media.switchDevice('videoinput', target)
        } catch (e2) {
          await this.client.media.switchDevice('videoinput', curId).catch(() => undefined)
          throw e2
        }
      }
    } catch (e) {
      this.fail(`Couldn't switch camera — ${e instanceof OxLensError ? e.name : String(e)}`)
    }
    this.busy = false
    this.switched()
    this.draw()
  }
}

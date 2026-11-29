// author: kodeholic (powered by Claude)
// 에코의 카메라 — ★임시 우회(SDK 결함이 고쳐지면 걷어낸다). 결함 · 인과 · 우회 후보: context 202611/20261129a §9 「★결함(기록만 · 서버 · SDK 안 고침): 시뮬캐스트 카메라를 끄고 … 다시 켜면」 항목.
//   시뮬캐스트 카메라를 stop 한 뒤 enableCamera 로 다시 켜면 SDK 가 같은 트랜시버(같은 SSRC)를 되쓰고, 크롬은 이미 수신 보고를 받은 SSRC 에 RID 를 싣지 않아
//   서버가 새 발행과 묶지 못한다(돌아오는 영상 0 fps). 그래서 처음 한 번만 발행하고 끄고 켜기는 발행을 그대로 둔 채 장치만 놓고 다시 잡는다(부장님 20261129 「2번(불 끄고 유지)」):
//   · 끄기 = setMuted(true) 뒤 지금 카메라 트랙을 멈춘다(카메라 불이 꺼진다 · 보내는 프레임 0). MediaStreamTrack.stop() 은 ended 사건을 내지 않으므로 SDK 의 발행은 그대로다
//   · 켜기 = 같은 장치로 카메라 트랙을 새로 얻어 replaceSource 로 얹고 setMuted(false) — 발행 · SSRC · 층 구조가 그대로라 서버가 계속 안다
//   · 대가: replaceSource 를 한 뒤 트랙 주인이 external 이 되어 SDK switchDevice 가 듣지 않는다(oxlens-sdk-web src/domain/pub/local.ts switchTo 「sdk 소유만」) —
//     카메라 전환도 여기서 한다(원하는 장치로 새 트랙을 얻어 replaceSource · 옛 트랙 멈춤). SDK 소유 트랙을 앱이 멈추는 것은 SDK 계약 밖이다.
// 값은 SDK 공개 표면만 쓴다(enableCamera · LocalTrack.setMuted · replaceSource · stop · mediaStreamTrack).
import { type LocalTrack, type OxLensClient } from '@oxlens/sdk'

/** SDK 카메라 획득 기본과 같은 제약(정책 cameraCapture 1280×720 · 30 fps) — 다시 얻은 트랙도 같은 크기라 simulcast 층 구조가 맞는다 */
const CAPTURE = { width: { ideal: 1280 }, height: { ideal: 720 }, frameRate: { ideal: 30 } }

const deviceError = (e: unknown): boolean => e instanceof DOMException && ['NotReadableError', 'AbortError', 'OverconstrainedError', 'TrackStartError'].includes(e.name)

export class EchoCamera {
  private pub: LocalTrack | null = null
  /** 마지막으로 쓴 장치 — 다시 켤 때 같은 카메라(전면 · 후면)로 */
  private deviceId: string | null = null
  private live = false

  constructor(private readonly client: OxLensClient) {}

  /** 지금 켜져 있는 카메라 발행(끈 동안은 null) */
  get track(): LocalTrack | null { return this.live ? this.pub : null }

  /** 켜기 — 처음엔 발행, 그다음부터는 발행을 그대로 두고 새 장치 트랙을 얹는다 */
  async on(): Promise<LocalTrack> {
    const p = this.pub
    if (!p) {
      const t = await this.client.media.enableCamera({ simulcast: true })
      this.pub = t
      // 서버가 발행을 지웠거나 세션이 끝나 핸들이 끝나면 다음 켜기는 새로 발행한다
      t.on('ended', () => { if (this.pub === t) { this.pub = null; this.live = false } })
      this.live = true
      this.deviceId = t.mediaStreamTrack.getSettings?.().deviceId ?? null
      return t
    }
    const fresh = await this.open(this.deviceId)
    try {
      await p.replaceSource(fresh)
      await p.setMuted(false)
    } catch (e) {
      fresh.stop()
      throw e
    }
    this.live = true
    return p
  }

  /** 끄기 — 보내기를 멈추고(setMuted) 장치를 놓는다(불 꺼짐) · 발행은 그대로 */
  async off(): Promise<void> {
    const p = this.pub
    if (!p || !this.live) return
    this.live = false
    const dev = p.mediaStreamTrack
    this.deviceId = dev.getSettings?.().deviceId ?? this.deviceId
    await p.setMuted(true).catch(() => undefined)
    dev.stop()
  }

  /** 카메라 전환 — 원하는 장치로 새 트랙을 얻어 얹고 옛 트랙을 멈춘다. 카메라 둘을 한꺼번에 못 여는 기기면 지금 것을 먼저 놓고 다시(실패하면 원래 장치로 되돌림) */
  async switchTo(id: string): Promise<void> {
    const p = this.pub
    if (!p || !this.live) return
    const old = p.mediaStreamTrack
    const was = old.getSettings?.().deviceId ?? this.deviceId
    let next: MediaStreamTrack
    try {
      next = await this.open(id)
    } catch (e) {
      if (!deviceError(e)) throw e
      old.stop()
      try {
        next = await this.open(id)
      } catch (e2) {
        const back = await this.open(was).catch(() => null)
        if (back) await p.replaceSource(back).catch(() => back.stop())
        throw e2
      }
    }
    await p.replaceSource(next)
    old.stop()
    this.deviceId = id
  }

  /** 페이지를 떠날 때 — 발행을 내리고 장치를 놓는다 */
  async dispose(): Promise<void> {
    const p = this.pub
    this.pub = null
    this.live = false
    if (!p) return
    const t = p.mediaStreamTrack
    await p.stop().catch(() => undefined)
    t.stop()
  }

  private async open(deviceId: string | null): Promise<MediaStreamTrack> {
    const s = await navigator.mediaDevices.getUserMedia({ video: { ...CAPTURE, ...(deviceId ? { deviceId: { exact: deviceId } } : {}) } })
    return s.getVideoTracks()[0] as MediaStreamTrack
  }
}

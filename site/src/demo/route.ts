// author: kodeholic (powered by Claude)
// 소리 경로 — 지금 마이크 이름과(모든 기기) Android 에서는 소리 경로 고르기(자동 · 스피커 · 수화부 · 유선 이어폰 · 블루투스 · USB).
// 근거(Chromium main · Android 10 = API 29 는 CommunicationDeviceSelectorPreS):
//   · Android Chrome 의 오디오 입력 장치는 「Speakerphone」 · 「Wired headset」 · 「Headset earpiece」 · 「Bluetooth headset」 · 「USB audio」이고,
//     입력 장치를 고르면 통화 모드의 출력 경로도 같이 바뀐다 — setAudioDevice: 블루투스면 startBluetoothSco, 스피커폰이면 setSpeakerphoneOn(true), 나머지는 false.
//   · 기본값(장치를 안 고름)은 유선 > USB > 블루투스 > 스피커폰 순으로 고르고 수화부는 기본으로 고르지 않는다(selectDefaultDevice).
//   · 출력 장치 목록은 「기본값」 하나뿐 — 출력은 입력 선택이 정한다(audio_manager_android.cc GetAudioOutputDeviceNames). setSinkId 로는 못 고른다.
//   · 경로는 입력 스트림을 열 때 정해진다(MakeLowLatencyInputStream → SetCommunicationDevice). 그래서 고르기 = SDK 공개 API client.media.switchDevice('audioinput', id)
//     (산 마이크를 그 장치로 다시 잡는다). PTT 마이크가 쉬어 장치를 반납한(cold) 동안에는 SDK 가 설정만 적고 다음에 말할 때 연다.
//     SDK 는 소리 경로 API 를 따로 두지 않는다(SDK:RULE-SRC-DEVICE-WATCH 「Android 소리 경로」 — 경로 고르기 = 입력 장치 고르기) — 그래서 이 화면은 앱 몫이다.
// 장치가 빠질 때: 고른 장치가 사라지면 화면을 「자동」으로 돌리고 자동으로 다시 잡는다(앱이 든 고름이라 앱이 푼다).
//   자동인데 오디오 입력 장치가 빠지는 것은 SDK 가 다시 잡는다(SDK:RULE-SRC-DEVICE-WATCH — 기본 별칭으로 잡힌 트랙은 그 kind 장치가 줄면 다시 잡는다).
import { OxLensError, type OxLensClient, type Transition } from '@oxlens/sdk'
import { el } from '../chrome'
import { INITIAL, keysVolume, step, type ModeEvent, type ModeState } from './audiomode'

/** Chromium 이 내는 Android 경로 장치 이름 → 화면 문구(일반어) · 보이는 순서 */
const ROUTES: readonly (readonly [string, string])[] = [
  ['Speakerphone', 'Speaker'],
  ['Headset earpiece', 'Earpiece'],
  ['Wired headset', 'Wired headset'],
  ['Bluetooth headset', 'Bluetooth'],
  ['USB audio', 'USB'],
]
const ROUTE_NAME = new Map(ROUTES)
const POLL_MS = 1000

export type RouteNote = (action: Record<string, unknown>) => void

export class AudioRoute {
  readonly root = el('div', 'route')
  private readonly now = el('p', 'route-now muted')
  private readonly pick = el('div', 'route-pick')
  private readonly err = el('p', 'error')
  /** 오디오 모드 · 마이크 상태 · 볼륨 한 줄(Android 경로 장치가 있을 때만 — audiomode.ts) */
  private readonly mode = el('p', 'route-now route-mode muted')
  private est: ModeState = INITIAL
  private gate = false
  private list: MediaDeviceInfo[] = []
  /** 'auto' 또는 고른 장치 id */
  private choice = 'auto'
  private busy = false
  private readonly offs: (() => void)[] = []

  constructor(private readonly client: OxLensClient, private readonly note: RouteNote = () => undefined) {
    this.pick.setAttribute('role', 'radiogroup')
    this.pick.setAttribute('aria-label', 'Audio route')
    this.err.hidden = true
    this.root.append(this.now, this.mode, this.pick, this.err)
    this.root.hidden = true
    this.offs.push(client.media.devices.on('change', (e) => { void this.onChange(e.removed) }))
    this.offs.push(client.diagnostics.on('transition', (t) => this.onTransition(t)))
    this.sampleMic()
    if ([...document.querySelectorAll('audio[data-oxlens-room]')].some((a) => a instanceof HTMLAudioElement && !a.paused)) this.feed('play')
    const iv = setInterval(() => this.drawNow(), POLL_MS)
    this.offs.push(() => clearInterval(iv))
    void this.refresh()
  }

  dispose(): void {
    this.offs.forEach((off) => off())
    this.offs.length = 0
    this.root.remove()
  }

  private mic(): MediaStreamTrack | null {
    return this.client.media.tracks.find((t) => t.kind === 'audio')?.mediaStreamTrack ?? null
  }

  private routes(): MediaDeviceInfo[] {
    return ROUTES.flatMap(([name]) => this.list.filter((d) => d.label === name))
  }

  private async refresh(): Promise<void> {
    this.list = await this.client.media.devices.list({ kind: 'audioinput' }).catch(() => [])
    this.draw()
  }

  private async onChange(removed: readonly MediaDeviceInfo[]): Promise<void> {
    await this.refresh()
    const lostAudio = removed.filter((d) => d.kind === 'audioinput')
    if (!lostAudio.length || !this.mic()) return
    if (this.choice !== 'auto' && !this.list.some((d) => d.deviceId === this.choice)) {
      const was = this.choice
      this.choice = 'auto'
      await this.apply(null, { cause: 'device-gone', was: this.list.find((d) => d.deviceId === was)?.label ?? lostAudio.map((d) => d.label).join(',') })
    }
  }

  private async apply(id: string | null, why: Record<string, unknown>): Promise<void> {
    const before = this.mic()
    this.busy = true
    this.draw()
    try {
      await this.client.media.switchDevice('audioinput', id)
      this.fail(null)
      const after = this.mic()
      this.sampleMic()
      this.feed('route')
      this.note({ ...why, to: id === null ? 'auto' : this.list.find((d) => d.deviceId === id)?.label ?? id.slice(0, 8), micBefore: before?.label ?? null, micAfter: after?.label ?? null, reacquired: before !== after })
    } catch (e) {
      this.fail(`Couldn't change the audio route — ${e instanceof OxLensError ? e.name : String(e)}`)
      this.note({ ...why, failed: e instanceof OxLensError ? e.name : String(e) })
    }
    this.busy = false
    this.draw()
  }

  private fail(text: string | null): void { this.err.hidden = text === null; this.err.textContent = text ?? '' }

  private onTransition(t: Transition): void {
    if (t.label === 'SDK.playout' && t.to === 'playing') { this.feed('play'); return }
    if (t.layer !== 'PUB') return
    const a = this.client.media.tracks.find((x) => x.kind === 'audio')
    if (t.key !== a?.trackId && !t.key.startsWith('audio:')) return
    if (t.label === 'SDK.gate') this.gate = t.to === 'open'
    if (t.label === 'SDK.gate' || t.label === 'SDK.cold' || t.label === 'SDK.warm') this.drawNow()
  }

  /** 마이크 트랙이 살았는지를 추정기에 넣는다 — 경로를 바꾸는 중(트랙을 다시 잡는 중)에는 보지 않는다 */
  private sampleMic(): void {
    if (this.busy) return
    this.feed(this.mic()?.readyState === 'live' ? 'mic-open' : 'mic-release')
  }

  private feed(e: ModeEvent): void {
    const next = step(this.est, e)
    const changed = next.playback !== this.est.playback
    this.est = next
    if (changed) this.note({ cause: 'audio-mode', mode: next.mic ? 'call' : 'normal', power: this.power(), playback: next.playback })
  }

  private power(): string {
    const a = this.client.media.tracks.find((x) => x.kind === 'audio')
    if (a?.mediaStreamTrack.readyState !== 'live') return 'Released'
    if (a.duplex === 'full') return 'On'
    return this.gate ? 'Talking' : 'Standby'
  }

  private drawMode(): void {
    this.mode.hidden = this.routes().length === 0
    if (this.mode.hidden) return
    this.sampleMic()
    const s = this.est
    const head = el('span', '', `Mic ${this.power()} · ${s.mic ? 'Call mode' : 'Normal mode'} (est.) · Volume keys: ${keysVolume(s)} volume · `)
    const tail = s.playback === null
      ? el('span', '', 'Playback: not started')
      : s.playback === 'media'
        ? el('span', 'error', 'Playback follows: media volume (est.) — raise media volume if you hear nothing')
        : el('span', '', 'Playback follows: call volume (est.)')
    this.mode.replaceChildren(head, tail)
  }

  private drawNow(): void {
    const m = this.mic()
    this.root.hidden = !m
    if (!m) return
    this.drawMode()
    const name = ROUTE_NAME.get(m.label)
    this.now.textContent = m.readyState === 'live' ? `Mic · ${name ?? (m.label || 'default device')}` : 'Mic · idle (turns back on when you talk)'
  }

  private draw(): void {
    this.drawNow()
    const routes = this.routes()
    this.pick.hidden = routes.length < 2
    if (this.pick.hidden) { this.pick.replaceChildren(); return }
    const opts: [string, string][] = [['auto', 'Auto'], ...routes.map((d): [string, string] => [d.deviceId, ROUTE_NAME.get(d.label) ?? d.label])]
    this.pick.replaceChildren(el('span', 'route-k', 'Audio route'), ...opts.map(([id, text]) => {
      const b = el('button', '', text)
      b.type = 'button'
      b.setAttribute('role', 'radio')
      b.setAttribute('aria-checked', String(this.choice === id))
      b.disabled = this.busy
      b.addEventListener('click', () => {
        if (this.busy || this.choice === id) return
        this.choice = id
        void this.apply(id === 'auto' ? null : id, { cause: 'user' })
      })
      return b
    }))
  }
}

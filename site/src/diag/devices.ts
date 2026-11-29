// author: kodeholic (powered by Claude)
// 장치 바뀜 진단(로컬 진단 판만) — 부장님 20261129 「오디오패스가 이어셋, 블루투스 왔다 갔다 하는게 잘 안되네」 · 「블루투스 연결했다가 돌아오면, 스피커도 안되는데」.
// 고치기 전에 그 순간을 남긴다. 장치가 바뀔 때마다 한 줄(kind: 'device-change')을 POST /diag 로:
//   · 브라우저 devicechange 시각과 SDK 가 제 처리를 마치고 낸 change 사건 시각(SDK 는 산 트랙의 장치가 사라졌거나 새 장치가 붙으면 switchTo 로 다시 잡는다 —
//     oxlens-sdk-web src/domain/pub/registry.ts devicesChanged)
//   · enumerateDevices 목록(kind · label · deviceId 앞 8자) · 더해진 것 · 빠진 것
//   · 내 트랙(마이크 · 카메라)마다 직전(1초 주기 표본) · 사건 직후 · 2초 뒤의 label · deviceId · readyState · 트랙 번호(번호가 바뀌면 SDK 가 새로 잡은 것)
//   · 그 순간 PTT 상태(phase · 마이크 hot/hot_standby/cold — cold 면 SDK 는 장치를 반납해 두어 다시 잡지 않는다)
//   · 받는 오디오가 흐르는지 — 직전 1초 · 사건 뒤 2초의 inbound packetsReceived 차(SDK diagnostics stats 의 sub 오디오 줄 합 — 반이중 슬롯 트랙도 든다)
//   · 데모가 한 소리 경로 처리(route.ts 가 note 로 알려 준다 — 그 사건의 번호로 묶는다 · 사용자가 고른 것은 따로 한 줄 route-pick)
// Android Chrome 은 오디오 입력 장치를 고르는 것이 통화 모드의 출력 경로(스피커폰 · 수화부 · 블루투스 SCO)까지 정한다(Chromium CommunicationDeviceSelector).
// 출력 장치는 「기본값」 하나만 보인다. 그래서 입력 트랙의 label 이 곧 지금 경로의 단서다.
import type { OxLensClient, Room } from '@oxlens/sdk'
import { postRaw } from './probe'

const SAMPLE_MS = 1000
const AFTER_MS = 2000

const ids = new WeakMap<MediaStreamTrack, number>()
let nextId = 1
const serial = (t: MediaStreamTrack): number => { let n = ids.get(t); if (n === undefined) { n = nextId++; ids.set(t, n) } return n }
const short = (id: string): string => id.slice(0, 8)

interface Snap {
  readonly at: number
  readonly tracks: Record<string, unknown>[]
  readonly rxPackets: number | null
}

function devRow(d: MediaDeviceInfo): Record<string, unknown> {
  return { kind: d.kind, label: d.label, id: short(d.deviceId) }
}

export interface DeviceDiag {
  /** 데모가 한 소리 경로 처리 — 장치 바뀜 때문이면 그 사건 줄에, 사용자가 고른 것이면 따로 한 줄 */
  note(action: Record<string, unknown>): void
  stop(): void
}

/** SDK stats 사건 값에서 받는 오디오 packetsReceived 합 — 모르면 null */
function rxFromStats(v: unknown): number | null {
  if (typeof v !== 'object' || v === null) return null
  let sum: number | null = null
  for (const x of Object.values(v as Record<string, unknown>)) {
    const sub = (x as { sub?: unknown })?.sub
    if (!Array.isArray(sub)) continue
    for (const r of sub as Record<string, unknown>[]) if (r['kind'] === 'audio' && typeof r['packetsReceived'] === 'number') sum = (sum ?? 0) + (r['packetsReceived'] as number)
  }
  return sum
}

export function startDeviceDiag(o: { client: OxLensClient; room: Room; userId: string; demo: string }): DeviceDiag {
  const { client, room, userId, demo } = o
  const session = `${userId}-dev-${Date.now().toString(36)}`
  let rawAt: number | null = null
  let last: Snap | null = null
  let prev: Snap | null = null
  /** 장치 바뀜 사건 번호 — 데모 처리를 그 사건에 묶는다 */
  let seq = 0
  const actions = new Map<number, Record<string, unknown>[]>()
  let rx: number | null = null
  const timers = new Set<ReturnType<typeof setTimeout>>()

  const offStats = client.diagnostics.on('stats', (v) => { const n = rxFromStats(v); if (n !== null) rx = n })
  const tracks = (): Record<string, unknown>[] => client.media.tracks.map((t) => {
    const m = t.mediaStreamTrack
    const st = m.getSettings?.() ?? {}
    return { kind: t.kind, source: t.source, duplex: t.duplex, state: t.state, track: serial(m), label: m.label, id: short(String(st.deviceId ?? '')), readyState: m.readyState, muted: m.muted }
  })
  const snap = async (): Promise<Snap> => ({ at: Date.now(), tracks: tracks(), rxPackets: rx })
  const ptt = (): Record<string, unknown> => { const s = room.ptt.state; return { phase: s.phase, mic: s.mic, arming: s.arming } }

  const tick = async (): Promise<void> => { const s = await snap(); prev = last; last = s }
  const iv = setInterval(() => { void tick() }, SAMPLE_MS)
  void tick()

  const onRaw = (): void => { rawAt = Date.now() }
  navigator.mediaDevices?.addEventListener?.('devicechange', onRaw)

  const off = client.media.devices.on('change', (e) => {
    const sdkAt = Date.now()
    const n = ++seq
    const raw = rawAt
    const before = last
    const beforeRate = before && prev && before.rxPackets !== null && prev.rxPackets !== null ? { packets: before.rxPackets - prev.rxPackets, ms: before.at - prev.at } : null
    const pttNow = ptt()
    void (async () => {
      const now = await snap()
      const h = setTimeout(() => {
        timers.delete(h)
        void (async () => {
          const later = await snap()
          postRaw({
            kind: 'device-change', demo, room: room.id, user: userId, session, seq: n, at: sdkAt, rawAt: raw, sdkLagMs: raw === null ? null : sdkAt - raw,
            added: e.added.map(devRow), removed: e.removed.map(devRow), list: e.list.map(devRow),
            ptt: pttNow, pttAfter: ptt(),
            tracksBefore: before?.tracks ?? null, tracksNow: now.tracks, tracksAfter: later.tracks,
            rxBefore: beforeRate,
            rxAfter: now.rxPackets !== null && later.rxPackets !== null ? { packets: later.rxPackets - now.rxPackets, ms: later.at - now.at } : null,
            actions: actions.get(n) ?? [],
          })
          actions.delete(n)
        })()
      }, AFTER_MS)
      timers.add(h)
    })()
  })

  return {
    note(action) {
      const a = { at: Date.now(), ...action }
      // 사용자가 경로를 고른 것은 장치 바뀜과 무관 — 곧바로 한 줄(2초 뒤 트랙 · 받는 오디오와 함께)
      if (action['cause'] === 'user') {
        const pttNow = ptt()
        void snap().then((s0) => {
          const h = setTimeout(() => {
            timers.delete(h)
            void snap().then((s) => postRaw({
              kind: 'route-pick', demo, room: room.id, user: userId, session, at: a.at, ptt: pttNow, tracksAfter: s.tracks,
              rxAfter: s0.rxPackets !== null && s.rxPackets !== null ? { packets: s.rxPackets - s0.rxPackets, ms: s.at - s0.at } : null, actions: [a],
            }))
          }, AFTER_MS)
          timers.add(h)
        })
        return
      }
      const list = actions.get(seq) ?? []
      list.push(a)
      actions.set(seq, list)
    },
    stop() {
      clearInterval(iv)
      off()
      offStats()
      navigator.mediaDevices?.removeEventListener?.('devicechange', onRaw)
      for (const h of timers) clearTimeout(h)
      timers.clear()
    },
  }
}

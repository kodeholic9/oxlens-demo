// author: kodeholic (powered by Claude)
// 사이트에 실리는 데모 · 게임 목록의 단일 출처 — 홈 · 데모 목록 · 게임 목록 · 데모 페이지 머리가 모두 이 표를 읽는다.

export type DemoId = 'echo' | 'meet' | 'ptt' | 'kkt' | 'talk'

export interface Demo {
  readonly id: DemoId
  readonly title: string
  readonly line: string
  /** 'visitor' = 방문자마다 방 하나(앱 서버가 코드를 짓는다) · 'shared' = 방 코드를 나눠 같이 든다 */
  readonly room: 'visitor' | 'shared'
  /** 아직 본체가 없는 자리 — 홈 카드에서 빼고 목록에는 「Coming soon」으로 */
  readonly soon?: true
}

export const DEMOS: readonly Demo[] = [
  { id: 'echo', title: 'Echo (voice · video)', line: 'Hold the talk button and speak — your voice comes right back. Turn on the camera to watch your own video return through the SFU, next to its simulcast layers.', room: 'visitor' },
  { id: 'ptt', title: 'Push-to-talk', line: 'Push-to-talk voice · full/half duplex switch · video on and off', room: 'shared' },
  { id: 'meet', title: 'Video meeting', line: 'Simulcast video meeting · chat', room: 'shared' },
  { id: 'talk', title: 'Talk to AI', line: 'Tap the talk button and speak Korean — an AI joins your room through the OxLENS agent bridge, takes the floor and answers out loud.', room: 'visitor' },
]

/** 목록에서 내린 데모 — 페이지는 남아 있고(주소로 들어가면 열린다) 홈 · 데모 목록에는 안 보인다. 쿵쿵따는 20261205 보류(context 202612/20261204b) */
export const SHELVED: readonly Demo[] = [
  { id: 'kkt', title: 'Kung-kung-tta', line: 'Korean word-chain on a beat — your turn is the floor, an app-server referee judges through OxLENS hooks, and an AI player joins through the bridge', room: 'shared' },
]

export interface Game {
  readonly id: string
  readonly title: string
  readonly line: string
  /** 본체가 /play/<id>/ 에 놓였는가 — false 면 카드만 보이고 들어가지 않는다 */
  readonly ready: boolean
}

export const GAMES: readonly Game[] = [
  { id: 'coin', title: 'Coin Grower', line: 'Tap to grow your coin', ready: false },
  { id: '2048', title: '2048', line: 'Slide and merge matching numbers', ready: false },
]

export function demoPath(id: DemoId): string {
  return `/demo/${id}/`
}

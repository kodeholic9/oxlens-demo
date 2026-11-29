// author: kodeholic (powered by Claude)
// 사이트에 실리는 데모 · 게임 목록의 단일 출처 — 홈 · 데모 목록 · 게임 목록 · 데모 페이지 머리가 모두 이 표를 읽는다.

export type DemoId = 'echo' | 'video-echo' | 'meet' | 'ptt' | 'kkt'

export interface Demo {
  readonly id: DemoId
  readonly title: string
  readonly line: string
  /** 'visitor' = 방문자마다 방 하나(앱 서버가 코드를 짓는다) · 'shared' = 방 코드를 나눠 같이 든다 */
  readonly room: 'visitor' | 'shared'
}

export const DEMOS: readonly Demo[] = [
  { id: 'echo', title: '음성 에코', line: 'PTT 버튼을 누르고 말하면 내 목소리가 그대로 돌아오는 혼자 해 보기', room: 'visitor' },
  { id: 'video-echo', title: '영상 에코', line: '내 카메라 영상이 SFU 를 거쳐 돌아오는 모습과 simulcast 층을 나란히 보는 혼자 해 보기', room: 'visitor' },
  { id: 'ptt', title: '음성무전', line: 'PTT 무전 · full/half duplex 전환 · 영상 켜고 끄기', room: 'shared' },
  { id: 'meet', title: '화상회의', line: 'simulcast 화상회의 · 채팅', room: 'shared' },
  { id: 'kkt', title: '쿵쿵따', line: '끝말잇기 + 리듬 게임 · AI 플레이어 참가', room: 'shared' },
]

export interface Game {
  readonly id: string
  readonly title: string
  readonly line: string
  /** 본체가 /play/<id>/ 에 놓였는가 — false 면 카드만 보이고 들어가지 않는다 */
  readonly ready: boolean
}

export const GAMES: readonly Game[] = [
  { id: 'coin', title: '동전 키우기', line: '눌러서 동전을 키우는 게임', ready: false },
  { id: '2048', title: '2048', line: '같은 숫자를 밀어 합치는 퍼즐', ready: false },
]

export function demoPath(id: DemoId): string {
  return `/demo/${id}/`
}

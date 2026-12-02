// author: kodeholic (powered by Claude)
// 오디오 모드 · 재생 볼륨 추정(Android Chrome) — 웹 페이지는 OS 볼륨도 OS 오디오 모드도 못 읽는다. 그래서 Chromium 이 하는 일을 사건으로 따라가 추정한다.
// 근거(Chromium media/audio/android/audio_manager_android.cc · 기록 202612/20261201a):
//   · 에코 제거(오디오 효과)를 단 첫 마이크 입력 스트림이 열리면 MODE_IN_COMMUNICATION(통화 모드), 마지막 입력 스트림이 닫히면(마이크 트랙 stop) MODE_NORMAL.
//   · 받는 소리의 출력 스트림은 만들어질 때(다시 만들어질 때) 용도가 정해진다 — 통화 모드면 USAGE_VOICE_COMMUNICATION(통화 볼륨),
//     아니면 USAGE_MEDIA(미디어 볼륨). 다시 만들어지는 것은 소리 경로가 바뀔 때뿐이다(마이크가 산 채로 경로를 고름 · 마이크 반납으로 통신 장치가 비워짐).
//     같은 경로로 마이크를 다시 여는 것(통화 모드로 다시 들어감)만으로는 다시 만들지 않는다.
//   · 폰 실측: 입장 때 마이크보다 재생이 먼저 → 미디어 · 마이크 산 채로 수화부/스피커 고름 → 통화 · 30초 쉬어 반납(cold) → 미디어 · 다시 누름 → 그대로 미디어.
//   · 볼륨 키는 통화 모드면 통화 볼륨을, 아니면 미디어 볼륨을 조절한다 — 둘이 어긋나면(미디어 볼륨 0) 키를 눌러도 안 들린다.
// 이 모듈은 순수 함수만 둔다(화면은 route.ts).

/** 받는 소리가 따르는 폰 볼륨 */
export type Volume = 'call' | 'media'

export interface ModeState {
  /** 마이크 트랙이 살아 있다 = 통화 모드(추정) */
  readonly mic: boolean
  /** 받는 소리 출력이 만들어질 때 정해진 볼륨 · 재생 전이면 null */
  readonly playback: Volume | null
}

export type ModeEvent =
  /** 첫 받는 소리 재생 시작(출력 스트림이 만들어진다) */
  | 'play'
  /** 마이크가 열렸다(같은 경로) */
  | 'mic-open'
  /** 마이크를 반납했다(트랙이 끝남 · cold) — 통신 장치가 비워져 출력이 다시 만들어진다 */
  | 'mic-release'
  /** 소리 경로를 골랐다(성공) — 마이크가 살아 있을 때만 출력이 다시 만들어진다 */
  | 'route'

export const INITIAL: ModeState = { mic: false, playback: null }

/** 지금 모드에서 새로 만들어지는 출력이 따를 볼륨 = 지금 볼륨 키가 조절하는 볼륨 */
export function keysVolume(s: ModeState): Volume { return s.mic ? 'call' : 'media' }

export function step(s: ModeState, e: ModeEvent): ModeState {
  switch (e) {
    case 'play': return s.playback === null ? { ...s, playback: keysVolume(s) } : s
    case 'mic-open': return s.mic ? s : { ...s, mic: true }
    case 'mic-release':
      if (!s.mic) return s
      return { mic: false, playback: s.playback === null ? null : 'media' }
    case 'route': return s.mic && s.playback !== null ? { ...s, playback: 'call' } : s
  }
}

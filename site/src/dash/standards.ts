// author: kodeholic (powered by Claude)
// 계기판 판정 기준 — 공개 표준 원문을 직접 열어 대조한 값만 둔다(context 202611/20261129a §10). 이 표 밖의 숫자를 기준이라고 내지 않는다.
// 기준이 없는 지표(RTT · Jitter · FPS · 멈춤 · MOS 등)는 여기 두지 않고 화면에 「표준 기준 없음」으로 낸다.
//   · RTT — 열어 본 문서는 모두 단방향만 규정한다(G.114 입에서 귀까지). 두 배로 늘려 만들지 않는다
//   · Jitter — Y.1541 IPDV 는 getStats jitter(RFC 3550 도착 간격 추정)와 정의가 다르다
//   · 영상 FPS · 멈춤 — W3C webrtc-stats 는 측정 정의(freezeCount)만 있고 합격 기준이 없다

export interface Standard {
  /** 계기판 이름(영문 표준어) */
  readonly label: string
  /** 기준 문구 */
  readonly target: string
  /** 출처 짧은 표기 */
  readonly source: string
  /** 이 값 미만이면 충족(단위는 지표마다) */
  readonly limit: number
}

/** 3GPP TS 22.179 V21.0.0 §6.15.3.2 R-6.15.3.2-012 · Annex A Table A.1 — 누름부터 말하기 허가까지, 95% 가 300 ms 미만 */
export const ACCESS: Standard = { label: 'PTT access time', target: 'p95 < 300 ms', source: '3GPP TS 22.179 KPI 1', limit: 300 }

/** 같은 문서 §6.15.4.2 R-6.15.4.2-003 — 진행 중인 말에 들어와 첫 소리까지, 95% 가 150 ms 미만(앱 계층 암호화 없음) */
export const LATE_ENTRY: Standard = { label: 'Late call entry time', target: 'p95 < 150 ms', source: '3GPP TS 22.179 KPI 4a', limit: 150 }

/** 같은 문서 R-6.15.3.2-016 · -017 — 말 앞(초기) · 말 끝(말미) 음성 손실 둘 다 0 ms */
export const CLIPPING: Standard = { label: 'Initial / trailing voice loss', target: '0 ms', source: '3GPP TS 22.179 R-6.15.3.2-016 · -017', limit: 0 }

/** ITU-T G.1010 (11/2001) Appendix I Table I.1 — 대화형 음성 패킷 손실률 3% 미만(PLC 전제) */
export const VOICE_LOSS: Standard = { label: 'Packet loss (voice)', target: '< 3 %', source: 'ITU-T G.1010 Table I.1', limit: 3 }

/** 같은 표 — 화상전화 패킷 손실률 1% 미만 */
export const VIDEO_LOSS: Standard = { label: 'Packet loss (video)', target: '< 1 %', source: 'ITU-T G.1010 Table I.1', limit: 1 }

/**
 * 백분위 판정에 필요한 표본 수 — p95 는 표본 20 개가 되어야 가장 나쁜 하나를 빼고 볼 수 있다(가장 가까운 순위 방식).
 * 그보다 적으면 값은 보이되 판정은 「표본 부족」이다. 표준 값이 아니라 통계 규칙이다.
 */
export const P95_MIN_SAMPLES = 20

/** 가장 가까운 순위 방식 p95 */
export function p95(values: readonly number[]): number | null {
  if (!values.length) return null
  const s = [...values].sort((a, b) => a - b)
  return s[Math.max(0, Math.ceil(0.95 * s.length) - 1)] ?? null
}

export type Mark = 'pass' | 'fail' | 'few' | 'none' | 'wait' | 'na'

/** 판정 문구(사이트 영어 하나 — 20261129 S4) */
export const MARK_TEXT: Record<Mark, string> = {
  pass: 'Meets target',
  fail: 'Below target',
  few: 'Too few samples',
  none: 'No standard target',
  wait: 'Not measured yet',
  na: 'Not measurable',
}

/** 상태 띠 표시 */
export const MARK_SIGN: Record<Mark, string> = { pass: '✓', fail: '✗', few: '…', none: '', wait: '', na: '' }

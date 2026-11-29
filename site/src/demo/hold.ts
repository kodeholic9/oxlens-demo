// author: kodeholic (powered by Claude)
// 누르는 동안 켜지는 버튼 — 포인터(터치 · 마우스)와 키보드(Space · Enter). 손가락이 버튼 밖으로 나가도 놓을 때까지 쥔 것으로 본다(pointer capture).
// 돌려준 함수로 뗀다.

export function bindHold(btn: HTMLElement, down: () => void, up: () => void): () => void {
  const offs: (() => void)[] = []
  const on = <K extends keyof HTMLElementEventMap>(name: K, fn: (e: HTMLElementEventMap[K]) => void): void => {
    btn.addEventListener(name, fn as EventListener)
    offs.push(() => btn.removeEventListener(name, fn as EventListener))
  }
  on('pointerdown', (e) => { e.preventDefault(); btn.setPointerCapture(e.pointerId); down() })
  on('pointerup', () => up())
  on('pointercancel', () => up())
  on('lostpointercapture', () => up())
  on('contextmenu', (e) => e.preventDefault())
  on('keydown', (e) => { if ((e.key === ' ' || e.key === 'Enter') && !e.repeat) { e.preventDefault(); down() } })
  on('keyup', (e) => { if (e.key === ' ' || e.key === 'Enter') { e.preventDefault(); up() } })
  return () => offs.forEach((off) => off())
}

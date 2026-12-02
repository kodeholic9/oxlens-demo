// author: kodeholic (powered by Claude)
// 탭으로 켜고 끄는 버튼 — 버튼의 click 하나로 받는다(터치 · 마우스 탭, 키보드 Space · Enter 는 브라우저가 click 으로 낸다).
// 길게 누름 메뉴는 막는다(폰에서 길게 누르면 메뉴가 떠 탭이 빠진다). 돌려준 함수로 뗀다.

export function bindTap(btn: HTMLElement, fn: () => void): () => void {
  const click = (): void => fn()
  const menu = (e: Event): void => e.preventDefault()
  btn.addEventListener('click', click)
  btn.addEventListener('contextmenu', menu)
  return () => { btn.removeEventListener('click', click); btn.removeEventListener('contextmenu', menu) }
}

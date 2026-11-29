// author: kodeholic (powered by Claude)
// 모든 페이지 공통 머리(상단 막대) — 이 사이트의 길 셋(홈 · 데모 · 게임)을 하나의 표에서 그린다. 로고는 CI 원본에서 여백을 자른 사본(logos/oxlens_ci_rect_tight.png)을 줄인 것.
import './style.css'
import logo from './img/logo-sm.webp'

const NAV: readonly { readonly href: string; readonly label: string; readonly match: (p: string) => boolean }[] = [
  { href: '/demo/', label: 'Demos', match: (p) => p.startsWith('/demo') },
  { href: '/play/', label: 'Games', match: (p) => p.startsWith('/play') },
]

export function mountChrome(): void {
  const bar = document.createElement('header')
  bar.className = 'topbar'
  const brand = document.createElement('a')
  brand.className = 'brand'; brand.href = '/'
  const img = document.createElement('img')
  img.src = logo; img.alt = 'OxLENS'; img.width = 240; img.height = 95
  brand.append(img)
  const nav = document.createElement('nav')
  const here = location.pathname
  for (const n of NAV) {
    const a = document.createElement('a')
    a.href = n.href; a.textContent = n.label
    if (n.match(here)) a.setAttribute('aria-current', 'page')
    nav.append(a)
  }
  bar.append(brand, nav)
  document.body.prepend(bar)
}

export function el<K extends keyof HTMLElementTagNameMap>(tag: K, cls?: string, text?: string): HTMLElementTagNameMap[K] {
  const e = document.createElement(tag)
  if (cls) e.className = cls
  if (text !== undefined) e.textContent = text
  return e
}

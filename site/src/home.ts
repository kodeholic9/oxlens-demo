// author: kodeholic (powered by Claude)
// 홈 — 본문(히어로 · 차별점 · 기능 · 만드는 방식 · 플랫폼)은 index.html 에 정적으로 둔다(빠른 첫 그림). 여기서는 데모 카드만 catalog 에서 채운다.
import { DEMOS, demoPath } from './catalog'
import { el, mountChrome } from './chrome'
import './home.css'

mountChrome()

const list = document.getElementById('homeDemos')
if (list) {
  for (const d of DEMOS) {
    if (d.soon) continue
    const a = el('a', 'card')
    a.href = demoPath(d.id)
    a.append(el('strong', '', d.title), el('span', 'muted', d.line))
    list.append(a)
  }
}

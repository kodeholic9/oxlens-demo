// author: kodeholic (powered by Claude)
// 홈 — 첫 화면(에코 데모로 바로 들어가는 버튼) · 제공 기능 · 자랑거리 절 · 데모와 놀이로 가는 길.
import { DEMOS, demoPath } from './catalog'
import { el, mountChrome } from './chrome'

mountChrome()

const list = document.getElementById('homeDemos')
if (list) {
  for (const d of DEMOS) {
    const a = el('a', 'card')
    a.href = demoPath(d.id)
    a.append(el('strong', '', d.title), el('span', 'muted', d.line))
    list.append(a)
  }
}

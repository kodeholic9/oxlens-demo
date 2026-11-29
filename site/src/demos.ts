// author: kodeholic (powered by Claude)
// 데모 목록 — catalog 의 DEMOS 를 카드로.
import { DEMOS, demoPath } from './catalog'
import { el, mountChrome } from './chrome'

mountChrome()

const list = document.getElementById('demoList')
if (list) {
  for (const d of DEMOS) {
    const a = el('a', 'card')
    a.href = demoPath(d.id)
    a.append(el('strong', '', d.title), el('span', 'muted', d.line), el('span', 'tag', d.room === 'visitor' ? '혼자 · 방문자마다 방 하나' : '방 코드로 같이'))
    list.append(a)
  }
}

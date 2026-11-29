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
    a.append(el('strong', '', d.title), el('span', 'muted', d.line), el('span', 'tag', d.soon ? 'Coming soon' : d.room === 'visitor' ? 'Solo' : 'Join with a room code'))
    list.append(a)
  }
}

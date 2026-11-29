// author: kodeholic (powered by Claude)
// 게임 — 카드 목록. 본체는 /play/<id>/ 아래 따로 놓이고, 놓이기 전(ready:false)에는 카드만 보이고 들어가지 않는다.
import { GAMES } from './catalog'
import { el, mountChrome } from './chrome'

mountChrome()

const list = document.getElementById('gameList')
if (list) {
  for (const g of GAMES) {
    const card = g.ready ? el('a', 'card') : el('div', 'card off')
    if (card instanceof HTMLAnchorElement) card.href = `/play/${g.id}/`
    card.append(el('strong', '', g.title), el('span', 'muted', g.line), el('span', 'tag', g.ready ? 'Play' : 'Coming soon'))
    if (!g.ready) card.setAttribute('aria-disabled', 'true')
    list.append(card)
  }
}

// author: kodeholic (powered by Claude)
// 초대 — 같은 방 코드로 들어오는 링크와 그 QR. 방 코드를 나눠 같이 드는 데모(음성무전 · 화상회의)가 쓴다.
// 링크는 지금 페이지 주소에 `?code=<방 코드>` 를 실은 것이다(받은 쪽 페이지가 그 코드를 방 코드 칸에 넣는다 — shell.ts).
// QR 은 uqr(MIT · 의존성 없음)의 SVG. 공유는 브라우저 공유 시트(navigator.share)가 있으면 그것, 없으면 클립보드.
import { renderSVG } from 'uqr'
import { el } from '../chrome'

export class Invite {
  readonly root = el('details', 'invite')
  private readonly code = el('span', 'mono')
  private readonly link = el('a', 'invite-link mono')
  private readonly qr = el('div', 'invite-qr')
  private readonly share = el('button', '', 'Share link')
  private readonly note = el('span', 'muted invite-note')
  private url = ''

  constructor() {
    const sum = el('summary')
    sum.append('Invite · room code ', this.code)
    this.qr.setAttribute('role', 'img')
    this.share.type = 'button'
    const row = el('div', 'invite-row')
    row.append(this.share, this.note)
    const hint = el('p', 'muted invite-hint', 'Open the same link, or scan the QR code with a phone camera, to join this room.')
    this.root.append(sum, this.qr, this.link, row, hint)
    this.root.hidden = true
    this.share.addEventListener('click', () => void this.send())
  }

  show(url: string, code: string): void {
    this.url = url
    this.code.textContent = code
    this.link.href = url
    this.link.textContent = url
    this.qr.innerHTML = renderSVG(url, { border: 2 })
    this.qr.setAttribute('aria-label', `QR code for ${url}`)
    this.note.textContent = ''
    this.root.hidden = false
  }

  clear(): void {
    this.root.hidden = true
    this.root.open = false
    this.qr.replaceChildren()
    this.url = ''
  }

  private async send(): Promise<void> {
    const nav = navigator as Navigator & { share?: (d: ShareData) => Promise<void> }
    if (nav.share) {
      try { await nav.share({ title: document.title, url: this.url }); return } catch (e) {
        if (e instanceof DOMException && e.name === 'AbortError') return
      }
    }
    try {
      await navigator.clipboard.writeText(this.url)
      this.note.textContent = 'Link copied'
    } catch {
      this.note.textContent = 'Long-press the link above to copy it'
    }
  }
}

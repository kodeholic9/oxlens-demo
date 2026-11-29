// author: kodeholic (powered by Claude)
// 데모 페이지 공통 틀 — 들어가기(토큰 · 방) · 방 입장 · 나가기 · 성능 계기판. 데모마다의 기능은 이 틀 위에 얹는다.
// 토큰은 앱 서버(POST /token)가 발급하고 방 id 도 앱 서버가 짓는다 — 페이지는 API 비밀을 모른다(연:RULE-TRN-HTTP-AUTH-TWO).
import { createClient, OxLensError, type OxLensClient, type Participant, type Room, type SessionState } from '@oxlens/sdk'
import { DEMOS, type Demo, type DemoId } from '../catalog'
import { el, mountChrome } from '../chrome'
import { Dash } from '../dash/dash'

const STATS_INTERVAL_MS = 1000
const NAME_KEY = 'oxlens-demo.name'
const CODE_KEY = (id: DemoId): string => `oxlens-demo.code.${id}`
const USER_ID = /^[\p{L}\p{N}_-]{1,24}$/u
const SESSION_STATE: Record<SessionState, string> = { disconnected: '연결 끊김', connecting: '연결 중', active: '연결됨', resuming: '재연결 중' }
const MODE: Record<Participant['mode'], string> = { talk: '말하기', listen: '듣기' }
const CODE = /^[a-z0-9-]{1,32}$/

interface Ticket {
  readonly token: string
  readonly base: string
  readonly roomId: string
  readonly code: string
}

function remembered(key: string): string | null {
  try { return localStorage.getItem(key) } catch { return null }
}

function remember(key: string, v: string): void {
  try { localStorage.setItem(key, v) } catch { /* 기억 못 해도 입력값으로 그대로 들어간다 */ }
}

function guestName(): string {
  return `guest-${Math.random().toString(36).slice(2, 6)}`
}

async function ticket(demo: DemoId, userId: string, code: string | null): Promise<Ticket> {
  const r = await fetch('/token', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(code ? { demo, userId, code } : { demo, userId }),
  })
  const body: unknown = await r.json().catch(() => ({}))
  const b = (typeof body === 'object' && body !== null ? body : {}) as Record<string, unknown>
  if (!r.ok) throw new Error(`토큰을 받지 못했습니다 — ${String(b['error'] ?? r.status)}`)
  return { token: String(b['token']), base: String(b['base']), roomId: String(b['roomId']), code: String(b['code']) }
}

function describe(e: unknown): string {
  if (e instanceof OxLensError) return `${e.code} ${e.name} (${e.category})`
  return e instanceof Error ? e.message : String(e)
}

export function mountDemo(id: DemoId): void {
  mountChrome()
  const demo = DEMOS.find((d) => d.id === id) as Demo
  document.title = `${demo.title} · OxLens 데모`
  const main = document.getElementById('demo') ?? document.body

  const head = el('div', 'demo-head')
  const back = el('a', 'back', '← 데모')
  back.href = '/demo/'
  head.append(back, el('h1', '', demo.title), el('p', 'muted', demo.line))

  const form = el('form', 'enter')
  const nameLabel = el('label', '', '이름')
  const name = el('input')
  name.name = 'userId'; name.required = true; name.maxLength = 24; name.setAttribute('autocomplete', 'nickname')
  name.value = remembered(NAME_KEY) ?? guestName()
  nameLabel.append(name)
  form.append(nameLabel)
  let codeInput: HTMLInputElement | null = null
  if (demo.room === 'shared') {
    const codeLabel = el('label', '', '방 코드')
    codeInput = el('input')
    codeInput.name = 'code'; codeInput.required = true; codeInput.maxLength = 32
    codeInput.pattern = '[a-z0-9\\-]{1,32}'; codeInput.autocapitalize = 'off'; codeInput.spellcheck = false
    codeInput.value = remembered(CODE_KEY(id)) ?? 'lobby'
    codeLabel.append(codeInput)
    form.append(codeLabel)
  }
  const join = el('button', 'primary', '들어가기')
  join.type = 'submit'
  form.append(join)

  const live = el('section', 'live')
  live.hidden = true
  const status = el('p', 'status mono', '연결 전')
  const roster = el('ul', 'roster')
  const leave = el('button', '', '나가기')
  leave.type = 'button'
  live.append(status, el('h2', '', '참가자'), roster, leave)

  const err = el('p', 'error')
  err.setAttribute('role', 'alert')
  err.hidden = true

  main.append(head, form, err, live)
  const dash = new Dash()

  let client: OxLensClient | null = null
  let room: Room | null = null
  let offs: (() => void)[] = []

  const showError = (text: string | null): void => { err.hidden = text === null; err.textContent = text ?? '' }
  const drawRoster = (list: readonly Participant[], me: string): void => {
    roster.replaceChildren(...list.map((p) => el('li', '', `${p.userId}${p.userId === me ? ' (나)' : ''} · ${MODE[p.mode]}`)))
  }

  const close = async (): Promise<void> => {
    offs.forEach((off) => off()); offs = []
    const c = client
    client = null; room = null
    await c?.close().catch(() => undefined)
    dash.reset()
    live.hidden = true; form.hidden = false; join.disabled = false
    status.textContent = '연결 전'
    roster.replaceChildren()
  }

  const enter = async (userId: string, code: string | null): Promise<void> => {
    let t = await ticket(id, userId, code)
    const c = createClient({ base: t.base, token: t.token, statsIntervalMs: STATS_INTERVAL_MS })
    client = c
    const refresh = async (): Promise<void> => { t = await ticket(id, userId, t.code); c.setToken(t.token) }
    offs.push(dash.attach(c, STATS_INTERVAL_MS))
    offs.push(c.on('session', (s) => {
      status.textContent = `${SESSION_STATE[s.state]}${s.recovering ? ' · 복구 중' : ''}${s.reason ? ` · ${s.reason.name}` : ''} · ${userId} · 방 ${t.code}`
    }))
    offs.push(c.on('tokenRequired', () => { void refresh().catch((e: unknown) => showError(describe(e))) }))
    offs.push(c.on('closed', (e) => { if (!e.retryable) showError(`연결이 끊겼습니다 — ${e.code} ${e.name}`) }))
    try {
      await c.connect()
    } catch (e) {
      if (e instanceof OxLensError && e.code === 2003) { await refresh(); await c.connect() } else throw e
    }
    const r = await c.join(t.roomId, { mode: 'talk' })
    room = r
    drawRoster(r.participants, userId)
    offs.push(r.on('participants', (list) => drawRoster(list, userId)))
    offs.push(r.on('forced', (e) => { showError(`방에서 퇴장되었습니다 — ${e.cause}`); void close() }))
    offs.push(dash.watchPtt(r.ptt))
  }

  form.addEventListener('submit', (ev) => {
    ev.preventDefault()
    showError(null)
    const userId = name.value.trim()
    const code = codeInput ? codeInput.value.trim() : null
    if (!USER_ID.test(userId)) { showError('이름은 글자 · 숫자 · _ · - 로 24자까지 쓸 수 있습니다'); return }
    if (code !== null && !CODE.test(code)) { showError('방 코드는 영문 소문자 · 숫자 · - 로 32자까지 쓸 수 있습니다'); return }
    remember(NAME_KEY, userId)
    if (code !== null) remember(CODE_KEY(id), code)
    join.disabled = true
    form.hidden = true; live.hidden = false
    status.textContent = '들어가는 중…'
    enter(userId, code).catch(async (e: unknown) => {
      showError(`입장하지 못했습니다 — ${describe(e)}`)
      await close()
    })
  })
  leave.addEventListener('click', () => { void room?.leave().catch(() => undefined).finally(() => void close()) })
  window.addEventListener('pagehide', () => { void client?.close() })
}

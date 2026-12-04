// author: kodeholic (powered by Claude)
// 데모 페이지 공통 틀 — 들어가기(토큰 · 방) · 방 입장 · 나가기 · 성능 계기판. 데모마다의 기능은 이 틀 위에 얹는다.
// 토큰은 앱 서버(POST /token)가 발급하고 방 id 도 앱 서버가 짓는다 — 페이지는 API 비밀을 모른다(연:RULE-TRN-HTTP-AUTH-TWO).
import { createClient, OxLensError, type ClientOptions, type OxLensClient, type Participant, type Room, type SessionState } from '@oxlens/sdk'
import { DEMOS, SHELVED, type Demo, type DemoId } from '../catalog'
import { el, mountChrome } from '../chrome'
import { Dash, type DashKind } from '../dash/dash'
import { startDeviceDiag } from '../diag/devices'
import { startDiag, type Ab, type VideoCodec } from '../diag/probe'
import { Invite } from './invite'
import { AudioRoute } from './route'

const STATS_INTERVAL_MS = 1000
// 방문자 id — 영문 대문자 + 숫자 3자(부장님 20261129). 이름 칸에 직접 고쳐 넣을 수 있다(브라우저 여러 개 · 탭 여럿으로 시험할 때 탭마다 다른 값).
//   · 기본값 차례: 이 탭에서 쓰던 값(sessionStorage — 탭마다 따로 · 같은 탭에서 데모를 옮겨 다녀도 유지) → 마지막으로 입장에 쓴 값(localStorage) → 무작위
//   · 들어갈 때 쓴 값을 이 탭 값과 「마지막 값」 둘 다에 적는다 — 다음에 새로 열 때의 기본값은 마지막 값
//   · 저장소를 못 쓰면(비공개 창 · 막힘) 그 페이지 동안만 쓰는 값으로 그대로 동작한다
// 36³ = 46,656 가지라 다른 사람과 겹칠 수 있다 — 같은 id 로 다른 곳에서 들어오면 서버가 앞 연결을 내보낸다(막지 않고 화면에 알린다).
const ID_KEY = 'oxlens-demo.userId'
const ID_CHARS = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789'
const CODE_KEY = (id: DemoId): string => `oxlens-demo.code.${id}`
const USER_ID = /^[A-Z0-9]{3}$/
const SESSION_STATE: Record<SessionState, string> = { disconnected: 'Disconnected', connecting: 'Connecting', active: 'Connected', resuming: 'Reconnecting' }
const MODE: Record<Participant['mode'], string> = { talk: 'Talk', listen: 'Listen' }
const CODE = /^[a-z0-9-]{1,32}$/
/** 연결이 끝난 이유 → 상태 줄 일반어(모르는 것은 이름 그대로) */
const CLOSED_REASON: Record<string, string> = { DUPLICATE_SESSION: 'same name joined elsewhere' }

export interface Ticket {
  readonly token: string
  readonly base: string
  readonly roomId: string
  readonly code: string
  /** 앱 서버가 이 방의 채팅 공간(space_id = room_id)을 마련하고 나를 멤버로 넣었는가 */
  readonly chat?: boolean
  /** 로컬 판 실기 진단을 켰는가(앱 서버 OXLENS_DEMO_DIAG=1) — 켜면 오디오 계측을 POST /diag 로 보낸다 */
  readonly diag?: boolean
  /** 쿵쿵따 심판 표(앱 서버가 방 · 사용자에 묶어 낸 HMAC) — 심판 SSE · 명령에 싣는다(server/server.mjs kktTicket) */
  readonly kkt?: { readonly ticket: string }
  /** AI 대화 서비스 표(앱 서버가 방 · 사용자에 묶어 낸 HMAC) — 대화 서비스 SSE 에 싣는다(server/server.mjs talkTicket) */
  readonly talk?: { readonly ticket: string }
}

/** 들어간 방 위에 데모마다의 기능을 얹는 재료 — 돌려준 함수는 나갈 때 부른다 */
export interface Joined {
  readonly client: OxLensClient
  readonly room: Room
  readonly userId: string
  readonly ticket: Ticket
  readonly dash: Dash
  /** 데모 기능을 그릴 칸(참가자 목록 위) */
  readonly slot: HTMLElement
  /** 방 입장 요청(room join)을 보낸 시각(performance.now) — 늦은 호 진입을 이 시각부터 잰다 */
  readonly joinAt: number
  /** 진단 판에서 고른 마이크 처리(AEC · NS · AGC) — 마이크를 켤 때 이대로 넘긴다 · 진단 판이 아니면 없다(SDK 기본) */
  readonly capture?: { readonly echoCancellation: boolean; readonly noiseSuppression: boolean; readonly autoGainControl: boolean }
  /** 같은 방 코드로 토큰을 다시 받는다(재발급) — 이 틀 밖의 클라이언트가 tokenRequired 때 쓴다 */
  renew(): Promise<Ticket>
}

export interface DemoHooks {
  onJoined?(j: Joined): (() => void) | Promise<() => void>
  /** 계기판 꼴 — 판정 지표 · 그래프가 데모마다 다르다(dash/dash.ts) */
  dash: DashKind
  /**
   * SDK adaptiveStream(받는 영상 요소의 가시성 · 크기로 층 · 멈춤을 SDK 가 대신 고름) — 없으면 SDK 기본(켬).
   * 에코는 끈다: 받는 영상이 봇 트랙 하나이고 층은 봇 명령으로 고른다. 켜 두면 폰에서 말하려고 버튼까지 내려갈 때 돌아온 영상 칸이 화면 밖이라 SDK 가 멈춤을 내고
   * 서버가 그 줄을 내려 영상이 끊긴다(202612/20261201a 영상 멈춤 · 선례 202611/20261129a ⑤ 영상 에코 수신 클라이언트 adaptiveStream: false)
   */
  adaptiveStream?: boolean
  /** 데모가 고르는 클라이언트 옵션 — 쿵쿵따는 마이크를 식히지 않고(micColdAfterMs) 마디 끝에 곧바로 놓는다(pttTailMs) */
  client?: Pick<ClientOptions, 'micColdAfterMs' | 'pttTailMs'>
}

/** 화면에 그대로 보일 문구를 든 오류 */
export class Notice extends Error {}

function remembered(key: string): string | null {
  try { return localStorage.getItem(key) } catch { return null }
}

function remember(key: string, v: string): void {
  try { localStorage.setItem(key, v) } catch { /* 기억 못 해도 입력값으로 그대로 들어간다 */ }
}

function newUserId(): string {
  const r = new Uint32Array(3)
  crypto.getRandomValues(r)
  return [...r].map((x) => ID_CHARS[x % ID_CHARS.length]).join('')
}

function tabGet(key: string): string | null {
  try { return sessionStorage.getItem(key) } catch { return null }
}

function tabSet(key: string, v: string): void {
  try { sessionStorage.setItem(key, v) } catch { /* 기억 못 해도 입력값으로 그대로 들어간다 */ }
}

/** 이름 칸 기본값 — 이 탭 값 → 마지막 입장 값 → 무작위(이 탭에만 적는다 · 「마지막 값」은 들어갈 때만 바뀐다) */
function myUserId(): string {
  for (const v of [tabGet(ID_KEY), remembered(ID_KEY)]) if (v && USER_ID.test(v)) return v
  const id = newUserId()
  tabSet(ID_KEY, id)
  return id
}

/** codec — 진단 판에서 고른 봇 방 영상 코덱(auto 면 싣지 않는다 · 앱 서버는 진단 판 · 방문자 방일 때만 쓴다) */
async function ticket(demo: DemoId, userId: string, code: string | null, refresh = false, codec: VideoCodec = 'auto'): Promise<Ticket> {
  const r = await fetch('/token', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ demo, userId, ...(code ? { code } : {}), ...(refresh ? { refresh } : {}), ...(codec !== 'auto' ? { codec } : {}) }),
  })
  const body: unknown = await r.json().catch(() => ({}))
  const b = (typeof body === 'object' && body !== null ? body : {}) as Record<string, unknown>
  if (!r.ok) {
    throw new Error(`Couldn't get an access token — ${String(b['error'] ?? r.status)}`)
  }
  return {
    token: String(b['token']), base: String(b['base']), roomId: String(b['roomId']), code: String(b['code']),
    ...(b['chat'] === true ? { chat: true } : {}), ...(b['diag'] === true ? { diag: true } : {}),
    ...(typeof (b['kkt'] as { ticket?: unknown } | undefined)?.ticket === 'string' ? { kkt: { ticket: (b['kkt'] as { ticket: string }).ticket } } : {}),
    ...(typeof (b['talk'] as { ticket?: unknown } | undefined)?.ticket === 'string' ? { talk: { ticket: (b['talk'] as { ticket: string }).ticket } } : {}),
  }
}

function describe(e: unknown): string {
  if (e instanceof Notice) return e.message
  if (e instanceof OxLensError) return `${e.code} ${e.name} (${e.category})`
  return e instanceof Error ? e.message : String(e)
}

export function mountDemo(id: DemoId, hooks: DemoHooks): void {
  mountChrome()
  const demo = [...DEMOS, ...SHELVED].find((d) => d.id === id) as Demo
  document.title = `${demo.title} · OxLENS demo`
  const main = document.getElementById('demo') ?? document.body

  const head = el('div', 'demo-head')
  const back = el('a', 'back', '← Demos')
  back.href = '/demo/'
  head.append(back, el('h1', '', demo.title), el('p', 'muted', demo.line))

  const form = el('form', 'enter')
  const nameLabel = el('label', '', 'Name · 3 letters or digits')
  const name = el('input')
  name.name = 'userId'; name.required = true; name.maxLength = 3; name.minLength = 3; name.pattern = '[A-Z0-9]{3}'
  name.autocapitalize = 'characters'; name.spellcheck = false; name.setAttribute('autocomplete', 'off')
  name.value = myUserId()
  // 소문자로 쳐도 대문자로 받는다
  name.addEventListener('input', () => { const v = name.value.toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 3); if (v !== name.value) name.value = v })
  nameLabel.append(name)
  form.append(nameLabel)
  let codeInput: HTMLInputElement | null = null
  if (demo.room === 'shared') {
    const codeLabel = el('label', '', 'Room code')
    codeInput = el('input')
    codeInput.name = 'code'; codeInput.required = true; codeInput.maxLength = 32
    codeInput.pattern = '[a-z0-9\\-]{1,32}'; codeInput.autocapitalize = 'off'; codeInput.spellcheck = false
    // 초대 링크(`?code=`)로 왔으면 그 방 코드가 먼저다
    const invited = new URLSearchParams(location.search).get('code')
    codeInput.value = invited && CODE.test(invited) ? invited : remembered(CODE_KEY(id)) ?? 'lobby'
    codeLabel.append(codeInput)
    form.append(codeLabel)
  }
  // 진단 손잡이 — 로컬 진단 판(GET /diag/config 200)에서만 보인다. 계기판처럼 영문 표준어
  const abBox = el('fieldset', 'diag-ab')
  abBox.hidden = true
  const abLegend = el('legend', '', 'Diagnostics (local)')
  const AB_KEY = 'oxlens-demo.diag.ab'
  const abSaved = ((): Partial<Ab> => { try { return JSON.parse(localStorage.getItem(AB_KEY) ?? '{}') as Partial<Ab> } catch { return {} } })()
  const abBoxes = {} as Record<'dtx' | 'aec' | 'ns' | 'agc' | 'frameTap', HTMLInputElement>
  abBox.append(abLegend)
  // Frame tap = SDK frameTap(기본 켬 — SDK 기본과 같게)
  for (const [k, text] of [['dtx', 'Opus DTX'], ['aec', 'Echo cancellation'], ['ns', 'Noise suppression'], ['agc', 'Auto gain control'], ['frameTap', 'Frame tap']] as const) {
    const lb = el('label', 'diag-ab-item')
    const cb = el('input')
    cb.type = 'checkbox'; cb.name = `ab-${k}`; cb.checked = abSaved[k] ?? true
    lb.append(cb, document.createTextNode(` ${text}`))
    abBox.append(lb)
    abBoxes[k] = cb
  }
  // 영상 코덱 — 방문자마다 짓는 방(에코 봇 방)만: 방을 만들 때 앱 서버가 media_codecs 로 넘긴다(Auto = 싣지 않음 · 서버 기본).
  // 나눠 드는 방(화상회의)은 초대받은 사람도 같은 코덱 방에 들어야 하므로 방 코드 끝(-vp8 · -h264)으로 고른다(server/server.mjs mediaCodecsFor)
  let codecPick: HTMLSelectElement | null = null
  if (demo.room === 'visitor') {
    const lb = el('label', 'diag-ab-item')
    codecPick = el('select')
    codecPick.name = 'ab-codec'
    for (const [v, text] of [['auto', 'Auto'], ['h264', 'H264'], ['vp8', 'VP8']] as const) {
      const o = el('option', '', text)
      o.value = v
      codecPick.append(o)
    }
    codecPick.value = abSaved.codec === 'h264' || abSaved.codec === 'vp8' ? abSaved.codec : 'auto'
    lb.append(document.createTextNode('Video codec '), codecPick)
    abBox.append(lb)
  }
  const readAb = (): Ab => ({
    dtx: abBoxes.dtx.checked, aec: abBoxes.aec.checked, ns: abBoxes.ns.checked, agc: abBoxes.agc.checked, frameTap: abBoxes.frameTap.checked,
    ...(codecPick ? { codec: codecPick.value as VideoCodec } : {}),
  })
  void fetch('/diag/config').then((r) => { abBox.hidden = !r.ok }).catch(() => undefined)
  form.append(abBox)
  const join = el('button', 'primary', 'Join')
  join.type = 'submit'
  form.append(join)

  const live = el('section', 'live')
  live.hidden = true
  const status = el('p', 'status mono', 'Not connected')
  const roster = el('ul', 'roster')
  const slot = el('div', 'demo-slot')
  const leave = el('button', '', 'Leave')
  leave.type = 'button'
  const invite = demo.room === 'shared' ? new Invite() : null
  live.append(status, ...(invite ? [invite.root] : []), slot, el('h2', '', 'Participants'), roster, leave)

  const err = el('p', 'error')
  err.setAttribute('role', 'alert')
  err.hidden = true

  // 넓은 화면에서 계기판 상세가 오른쪽 칸으로 서도록 본문을 한 칸에 묶는다(style.css .demo-main)
  const body = el('div', 'demo-main')
  body.append(head, form, err, live)
  main.append(body)
  // 상태 띠는 데모 칸 맨 위(sticky) · 상세는 본문 아래(좁은 화면) 또는 오른쪽 칸(넓은 화면)
  const dash = new Dash(hooks.dash, live, main)

  let client: OxLensClient | null = null
  let room: Room | null = null
  let offs: (() => void)[] = []

  const showError = (text: string | null): void => { err.hidden = text === null; err.textContent = text ?? '' }
  const drawRoster = (list: readonly Participant[], me: string): void => {
    roster.replaceChildren(...list.map((p) => el('li', '', `${p.userId}${p.userId === me ? ' (you)' : ''}${p.participantType === 'bot' ? ' (bot)' : ''} · ${MODE[p.mode]}`)))
  }

  const close = async (): Promise<void> => {
    offs.forEach((off) => off()); offs = []
    const c = client
    client = null; room = null
    await c?.close().catch(() => undefined)
    dash.reset()
    live.hidden = true; form.hidden = false; join.disabled = false
    status.textContent = 'Not connected'
    roster.replaceChildren()
    slot.replaceChildren()
    invite?.clear()
  }

  const enter = async (userId: string, code: string | null): Promise<void> => {
    // 코덱은 방을 만들 때 정해진다 — 첫 발급에만 싣는다(재발급은 그 방 그대로)
    let t = await ticket(id, userId, code, false, codecPick && !abBox.hidden ? (codecPick.value as VideoCodec) : 'auto')
    const ab = t.diag ? readAb() : null
    if (ab) { try { localStorage.setItem(AB_KEY, JSON.stringify(ab)) } catch { /* 기억 못 해도 된다 */ } }
    // DTX 는 SDK 공개 옵션(opusFmtpDefault · 받는 쪽 선호 — SDK 정의서 오디오 인코딩)으로만 바꾼다 · Frame tap 은 SDK frameTap(끄면 프레임 단위 측정 · probe frames 칸 · 말 단위 결과가 없다)
    const c = createClient({
      base: t.base, token: t.token, statsIntervalMs: STATS_INTERVAL_MS,
      ...(hooks.adaptiveStream === undefined ? {} : { adaptiveStream: hooks.adaptiveStream }),
      ...(hooks.client ?? {}),
      ...(ab ? { opusFmtpDefault: { usedtx: ab.dtx ? 1 : 0, useinbandfec: 1 }, frameTap: ab.frameTap } : {}),
    })
    client = c
    const refresh = async (): Promise<void> => {
      t = await ticket(id, userId, t.code, demo.room === 'visitor')
      c.setToken(t.token)
    }
    offs.push(dash.attach(c, STATS_INTERVAL_MS))
    offs.push(c.on('session', (s) => {
      status.textContent = `${SESSION_STATE[s.state]}${s.recovering ? ' · recovering' : ''}${s.reason ? ` · ${CLOSED_REASON[s.reason.name] ?? s.reason.name}` : ''} · ${userId} · room ${t.code}`
    }))
    offs.push(c.on('tokenRequired', () => { void refresh().catch((e: unknown) => showError(describe(e))) }))
    offs.push(c.on('closed', (e) => {
      if (e.retryable) return
      // 같은 이름으로 다른 곳(다른 탭 · 기기)에서 들어오면 서버가 앞 연결을 내보낸다 — 막지 않고 알린 뒤 입장 화면으로 돌린다
      if (e.name === 'DUPLICATE_SESSION') { showError('Someone joined with the same name elsewhere, so this page was disconnected. Join again to use it here (that will disconnect the other one).'); void close(); return }
      showError(`Disconnected — ${e.code} ${e.name}`)
    }))
    try {
      await c.connect()
    } catch (e) {
      if (e instanceof OxLensError && e.code === 2003) { await refresh(); await c.connect() } else throw e
    }
    const joinAt = performance.now()
    const r = await c.join(t.roomId, { mode: 'talk' })
    room = r
    if (t.diag) { try { offs.push(startDiag({ client: c, room: r, userId, demo: id, ab: ab ?? { dtx: true, aec: true, ns: true, agc: true, frameTap: true } })) } catch (e) { console.warn('[diag] 계측을 시작하지 못함', e) } }
    // 지금 마이크 · 소리 경로(Android) — 진단 판이면 장치 바뀜 · 경로 처리를 같이 남긴다
    let devDiag: ReturnType<typeof startDeviceDiag> | null = null
    if (t.diag) { try { devDiag = startDeviceDiag({ client: c, room: r, userId, demo: id }); const d = devDiag; offs.push(() => d.stop()) } catch (e) { console.warn('[diag] 장치 진단을 시작하지 못함', e) } }
    const route = new AudioRoute(c, (a) => devDiag?.note(a))
    status.after(route.root)
    offs.push(() => route.dispose())
    if (invite) {
      // 주소창의 주소가 곧 초대 링크가 되게 방 코드를 싣는다
      const url = new URL(location.href)
      url.searchParams.set('code', t.code)
      history.replaceState(null, '', url)
      invite.show(url.href, t.code)
    }
    drawRoster(r.participants, userId)
    offs.push(r.on('participants', (list) => drawRoster(list, userId)))
    offs.push(r.on('forced', (e) => { showError(`You were removed from the room — ${e.cause}`); void close() }))
    if (hooks.dash === 'echo' || hooks.dash === 'ptt') offs.push(dash.watchPtt(r.ptt))
    if (hooks.onJoined) offs.push(await hooks.onJoined({ client: c, room: r, userId, ticket: t, dash, slot, joinAt, renew: () => ticket(id, userId, t.code, demo.room === 'visitor'), ...(ab ? { capture: { echoCancellation: ab.aec, noiseSuppression: ab.ns, autoGainControl: ab.agc } } : {}) }))
  }

  form.addEventListener('submit', (ev) => {
    ev.preventDefault()
    showError(null)
    const userId = name.value.trim().toUpperCase()
    const code = codeInput ? codeInput.value.trim() : null
    if (!USER_ID.test(userId)) { showError('Name must be 3 uppercase letters or digits (e.g. A7K).'); return }
    if (code !== null && !CODE.test(code)) { showError('Room code: lowercase letters, digits and -, up to 32 characters.'); return }
    tabSet(ID_KEY, userId)
    remember(ID_KEY, userId)
    if (code !== null) remember(CODE_KEY(id), code)
    join.disabled = true
    form.hidden = true; live.hidden = false
    status.textContent = 'Joining…'
    enter(userId, code).catch(async (e: unknown) => {
      showError(e instanceof Notice ? e.message : `Couldn't join — ${describe(e)}`)
      await close()
    })
  })
  leave.addEventListener('click', () => { void room?.leave().catch(() => undefined).finally(() => void close()) })
  window.addEventListener('pagehide', () => { void client?.close() })
}

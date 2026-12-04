// author: kodeholic (powered by Claude)
// 데모 사이트 앱 서버 — 정적 파일(build/) · 토큰 발급 · 방 만들기. Node 18 이상, 의존성 없음.
// ★API 비밀은 이 서버에만 둔다(연:RULE-TRN-HTTP-AUTH-TWO) — 페이지는 POST /token 만 부르고 hub 의 /auth/token 을 직접 부르지 않는다.
// ★나눠 드는 방(음성무전 · 화상회의 · 쿵쿵따)의 id 는 이 서버가 짓는다 — `<데모>-<코드>`. 데모 이름과 코드 글자를 여기서 거르므로 페이지가 임의의 방에 토큰을 받아 가지 못한다.
// ★에코(방문자마다 방 하나)는 봇 방이다(연:RULE-ROOM-BOT-ROOM) — 방문자 토큰으로 `POST /rooms {name, bot:"echo"}` 를 부르면 hub 가 방 id 를 짓고(요청에 room_id 를 싣지 않는다) ·
//   그 node 의 봇 유닛이 에코 봇(participant_type 2)으로 스스로 든다. 정원(사람 하나) · 수명(사람이 나가면 닫힘)도 hub 가 정한다. 페이지는 명단에 봇이 보이면 말하기를 켠다.
//   영상 에코도 그 봇이 되돌린다 — 한 사람 = user_id 하나다. 받는 층 고르기는 페이지가 SDK 봇 명령(room.botCommand · set_layer)으로 부른다.
// ★채팅(화상회의) — 채팅 공간을 만드는 관리 입구가 서버에 아직 없다(연:CAND-CHAT-SPACE-ADMIN). 그래서 서버의 개발 · 시험 도구 chat_seed 로
//   방 id 의 공간(space_id = room_id)을 만들고 들어오는 사람을 멤버로 넣는다(sdk-web examples/web/server.mjs 와 같은 길). OXLENS_CHAT_SEED ·
//   OXLENS_CHAT_DB 둘 다 있을 때만 하고(hub 시스템 파일 [chat] db 가 같은 sqlite: 파일이어야 한다 · memory: 는 도구가 못 닿는다), 없으면 채팅 없이 연다.
// ★쿵쿵따(kkt) — 심판은 앱 쪽 Python 프로세스(kkt/referee · HOOK 입구로 사실 구독 · 권한 ctl · context 202612/20261204a K2 · K15)다. 이 서버는
//   ①kkt 토큰에 입장 초기 권한(오디오만 · floor_request:false — 차례가 오면 심판이 ctl 로 올린다)을 싣고 ②방 · 사용자에 묶은 표(HMAC)를 같이 내고
//   ③페이지가 부르는 `/kkt/*` 를 심판으로 중계한다(`/kkt/internal/*` 은 중계하지 않는다 — 심판 ↔ AI 서비스 전용). KKT_URL · KKT_TICKET_SECRET 둘 다 있을 때만.
// ★AI 대화(talk · context 202612/20261205a) — 방문자마다 일반 방 하나(`talk-<코드>` · 코드는 이 서버가 짓는다). AI 는 대화 서비스(talk/agent)가 그 방에 띄우는
//   브리지(oxbridge-ai)다. 이 서버는 방 · 토큰 · 표(HMAC)를 내고 `GET /talk/events`(페이지 SSE — 열려 있는 동안 브리지가 산다) 하나만 대화 서비스로 중계한다.
//   TALK_URL · TALK_TICKET_SECRET 둘 다 있을 때만.
// --https: 다른 기기(폰)에서 붙는 판 — 브라우저는 https 에서만 마이크 · 카메라를 연다. LAN IP 인증서(mkcert)로 https 를 열고
//          hub 접속점을 같은 주소 아래로 중계한다. 미디어(RTP)는 sfud 로 곧장 간다.
//          ★중계는 SDK 가 부르는 경로만 넘긴다 — WS `/ws` 업그레이드 · `GET /rooms` · `GET /rooms/<방>`(재동기) · `POST /rooms/<방>/bot`(봇 명령). 나머지는 404.
//          hub 는 loopback 요청을 인증 없이 통과시키고 중계된 요청은 전부 loopback 에서 가므로, 접두 밑을 통째 넘기면 운영 API(`/admin`)가 망에 열린다.
import { execFile, execFileSync } from 'node:child_process'
import { createHmac, randomBytes } from 'node:crypto'
import dgram from 'node:dgram'
import { existsSync, mkdirSync, readFileSync } from 'node:fs'
import { appendFile, readFile, stat } from 'node:fs/promises'
import { createServer, request } from 'node:http'
import { createServer as createTlsServer } from 'node:https'
import { connect } from 'node:net'
import { dirname, extname, join, normalize, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'

const HERE = dirname(fileURLToPath(import.meta.url))
const STATIC = resolve(process.env.OXLENS_DEMO_STATIC ?? join(HERE, '..', 'build'))
const PORT = Number(process.env.PORT ?? 5590)
const BASE = process.env.OXLENS_BASE ?? 'http://127.0.0.1:1974/media'
const API_KEY = process.env.OXLENS_API_KEY ?? 'ox_k_demo'
const API_SECRET = process.env.OXLENS_API_SECRET ?? 'ox_s_demo'
// 실기 진단(로컬 판만) — 켜면 토큰 응답에 diag:true 를 싣고 페이지가 보낸 오디오 계측을 POST /diag 로 받아 한 줄씩 적는다
const DIAG_FILE = process.env.OXLENS_DEMO_DIAG_FILE ?? ''
const DIAG_MAX = 64 * 1024
const CHAT_SEED = process.env.OXLENS_CHAT_SEED
const CHAT_DB = process.env.OXLENS_CHAT_DB
const CHAT = Boolean(CHAT_SEED && CHAT_DB)
const CHAT_DEMOS = new Set(['meet'])
const HTTPS = process.argv.includes('--https')
const HUB = new URL(BASE)
const HUB_PATH = HUB.pathname.replace(/\/+$/, '')
const CERTS = join(HERE, '.certs')
const KKT_URL = process.env.KKT_URL ? new URL(process.env.KKT_URL) : null
const KKT_SECRET = process.env.KKT_TICKET_SECRET ?? ''
const KKT = Boolean(KKT_URL && KKT_SECRET)
const TALK_URL = process.env.TALK_URL ? new URL(process.env.TALK_URL) : null
const TALK_SECRET = process.env.TALK_TICKET_SECRET ?? ''
const TALK = Boolean(TALK_URL && TALK_SECRET)
// 쿵쿵따 입장 초기 권한(연:SES.http.TOKEN permission) — 오디오만 · 발언 요청은 심판이 차례마다 올린다
const KKT_PERMISSION = { publish_audio: true, publish_video: false, publish_screen: false, floor_request: false }

const DEMOS = new Set(['echo', 'meet', 'ptt', 'kkt', 'talk'])
// 봇 방 데모 → 봇 종류(연:RULE-ROOM-BOT-METHODS) — 방문자마다 방 하나 · 방 id 는 hub 가 짓는다
const BOT_ROOM = { echo: 'echo' }
// 방문자 id — 영문 대문자 + 숫자 3자(페이지가 정해 브라우저에 저장 · site/src/demo/shell.ts)
const USER_ID = /^[A-Z0-9]{3}$/
const CODE = /^[a-z0-9-]{1,32}$/
// hub 가 지은 봇 방 id(uuid) — 토큰 재발급 때 페이지가 돌려준다
const BOT_ROOM_ID = /^[0-9a-f-]{8,64}$/
// 방 수명(연:ROOM.http.CREATE_ROOM `unused_ttl_secs` · `departure_ttl_secs`) — 안 주면 서버 정책값(상용 기본 = 영구)이다.
// 나눠 드는 방(음성무전 · 화상회의)은 초대받은 사람이 들어올 틈을 둔다 — 아무도 안 오면 120s, 다 나가면 30s 뒤 거둔다. 봇 방은 수명을 싣지 않는다(hub 가 정한다)
const SHARED_TTL = { unused_ttl_secs: 120, departure_ttl_secs: 30 }
const ROOM_TTL = { ptt: SHARED_TTL, meet: SHARED_TTL, kkt: SHARED_TTL, talk: SHARED_TTL }
// 옛 주소 — 영상 에코는 에코(음성 · 영상)로 합쳤다(20261129)
const MOVED = { '/demo/video-echo': '/demo/echo/', '/demo/video-echo/': '/demo/echo/', '/demo/video-echo/index.html': '/demo/echo/' }

const MIME = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8',
  '.json': 'application/json', '.map': 'application/json', '.svg': 'image/svg+xml', '.png': 'image/png', '.webp': 'image/webp', '.ico': 'image/x-icon',
  '.woff2': 'font/woff2', '.txt': 'text/plain; charset=utf-8',
}

async function tokenFor(userId, claims = {}) {
  const r = await fetch(`${BASE}/auth/token`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ api_key: API_KEY, api_secret: API_SECRET, user_id: userId, ...claims }),
  })
  if (!r.ok) throw new Error(`auth/token ${r.status}`)
  return (await r.json()).token
}

// 진단 판 코덱 A/B — 고른 영상 코덱으로 방을 만든다(연:ROOM.http.CREATE_ROOM `media_codecs` · 방 속성 — 방이 사는 동안 그대로). 진단 판이 아니면 싣지 않는다(서버 기본).
//   · 화상회의(나눠 드는 방) — 방 코드 끝이 `-vp8` · `-h264` 이면 그 코덱. 초대받은 사람도 같은 코덱 방에 들도록 코덱이 방 이름에 붙어 H264 방과 VP8 방이 따로 선다
//   · 에코(봇 방 · 방문자마다 새 방) — 입장 화면 진단 칸의 「Video codec」(토큰 요청 `codec` · 없으면 Auto = 서버 기본). 봇 방도 media_codecs 를 받는다(연:RULE-ROOM-BOT-ROOM 은 room_id · 정원 · 수명만 거절)
// 서버 지원 밖이면 서버가 1005 로 거절한다.
const VIDEO_CODEC = { vp8: 'VP8', h264: 'H264' }
function mediaCodecsFor(demo, code, codec) {
  if (!DIAG_FILE) return null
  if (BOT_ROOM[demo]) return codec ? { video: VIDEO_CODEC[codec] } : null
  if (demo !== 'meet') return null
  const m = /-(vp8|h264)$/.exec(code)
  return m ? { video: VIDEO_CODEC[m[1]] } : null
}

async function createRoom(roomId, token, ttl, mediaCodecs = null) {
  const r = await fetch(`${BASE}/rooms`, {
    method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
    body: JSON.stringify({ room_id: roomId, name: roomId, ...(ttl ?? {}), ...(mediaCodecs ? { media_codecs: mediaCodecs } : {}) }),
  })
  if (!r.ok && r.status !== 409) throw new Error(`rooms ${r.status}`)
}

// 봇 방을 짓는다 — room_id · 정원 · 수명을 싣지 않는다(실으면 1002 · 연:RULE-ROOM-BOT-ROOM). 응답의 room_id 가 그 방이다
async function createBotRoom(kind, token, mediaCodecs = null) {
  const r = await fetch(`${BASE}/rooms`, {
    method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
    body: JSON.stringify({ name: kind, bot: kind, ...(mediaCodecs ? { media_codecs: mediaCodecs } : {}) }),
  })
  const b = await r.json().catch(() => ({}))
  if (!r.ok || typeof b.room_id !== 'string') throw new Error(`rooms ${r.status} ${b.name ?? ''}`.trim())
  return b.room_id
}

function json(res, status, body) {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' })
  res.end(JSON.stringify(body))
}

async function readJson(req) {
  let raw = ''
  for await (const chunk of req) {
    raw += chunk
    if (raw.length > 4096) throw new Error('body too large')
  }
  return JSON.parse(raw || '{}')
}

const execFileP = promisify(execFile)
const seeded = new Set()

// 채팅 공간을 마련하고 멤버로 넣는다(chat_seed — 위 머리 주석 · 이미 있는 공간 · 이미 멤버여도 성공한다). 실패해도 입장은 막지 않는다 — 채팅 칸만 안 보인다.
async function seedChat(spaceId, userId) {
  try {
    if (!seeded.has(spaceId)) {
      await execFileP(CHAT_SEED, [CHAT_DB, 'space', spaceId])
      seeded.add(spaceId)
    }
    await execFileP(CHAT_SEED, [CHAT_DB, 'join', spaceId, userId])
    return true
  } catch (e) {
    console.warn(`[chat] ${spaceId} ${userId} 공간을 마련하지 못함 — ${String(e.stderr ?? e.message ?? e).trim()}`)
    return false
  }
}

// 심판 표 — 페이지가 심판 SSE · 명령에 싣는다(남의 이름으로 시작 · 설정을 못 누르게). 심판(kkt/referee)이 같은 식으로 확인한다
function kktTicket(roomId, userId) {
  return createHmac('sha256', KKT_SECRET).update(`${roomId}\n${userId}`).digest('hex').slice(0, 32)
}

// 대화 서비스 표 — 같은 꼴(talk/agent 가 확인한다)
function talkTicket(roomId, userId) {
  return createHmac('sha256', TALK_SECRET).update(`${roomId}\n${userId}`).digest('hex').slice(0, 32)
}

// AI 대화 — 방문자마다 방 하나(코드는 이 서버가 짓는다) · 재발급은 받은 코드 그대로 토큰만
async function issueTalk(req, res, body) {
  if (!TALK) return json(res, 503, { error: 'talk' })
  const { userId } = body
  let { code } = body
  if (body.refresh === true) {
    if (typeof code !== 'string' || !CODE.test(code)) return json(res, 400, { error: 'code' })
  } else {
    code = randomBytes(5).toString('hex')
  }
  const roomId = `talk-${code}`
  try {
    const token = await tokenFor(userId)
    if (body.refresh !== true) await createRoom(roomId, token, ROOM_TTL.talk)
    return json(res, 200, { token, base: baseFor(req), roomId, code, talk: { ticket: talkTicket(roomId, userId) }, ...(DIAG_FILE ? { diag: true } : {}) })
  } catch (e) {
    return json(res, 502, { error: String(e instanceof Error ? e.message : e) })
  }
}

async function issue(req, res) {
  let body
  try { body = await readJson(req) } catch { return json(res, 400, { error: 'body' }) }
  const { demo, userId } = body
  let { code } = body
  if (typeof demo !== 'string' || !DEMOS.has(demo)) return json(res, 400, { error: 'demo' })
  if (typeof userId !== 'string' || !USER_ID.test(userId)) return json(res, 400, { error: 'userId' })
  if (demo === 'talk') return issueTalk(req, res, body)
  const botKind = BOT_ROOM[demo]
  // 봇 방의 토큰 재발급(tokenRequired)은 hub 가 지은 방 id 를 코드로 돌려받는다 — 방은 그대로 두고 토큰만 낸다(토큰은 방에 매이지 않는다)
  if (botKind && body.refresh === true) {
    if (typeof code !== 'string' || !BOT_ROOM_ID.test(code)) return json(res, 400, { error: 'code' })
    try {
      return json(res, 200, { token: await tokenFor(userId), base: baseFor(req), roomId: code, code, ...(DIAG_FILE ? { diag: true } : {}) })
    } catch (e) {
      return json(res, 502, { error: String(e instanceof Error ? e.message : e) })
    }
  }
  if (!botKind && (typeof code !== 'string' || !CODE.test(code))) return json(res, 400, { error: 'code' })
  const { codec } = body
  if (codec !== undefined && !Object.hasOwn(VIDEO_CODEC, codec)) return json(res, 400, { error: 'codec' })
  try {
    if (demo === 'kkt' && !KKT) return json(res, 503, { error: 'kkt' })
    const token = await tokenFor(userId, demo === 'kkt' ? { permission: KKT_PERMISSION } : {})
    if (botKind) {
      const roomId = await createBotRoom(botKind, token, mediaCodecsFor(demo, null, codec))
      return json(res, 200, { token, base: baseFor(req), roomId, code: roomId, ...(DIAG_FILE ? { diag: true } : {}) })
    }
    const roomId = `${demo}-${code}`
    await createRoom(roomId, token, ROOM_TTL[demo], mediaCodecsFor(demo, code, codec))
    const chat = CHAT && CHAT_DEMOS.has(demo) ? await seedChat(roomId, userId) : false
    const kkt = demo === 'kkt' ? { kkt: { ticket: kktTicket(roomId, userId) } } : {}
    return json(res, 200, { token, base: baseFor(req), roomId, code, ...kkt, ...(chat ? { chat } : {}), ...(DIAG_FILE ? { diag: true } : {}) })
  } catch (e) {
    return json(res, 502, { error: String(e instanceof Error ? e.message : e) })
  }
}

// 페이지 진단 한 줄 → diag.jsonl
async function diag(req, res) {
  let raw = ''
  for await (const chunk of req) {
    raw += chunk
    if (raw.length > DIAG_MAX) { res.writeHead(413); return res.end() }
  }
  let rec
  try { rec = JSON.parse(raw) } catch { return json(res, 400, { error: 'body' }) }
  if (typeof rec !== 'object' || rec === null || Array.isArray(rec)) return json(res, 400, { error: 'body' })
  const line = JSON.stringify({ serverAt: new Date().toISOString(), ip: req.socket.remoteAddress, ...rec })
  await appendFile(DIAG_FILE, line + '\n').catch((e) => console.warn(`[diag] 못 적음 — ${e.message}`))
  res.writeHead(204)
  res.end()
}

function baseFor(req) {
  return HTTPS ? `https://${req.headers.host}${HUB.pathname}` : BASE
}

async function serveStatic(res, pathname) {
  let p = normalize(decodeURIComponent(pathname))
  if (p.split(/[\\/]/).some((x) => x.startsWith('.'))) { res.writeHead(404); return res.end() }
  let file = resolve(STATIC, `.${p}`)
  if (file !== STATIC && !file.startsWith(STATIC + sep)) { res.writeHead(404); return res.end() }
  try {
    if ((await stat(file)).isDirectory()) file = join(file, 'index.html')
  } catch {
    if (!extname(file)) file = join(file, 'index.html')
  }
  try {
    const data = await readFile(file)
    const hashed = p.startsWith('/assets/')
    res.writeHead(200, { 'Content-Type': MIME[extname(file)] ?? 'application/octet-stream', 'Cache-Control': hashed ? 'public, max-age=31536000, immutable' : 'no-store' })
    res.end(data)
  } catch {
    if (!existsSync(STATIC)) {
      res.writeHead(503, { 'Content-Type': 'text/plain; charset=utf-8' })
      return res.end(`Site build not found — run npm run build first (${STATIC})`)
    }
    res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' }); res.end('not found')
  }
}

function lanIp() {
  return new Promise((resolveIp, reject) => {
    const s = dgram.createSocket('udp4')
    s.on('error', reject)
    s.connect(53, '8.8.8.8', () => {
      const ip = s.address().address
      s.close()
      if (!ip || ip.startsWith('127.') || ip === '0.0.0.0') reject(new Error(`LAN IP 를 못 찾았다(${ip})`))
      else resolveIp(ip)
    })
  })
}

function tlsFor(ip) {
  if (process.env.OXLENS_TLS_CERT && process.env.OXLENS_TLS_KEY) {
    return { cert: readFileSync(process.env.OXLENS_TLS_CERT), key: readFileSync(process.env.OXLENS_TLS_KEY), ca: null }
  }
  let caRoot
  try { caRoot = execFileSync('mkcert', ['-CAROOT'], { encoding: 'utf8' }).trim() } catch {
    throw new Error('mkcert 가 없다 — `brew install mkcert && mkcert -install` 하거나 OXLENS_TLS_CERT · OXLENS_TLS_KEY 로 인증서를 준다')
  }
  mkdirSync(CERTS, { recursive: true })
  const cert = join(CERTS, `${ip}.pem`)
  const key = join(CERTS, `${ip}-key.pem`)
  if (!existsSync(cert) || !existsSync(key)) {
    execFileSync('mkcert', ['-cert-file', cert, '-key-file', key, ip, 'localhost', '127.0.0.1'], { stdio: 'ignore' })
  }
  const ca = join(caRoot, 'rootCA.pem')
  return { cert: readFileSync(cert), key: readFileSync(key), ca: existsSync(ca) ? readFileSync(ca) : null }
}

function notFound(res) {
  res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' })
  res.end('not found')
}

function underHub(pathname) {
  return pathname === HUB_PATH || pathname.startsWith(`${HUB_PATH}/`)
}

function mentionsAdmin(pathname) {
  let p = pathname
  try { p = decodeURIComponent(pathname) } catch { return true }
  return /(^|\/)admin(\/|$)/i.test(p)
}

function relayTarget(req, upgrade) {
  const u = new URL(req.url ?? '/', 'http://localhost')
  if (mentionsAdmin(u.pathname) || !underHub(u.pathname)) return null
  const rest = u.pathname.slice(HUB_PATH.length)
  if (req.method === 'POST') {
    const m = /^\/rooms\/([A-Za-z0-9._~%-]+)\/bot$/.exec(rest)
    if (upgrade || !m) return null
    const room = decodeURIComponent(m[1])
    return room.includes('/') || room.includes('\\') ? null : u.pathname
  }
  if (req.method !== 'GET') return null
  if (upgrade) return rest === '/ws' ? u.pathname : null
  if (rest === '/rooms' || /^\/rooms\/[A-Za-z0-9._~%-]+$/.test(rest)) {
    const room = decodeURIComponent(rest.slice('/rooms/'.length))
    if (room.includes('/') || room.includes('\\')) return null
    return u.pathname + u.search
  }
  return null
}

function proxyHttp(req, res) {
  const path = relayTarget(req, false)
  if (!path) return notFound(res)
  const up = request({ host: HUB.hostname, port: Number(HUB.port || 80), method: req.method, path, headers: req.headers }, (r) => {
    res.writeHead(r.statusCode ?? 502, r.headers)
    r.pipe(res)
  })
  up.on('error', (e) => { res.writeHead(502, { 'Content-Type': 'text/plain; charset=utf-8' }); res.end(`Can't reach the hub: ${e.message}`) })
  req.pipe(up)
}

function proxyUpgrade(req, socket, head) {
  const path = relayTarget(req, true)
  if (!path) {
    socket.end('HTTP/1.1 404 Not Found\r\nConnection: close\r\nContent-Length: 0\r\n\r\n')
    return
  }
  const up = connect(Number(HUB.port || 80), HUB.hostname, () => {
    const lines = [`GET ${path} HTTP/${req.httpVersion}`]
    for (let i = 0; i < req.rawHeaders.length; i += 2) lines.push(`${req.rawHeaders[i]}: ${req.rawHeaders[i + 1]}`)
    up.write(lines.join('\r\n') + '\r\n\r\n')
    if (head?.length) up.write(head)
    up.pipe(socket)
    socket.pipe(up)
  })
  const closeBoth = () => { up.destroy(); socket.destroy() }
  up.on('error', closeBoth)
  socket.on('error', closeBoth)
}

// 쿵쿵따 심판 중계 — 공개 셋만(GET /kkt/time · GET /kkt/events · POST /kkt/cmd). SSE 는 그대로 흘린다
function proxyKkt(req, res, url) {
  const ok = (req.method === 'GET' && (url.pathname === '/kkt/time' || url.pathname === '/kkt/events')) || (req.method === 'POST' && url.pathname === '/kkt/cmd')
  if (!KKT || !ok) return notFound(res)
  const headers = { 'Content-Type': req.headers['content-type'] ?? 'application/json' }
  if (req.headers['content-length']) headers['Content-Length'] = req.headers['content-length']
  const up = request({ host: KKT_URL.hostname, port: Number(KKT_URL.port || 80), method: req.method, path: url.pathname + url.search, headers }, (r) => {
    res.writeHead(r.statusCode ?? 502, r.headers)
    res.flushHeaders?.()
    r.pipe(res)
  })
  up.on('error', (e) => { if (!res.headersSent) json(res, 502, { error: `referee ${e.message}` }); else res.end() })
  res.on('close', () => up.destroy())
  req.pipe(up)
}

// AI 대화 서비스 중계 — 페이지 SSE 하나만(GET /talk/events) · 그대로 흘린다
function proxyTalk(req, res, url) {
  if (!TALK || req.method !== 'GET' || url.pathname !== '/talk/events') return notFound(res)
  const up = request({ host: TALK_URL.hostname, port: Number(TALK_URL.port || 80), method: 'GET', path: url.pathname + url.search }, (r) => {
    res.writeHead(r.statusCode ?? 502, r.headers)
    res.flushHeaders?.()
    r.pipe(res)
  })
  up.on('error', (e) => { if (!res.headersSent) json(res, 502, { error: `talk ${e.message}` }); else res.end() })
  res.on('close', () => up.destroy())
  up.end()
}

let caCert = null

async function handle(req, res) {
  const url = new URL(req.url ?? '/', 'http://localhost')
  if (mentionsAdmin(url.pathname)) return notFound(res)
  if (HTTPS && underHub(url.pathname)) return proxyHttp(req, res)
  if (HTTPS && url.pathname === '/ca.crt' && caCert) {
    res.writeHead(200, { 'Content-Type': 'application/x-x509-ca-cert', 'Content-Disposition': 'attachment; filename="oxlens-dev-ca.crt"' })
    return res.end(caCert)
  }
  if (url.pathname === '/diag/config') {
    if (!DIAG_FILE) return notFound(res)
    return json(res, 200, { enabled: true })
  }
  if (url.pathname === '/diag') {
    if (!DIAG_FILE) return notFound(res)
    if (req.method !== 'POST') { res.writeHead(405); return res.end() }
    return diag(req, res)
  }
  if (url.pathname.startsWith('/kkt/')) return proxyKkt(req, res, url)
  if (url.pathname.startsWith('/talk/')) return proxyTalk(req, res, url)
  if (url.pathname === '/token') {
    if (req.method !== 'POST') { res.writeHead(405); return res.end() }
    return issue(req, res)
  }
  if (req.method !== 'GET' && req.method !== 'HEAD') { res.writeHead(405); return res.end() }
  if (Object.hasOwn(MOVED, url.pathname)) { res.writeHead(301, { Location: `${MOVED[url.pathname]}${url.search}` }); return res.end() }
  return serveStatic(res, url.pathname)
}

if (HTTPS) {
  const ip = await lanIp()
  const { cert, key, ca } = tlsFor(ip)
  caCert = ca
  const server = createTlsServer({ cert, key }, handle)
  server.on('upgrade', proxyUpgrade)
  server.listen(PORT, '0.0.0.0', () => {
    console.log(`oxlens demo  https://${ip}:${PORT}   (hub ${BASE} 를 ${HUB.pathname} 로 중계 · 정적 ${STATIC})`)
    console.log(`  폰 — 같은 와이파이에서 위 주소 · 경고가 뜨면 CA 를 깔거나(https://${ip}:${PORT}/ca.crt) 한 번 넘긴다`)
  })
} else {
  createServer(handle).listen(PORT, () => {
    console.log(`oxlens demo  http://localhost:${PORT}   (hub ${BASE} · 채팅 ${CHAT ? CHAT_DB : '없음'} · 정적 ${STATIC})`)
  })
}

// author: kodeholic (powered by Claude)
// 데모 사이트 앱 서버 — 정적 파일(build/) · 토큰 발급 · 방 만들기. Node 18 이상, 의존성 없음.
// ★API 비밀은 이 서버에만 둔다(연:RULE-TRN-HTTP-AUTH-TWO) — 페이지는 POST /token 만 부르고 hub 의 /auth/token 을 직접 부르지 않는다.
// ★방 id 는 이 서버가 짓는다 — `<데모>-<코드>`. 데모 이름과 코드 글자를 여기서 거르므로 페이지가 임의의 방에 토큰을 받아 가지 못한다.
// ★에코(방문자마다 방 하나)는 입장 때 방 + 에코 봇 하나를 붙인다 — 방을 만들고(수명 TTL 을 준다) · 봇 토큰(participant_type 2)을 발급해
//   봇 프로세스(bots/echo · loopback 제어 HTTP)에 「이 방에 들어가라」를 부르고 · 봇이 들어간 뒤에 방문자 토큰을 낸다. 봇은 방문자가 나가면 스스로 나간다.
// ★영상 에코(방문자마다 방 하나)는 봇 없이 같은 페이지가 두 번째 클라이언트(수신 전용 · `receiver-<코드>`)로 내 영상을 받는다 — 토큰을 둘 낸다.
// ★음성무전 방에는 방 안의 누구든 에코 봇을 부를 수 있다(POST /bot) — 같은 봇 프로세스가 `echo-bot-p-<코드>` 신원으로 그 방에 든다(에코 방 봇 `echo-bot-<코드>` 와 안 겹치게).
// ★채팅(화상회의) — 채팅 공간을 만드는 관리 입구가 서버에 아직 없다(연:CAND-CHAT-SPACE-ADMIN). 그래서 서버의 개발 · 시험 도구 chat_seed 로
//   방 id 의 공간(space_id = room_id)을 만들고 들어오는 사람을 멤버로 넣는다(sdk-web examples/web/server.mjs 와 같은 길). OXLENS_CHAT_SEED ·
//   OXLENS_CHAT_DB 둘 다 있을 때만 하고(hub 시스템 파일 [chat] db 가 같은 sqlite: 파일이어야 한다 · memory: 는 도구가 못 닿는다), 없으면 채팅 없이 연다.
// --https: 다른 기기(폰)에서 붙는 판 — 브라우저는 https 에서만 마이크 · 카메라를 연다. LAN IP 인증서(mkcert)로 https 를 열고
//          hub 접속점을 같은 주소 아래로 중계한다. 미디어(RTP)는 sfud 로 곧장 간다.
//          ★중계는 SDK 가 부르는 경로만 넘긴다 — WS `/ws` 업그레이드 · `GET /rooms` · `GET /rooms/<방>`(재동기). 나머지는 404.
//          hub 는 loopback 요청을 인증 없이 통과시키고 중계된 요청은 전부 loopback 에서 가므로, 접두 밑을 통째 넘기면 운영 API(`/admin`)가 망에 열린다.
import { execFile, execFileSync } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import dgram from 'node:dgram'
import { existsSync, mkdirSync, readFileSync } from 'node:fs'
import { appendFile, readdir, readFile, stat } from 'node:fs/promises'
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
const ECHO_BOT = process.env.OXLENS_ECHO_BOT ?? 'http://127.0.0.1:5591'
// 실기 진단(로컬 판만) — 켜면 토큰 응답에 diag:true 를 싣고 페이지가 보낸 오디오 계측을 POST /diag 로 받아 한 줄씩 적는다
const DIAG_FILE = process.env.OXLENS_DEMO_DIAG_FILE ?? ''
const DIAG_MAX = 64 * 1024
// 에코 봇이 되울림마다 받은 말을 남긴 Ogg 폴더(봇 --dump-dir) — 진단 판에서 /diag/echo-ogg/ 로 들어 본다
const DIAG_OGG = process.env.OXLENS_DEMO_DIAG_OGG ?? ''
const CHAT_SEED = process.env.OXLENS_CHAT_SEED
const CHAT_DB = process.env.OXLENS_CHAT_DB
const CHAT = Boolean(CHAT_SEED && CHAT_DB)
const CHAT_DEMOS = new Set(['meet'])
const HTTPS = process.argv.includes('--https')
const HUB = new URL(BASE)
const HUB_PATH = HUB.pathname.replace(/\/+$/, '')
const CERTS = join(HERE, '.certs')

const DEMOS = new Set(['echo', 'meet', 'ptt', 'kkt'])
const PER_VISITOR = new Set(['echo'])
// 방문자 id — 영문 대문자 + 숫자 3자(페이지가 정해 브라우저에 저장 · site/src/demo/shell.ts). 봇(echo-bot-*) · 에코 영상 수신(receiver-*) id 는 여기서 짓고 이 검사를 거치지 않는다
const USER_ID = /^[A-Z0-9]{3}$/
const CODE = /^[a-z0-9-]{1,32}$/
const BOT_PREFIX = 'echo-bot-'
const BOT_DEMOS = new Set(['ptt'])
// 에코의 수신 전용 참가자 — 카메라를 켜면 같은 페이지가 두 번째 클라이언트로 든다(자기 트랙은 구독할 수 없다 · 연:TRK.C.any.mine_other). 방문자가 이 이름을 못 쓰게 막는다
const RECEIVER_PREFIX = 'receiver-'
// 방 수명(연:ROOM.op.ROOM_CREATE `unused_ttl_secs` · `departure_ttl_secs`) — 안 주면 서버 정책값(상용 기본 = 영구)이다.
// 에코 방은 방문자 하나 + 봇 하나라 다 나가면 바로 거둔다. 봇이 먼저 들어가므로 unused 는 봇이 못 들어간 때의 몫이다.
// 나눠 드는 방(음성무전 · 화상회의)은 초대받은 사람이 들어올 틈을 둔다 — 아무도 안 오면 120s, 다 나가면 30s 뒤 거둔다.
const SHARED_TTL = { unused_ttl_secs: 120, departure_ttl_secs: 30 }
const VISITOR_TTL = { unused_ttl_secs: 30, departure_ttl_secs: 5 }
const ROOM_TTL = { echo: VISITOR_TTL, ptt: SHARED_TTL, meet: SHARED_TTL, kkt: SHARED_TTL }
// 옛 주소 — 영상 에코는 에코(음성 · 영상)로 합쳤다(20261129)
const MOVED = { '/demo/video-echo': '/demo/echo/', '/demo/video-echo/': '/demo/echo/', '/demo/video-echo/index.html': '/demo/echo/' }

const MIME = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8',
  '.json': 'application/json', '.map': 'application/json', '.svg': 'image/svg+xml', '.png': 'image/png', '.webp': 'image/webp', '.ico': 'image/x-icon',
  '.woff2': 'font/woff2', '.txt': 'text/plain; charset=utf-8',
}

async function tokenFor(userId, participantType) {
  const r = await fetch(`${BASE}/auth/token`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ api_key: API_KEY, api_secret: API_SECRET, user_id: userId, ...(participantType ? { participant_type: participantType } : {}) }),
  })
  if (!r.ok) throw new Error(`auth/token ${r.status}`)
  return (await r.json()).token
}

// 진단 판 코덱 A/B(화상회의만) — 방 코드 끝이 `-vp8` · `-h264` 이면 그 영상 코덱으로 방을 만든다(연:ROOM.http.CREATE_ROOM `media_codecs` · 방 속성 — 방이 사는 동안 그대로).
// 코덱이 방 이름에 붙어 있어 H264 방과 VP8 방이 따로 선다. 진단 판이 아니면 이름만 다를 뿐 기본 코덱(H264) 방이다. 서버 지원 밖이면 서버가 1005 로 거절한다.
const CODEC_SUFFIX = { vp8: 'VP8', h264: 'H264' }
function mediaCodecsFor(demo, code) {
  if (!DIAG_FILE || demo !== 'meet') return null
  const m = /-(vp8|h264)$/.exec(code)
  return m ? { video: CODEC_SUFFIX[m[1]] } : null
}

async function createRoom(roomId, token, ttl, mediaCodecs = null) {
  const r = await fetch(`${BASE}/rooms`, {
    method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
    body: JSON.stringify({ room_id: roomId, name: roomId, ...(ttl ?? {}), ...(mediaCodecs ? { media_codecs: mediaCodecs } : {}) }),
  })
  if (!r.ok && r.status !== 409) throw new Error(`rooms ${r.status}`)
}

class BotError extends Error {
  constructor(code, detail) { super(`${code}${detail ? ` · ${detail}` : ''}`); this.code = code }
}

// 에코 봇을 방에 들인다 — 봇이 들어가 발행까지 끝내야 돌아온다(그 뒤에 방문자가 들어간다)
async function summonEchoBot(roomId, user) {
  const token = await tokenFor(user, 2)
  let r
  try {
    r = await fetch(`${ECHO_BOT}/rooms`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ base: BASE, room: roomId, user, token }),
      signal: AbortSignal.timeout(20_000),
    })
  } catch (e) {
    throw new BotError('bot_unreachable', e instanceof Error ? e.message : String(e))
  }
  if (r.status === 503) throw new BotError('bot_busy')
  if (r.status === 409) return user
  if (!r.ok) {
    const b = await r.json().catch(() => ({}))
    throw new BotError('bot_failed', `${r.status} ${b.detail ?? b.error ?? ''}`.trim())
  }
  return user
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

// POST /bot { demo, code } — 나눠 드는 방에 에코 봇을 들인다(음성무전만). 이미 있으면 그대로 200.
async function summon(req, res) {
  let body
  try { body = await readJson(req) } catch { return json(res, 400, { error: 'body' }) }
  const { demo, code } = body
  if (typeof demo !== 'string' || !BOT_DEMOS.has(demo)) return json(res, 400, { error: 'demo' })
  if (typeof code !== 'string' || !CODE.test(code)) return json(res, 400, { error: 'code' })
  const roomId = `${demo}-${code}`
  try {
    const bot = await summonEchoBot(roomId, `${BOT_PREFIX}p-${code}`)
    return json(res, 200, { bot })
  } catch (e) {
    if (e instanceof BotError) {
      console.warn(`[echo] ${roomId} 봇을 붙이지 못함 — ${e.message}`)
      return json(res, 503, { error: e.code })
    }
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
  if (userId.startsWith(BOT_PREFIX) || userId.startsWith(RECEIVER_PREFIX)) return json(res, 400, { error: 'userId' })
  const perVisitor = PER_VISITOR.has(demo)
  // 방문자마다 방 하나인 데모는 코드를 늘 여기서 짓는다 — 남의 에코 방 코드로 토큰을 받아 가지 못하게
  if (perVisitor) code = randomBytes(4).toString('hex')
  else if (typeof code !== 'string' || !CODE.test(code)) return json(res, 400, { error: 'code' })
  const roomId = `${demo}-${code}`
  // 토큰 재발급(tokenRequired)은 같은 방 코드로 다시 부른다 — 방 · 봇은 그대로 두고 토큰만 낸다
  const refresh = perVisitor && typeof body.code === 'string' && CODE.test(body.code) && body.refresh === true
  try {
    // 에코는 같은 방에 수신 전용 참가자 토큰을 하나 더 낸다(카메라를 켜면 쓴다 · 재발급 때도 둘 다)
    const peerFor = async (c) => {
      if (demo !== 'echo') return {}
      const peerId = `${RECEIVER_PREFIX}${c}`
      return { peer: { userId: peerId, token: await tokenFor(peerId) } }
    }
    if (refresh) {
      const token = await tokenFor(userId)
      return json(res, 200, { token, base: baseFor(req), roomId: `${demo}-${body.code}`, code: body.code, ...(await peerFor(body.code)), ...(DIAG_FILE ? { diag: true } : {}) })
    }
    const token = await tokenFor(userId)
    await createRoom(roomId, token, ROOM_TTL[demo], mediaCodecsFor(demo, code))
    const bot = demo === 'echo' ? await summonEchoBot(roomId, `${BOT_PREFIX}${code}`) : undefined
    const chat = CHAT && CHAT_DEMOS.has(demo) ? await seedChat(roomId, userId) : false
    return json(res, 200, { token, base: baseFor(req), roomId, code, ...(bot ? { bot } : {}), ...(await peerFor(code)), ...(chat ? { chat } : {}), ...(DIAG_FILE ? { diag: true } : {}) })
  } catch (e) {
    if (e instanceof BotError) {
      console.warn(`[echo] ${roomId} 봇을 붙이지 못함 — ${e.message}`)
      return json(res, 503, { error: e.code })
    }
    return json(res, 502, { error: String(e instanceof Error ? e.message : e) })
  }
}

// 페이지 진단 한 줄 → diag.jsonl. 남이 말한 한 번(rx-talk)이 에코 봇의 것이면 봇이 잰 마지막 되울림 수치(last)를 곁들인다
async function diag(req, res) {
  let raw = ''
  for await (const chunk of req) {
    raw += chunk
    if (raw.length > DIAG_MAX) { res.writeHead(413); return res.end() }
  }
  let rec
  try { rec = JSON.parse(raw) } catch { return json(res, 400, { error: 'body' }) }
  if (typeof rec !== 'object' || rec === null || Array.isArray(rec)) return json(res, 400, { error: 'body' })
  if (rec.kind === 'rx-talk' && typeof rec.from === 'string' && rec.from.startsWith(BOT_PREFIX)) {
    rec.bot = await fetch(`${ECHO_BOT}/rooms`).then((r) => r.json()).then((b) => b.rooms?.find((x) => x.user === rec.from)?.last ?? null).catch(() => null)
  }
  const line = JSON.stringify({ serverAt: new Date().toISOString(), ip: req.socket.remoteAddress, ...rec })
  await appendFile(DIAG_FILE, line + '\n').catch((e) => console.warn(`[diag] 못 적음 — ${e.message}`))
  res.writeHead(204)
  res.end()
}

// 받은 말 Ogg — 빈 이름이면 최근 것부터 목록(재생기 · 파일 이름 · 크기 · 시각), 이름이면 그 파일
async function echoOgg(res, name) {
  if (name === '') {
    const files = (await readdir(DIAG_OGG).catch(() => [])).filter((f) => /^[a-z0-9-]+\.ogg$/.test(f))
    const rows = await Promise.all(files.map(async (f) => ({ f, st: await stat(join(DIAG_OGG, f)) })))
    rows.sort((a, b) => b.st.mtimeMs - a.st.mtimeMs)
    const esc = (x) => x.replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c])
    const items = rows.slice(0, 50).map(({ f, st }) => `<li><div>${esc(f)} · ${Math.round(st.size / 1024)} KB · ${esc(st.mtime.toLocaleString('en-US'))}</div><audio controls preload="none" src="${esc(f)}"></audio></li>`).join('')
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' })
    return res.end(`<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>Echo bot input</title><style>body{font-family:system-ui;margin:16px}li{margin:0 0 16px}audio{width:100%}</style><h1>Echo bot input (local diagnostics)</h1><p>What the bot received for each echo, newest first</p><ul>${items || '<li>None yet</li>'}</ul>`)
  }
  if (!/^[a-z0-9-]+\.ogg$/.test(name)) return notFound(res)
  try {
    const data = await readFile(join(DIAG_OGG, name))
    res.writeHead(200, { 'Content-Type': 'audio/ogg', 'Cache-Control': 'no-store' })
    return res.end(data)
  } catch { return notFound(res) }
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
  if (mentionsAdmin(u.pathname) || !underHub(u.pathname) || req.method !== 'GET') return null
  const rest = u.pathname.slice(HUB_PATH.length)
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
  const up = request({ host: HUB.hostname, port: Number(HUB.port || 80), method: 'GET', path, headers: req.headers }, (r) => {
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

let caCert = null

async function handle(req, res) {
  const url = new URL(req.url ?? '/', 'http://localhost')
  if (mentionsAdmin(url.pathname)) return notFound(res)
  if (HTTPS && underHub(url.pathname)) return proxyHttp(req, res)
  if (HTTPS && url.pathname === '/ca.crt' && caCert) {
    res.writeHead(200, { 'Content-Type': 'application/x-x509-ca-cert', 'Content-Disposition': 'attachment; filename="oxlens-dev-ca.crt"' })
    return res.end(caCert)
  }
  if (url.pathname.startsWith('/diag/echo-ogg/')) {
    if (!DIAG_FILE || !DIAG_OGG) return notFound(res)
    return echoOgg(res, url.pathname.slice('/diag/echo-ogg/'.length))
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
  if (url.pathname === '/token') {
    if (req.method !== 'POST') { res.writeHead(405); return res.end() }
    return issue(req, res)
  }
  if (url.pathname === '/bot') {
    if (req.method !== 'POST') { res.writeHead(405); return res.end() }
    return summon(req, res)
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
    console.log(`oxlens demo  http://localhost:${PORT}   (hub ${BASE} · 에코 봇 ${ECHO_BOT} · 채팅 ${CHAT ? CHAT_DB : '없음'} · 정적 ${STATIC})`)
  })
}

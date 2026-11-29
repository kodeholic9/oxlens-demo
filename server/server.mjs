// author: kodeholic (powered by Claude)
// 데모 사이트 앱 서버 — 정적 파일(build/) · 토큰 발급 · 방 만들기. Node 18 이상, 의존성 없음.
// ★API 비밀은 이 서버에만 둔다(연:RULE-TRN-HTTP-AUTH-TWO) — 페이지는 POST /token 만 부르고 hub 의 /auth/token 을 직접 부르지 않는다.
// ★방 id 는 이 서버가 짓는다 — `<데모>-<코드>`. 데모 이름과 코드 글자를 여기서 거르므로 페이지가 임의의 방에 토큰을 받아 가지 못한다.
// --https: 다른 기기(폰)에서 붙는 판 — 브라우저는 https 에서만 마이크 · 카메라를 연다. LAN IP 인증서(mkcert)로 https 를 열고
//          hub 접속점(HTTP · WebSocket)을 같은 주소 아래로 중계한다. 미디어(RTP)는 sfud 로 곧장 간다.
import { execFileSync } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import dgram from 'node:dgram'
import { existsSync, mkdirSync, readFileSync } from 'node:fs'
import { readFile, stat } from 'node:fs/promises'
import { createServer, request } from 'node:http'
import { createServer as createTlsServer } from 'node:https'
import { connect } from 'node:net'
import { dirname, extname, join, normalize, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = dirname(fileURLToPath(import.meta.url))
const STATIC = resolve(process.env.OXLENS_DEMO_STATIC ?? join(HERE, '..', 'build'))
const PORT = Number(process.env.PORT ?? 5590)
const BASE = process.env.OXLENS_BASE ?? 'http://127.0.0.1:1974/media'
const API_KEY = process.env.OXLENS_API_KEY ?? 'ox_k_demo'
const API_SECRET = process.env.OXLENS_API_SECRET ?? 'ox_s_demo'
const HTTPS = process.argv.includes('--https')
const HUB = new URL(BASE)
const CERTS = join(HERE, '.certs')

const DEMOS = new Set(['echo', 'meet', 'ptt', 'kkt'])
const PER_VISITOR = new Set(['echo'])
const USER_ID = /^[\p{L}\p{N}_-]{1,24}$/u
const CODE = /^[a-z0-9-]{1,32}$/

const MIME = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8',
  '.json': 'application/json', '.map': 'application/json', '.svg': 'image/svg+xml', '.png': 'image/png', '.ico': 'image/x-icon',
  '.woff2': 'font/woff2', '.txt': 'text/plain; charset=utf-8',
}

async function tokenFor(userId) {
  const r = await fetch(`${BASE}/auth/token`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ api_key: API_KEY, api_secret: API_SECRET, user_id: userId }),
  })
  if (!r.ok) throw new Error(`auth/token ${r.status}`)
  return (await r.json()).token
}

async function createRoom(roomId, token) {
  const r = await fetch(`${BASE}/rooms`, {
    method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
    body: JSON.stringify({ room_id: roomId, name: roomId }),
  })
  if (!r.ok && r.status !== 409) throw new Error(`rooms ${r.status}`)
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

async function issue(req, res) {
  let body
  try { body = await readJson(req) } catch { return json(res, 400, { error: 'body' }) }
  const { demo, userId } = body
  let { code } = body
  if (typeof demo !== 'string' || !DEMOS.has(demo)) return json(res, 400, { error: 'demo' })
  if (typeof userId !== 'string' || !USER_ID.test(userId)) return json(res, 400, { error: 'userId' })
  if (code === undefined || code === null || code === '') {
    if (!PER_VISITOR.has(demo)) return json(res, 400, { error: 'code' })
    code = randomBytes(4).toString('hex')
  }
  if (typeof code !== 'string' || !CODE.test(code)) return json(res, 400, { error: 'code' })
  const roomId = `${demo}-${code}`
  try {
    const token = await tokenFor(userId)
    await createRoom(roomId, token)
    return json(res, 200, { token, base: HTTPS ? `https://${req.headers.host}${HUB.pathname}` : BASE, roomId, code })
  } catch (e) {
    return json(res, 502, { error: String(e instanceof Error ? e.message : e) })
  }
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
      return res.end(`사이트 산출물이 없다 — 먼저 npm run build (${STATIC})`)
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

function proxyHttp(req, res) {
  const up = request({ host: HUB.hostname, port: Number(HUB.port || 80), method: req.method, path: req.url, headers: req.headers }, (r) => {
    res.writeHead(r.statusCode ?? 502, r.headers)
    r.pipe(res)
  })
  up.on('error', (e) => { res.writeHead(502, { 'Content-Type': 'text/plain; charset=utf-8' }); res.end(`hub 에 못 닿는다: ${e.message}`) })
  req.pipe(up)
}

function proxyUpgrade(req, socket, head) {
  if (!req.url?.startsWith(HUB.pathname)) return socket.destroy()
  const up = connect(Number(HUB.port || 80), HUB.hostname, () => {
    const lines = [`${req.method} ${req.url} HTTP/${req.httpVersion}`]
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
  if (HTTPS && url.pathname.startsWith(HUB.pathname)) return proxyHttp(req, res)
  if (HTTPS && url.pathname === '/ca.crt' && caCert) {
    res.writeHead(200, { 'Content-Type': 'application/x-x509-ca-cert', 'Content-Disposition': 'attachment; filename="oxlens-dev-ca.crt"' })
    return res.end(caCert)
  }
  if (url.pathname === '/token') {
    if (req.method !== 'POST') { res.writeHead(405); return res.end() }
    return issue(req, res)
  }
  if (req.method !== 'GET' && req.method !== 'HEAD') { res.writeHead(405); return res.end() }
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
    console.log(`oxlens demo  http://localhost:${PORT}   (hub ${BASE} · 정적 ${STATIC})`)
  })
}

// author: kodeholic (powered by Claude)
// 맥에서 데모 한 벌을 한 번에 띄우고 내린다 — hub(+ sfud · 봇 유닛 oxbotd) · 앱 서버. 의존성 없음.
// 에코 데모의 봇은 hub 감독자가 띄우는 봇 유닛 oxbotd 다(봇 방 `bot:"echo"` — 연:RULE-ROOM-BOT-ROOM).
//   node scripts/local.mjs up [--https] [--no-build] [--kkt]   띄운다(앞에 붙어 있다 · Ctrl+C 로 모두 내린다)
//   node scripts/local.mjs down                         다른 창에서 띄운 것까지 내린다(.local/pids.json)
// hub · sfud · oxbotd 는 형제 저장소 oxlens-sfu 의 바이너리를 쓴다(짓지 않는다 — 그 target 은 다른 작업과 같이 쓴다).
// 포트는 2층 시험(oxe2epy · hub 1974~1976)과 겹치지 않게 1984 판을 기본으로 둔다. 설정 파일 · 로그는 .local/ 에 둔다(git 밖) · 직전 실행 로그는 *.prev.out.
// 채팅(화상회의): hub 의 채팅 저장소를 .local/data/chat.db(sqlite)로 켜고, 공간은 앱 서버가 서버의 개발 · 시험 도구 chat_seed 로 만든다
// (공간 관리 입구가 아직 없다 — server/server.mjs 머리). chat_seed 가 없으면 채팅 없이 띄운다.
// AI 대화(context 202612/20261205a): aidemo venv · 브리지 · llama.cpp llama-server · Qwen3.5-4B 가 다 있으면 LLM 서버(aidemo llm.sh)와 대화 서비스(talk/agent)를 띄운다.
//   브리지(oxbridge-ai)는 대화 서비스가 방마다 띄운다. 하나라도 없으면 AI 대화 없이 띄운다(그 데모는 503).
// 쿵쿵따(context 202612/20261204a K16 · 20261205 보류): `--kkt` 일 때만 심판(kkt/referee · kkt/.venv) 과 AI 서비스(kkt/ai · oxlens-labs/aidemo/.venv)도 띄운다.
//   심판은 HOOK 입구(zenoh · mTLS)로 붙는 3rd 계정 ox_k_kkt 다 — 시스템 파일에 그 계정 · [hook] 입구를 넣고 시험 PKI 를 .local/pki 에 openssl 로 짓는다.
//   브리지(oxbridge-ai)는 심판이 방마다 띄운다. kkt/.venv 가 없으면 쿵쿵따 없이 띄운다 · aidemo venv 나 브리지가 없으면 심판만(받아쓰기 · AI 없음).
import { spawn, spawnSync } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { connect } from 'node:net'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const SFU = resolve(process.env.OXLENS_SFU_DIR ?? join(ROOT, '..', 'oxlens-sfu'))
const LOCAL = join(ROOT, '.local')
const PIDS = join(LOCAL, 'pids.json')
const CHAT_SEED = join(SFU, 'target', 'debug', 'chat_seed')
const CHAT_DB = `sqlite:${join(LOCAL, 'data', 'chat.db')}`
const CHAT = existsSync(CHAT_SEED)
const KKT_DIR = join(ROOT, 'kkt')
const KKT_PY = join(KKT_DIR, '.venv', 'bin', 'python')
const AIDEMO = resolve(process.env.OXLENS_AIDEMO_DIR ?? join(ROOT, '..', 'oxlens-labs', 'aidemo'))
const AIDEMO_PY = join(AIDEMO, '.venv', 'bin', 'python')
const BRIDGE = resolve(process.env.OXLENS_BRIDGE ?? join(ROOT, '..', 'oxlens-sdk-peer', 'target', 'debug', 'oxbridge-ai'))
const KKT = process.argv.includes('--kkt') && existsSync(KKT_PY)
const KKT_AI = KKT && existsSync(AIDEMO_PY) && existsSync(BRIDGE)
const TALK_DIR = join(ROOT, 'talk')
const LLAMA = join(process.env.AIDEMO_HOME ?? join(process.env.HOME ?? '', '.local', 'share', 'oxlens-aidemo'), 'llama.cpp', 'build', 'bin', 'llama-server')
const LLM_MODEL = join(process.env.HF_HOME ?? join(process.env.HOME ?? '', '.cache', 'huggingface'), 'hub', 'models--unsloth--Qwen3.5-4B-GGUF')
const TALK_MISSING = [[AIDEMO_PY, 'aidemo venv'], [BRIDGE, '브리지 oxbridge-ai'], [LLAMA, 'llama-server'], [LLM_MODEL, 'Qwen3.5-4B GGUF']].filter(([f]) => !existsSync(f)).map(([, n]) => n)
const TALK = TALK_MISSING.length === 0
const PKI = join(LOCAL, 'pki')
const BUS_NS = 'oxdemolocal'
const KKT_ACCOUNT = 'ox_k_kkt'
const KKT_FACTS = ['participant_joined', 'participant_left', 'room_closed', 'floor_granted', 'floor_released', 'floor_revoked', 'permission_changed']

const env = (k, d) => Number(process.env[k] ?? d)
const PORT = {
  hub: env('LOCAL_HUB_PORT', 1984),
  sfuGrpc: env('LOCAL_SFU_GRPC_PORT', 50091),
  sfuMedia: env('LOCAL_SFU_MEDIA_PORT', 20031),
  botGrpc: env('LOCAL_BOT_GRPC_PORT', 50291),
  bus: env('LOCAL_BUS_PORT', 7491),
  app: env('PORT', 5590),
  hook: env('LOCAL_HOOK_PORT', 7591),
  referee: env('LOCAL_KKT_PORT', 5591),
  kktAi: env('LOCAL_KKT_AI_PORT', 8766),
  llm: env('LOCAL_LLM_PORT', 8092),
  talk: env('LOCAL_TALK_PORT', 5592),
  talkWs: env('LOCAL_TALK_WS_PORT', 8767),
}

const [cmd = 'up', ...rest] = process.argv.slice(2)
const HTTPS = rest.includes('--https')
const BUILD = !rest.includes('--no-build')

function readPids() {
  try { return JSON.parse(readFileSync(PIDS, 'utf8')) } catch { return [] }
}

function alive(pid) {
  try { process.kill(pid, 0); return true } catch { return false }
}

/** 프로세스 묶음(그 아래 sfud 까지)에 신호 — 묶음이 없으면 그 프로세스에만 */
function signal(pid, sig) {
  try { process.kill(-pid, sig) } catch { try { process.kill(pid, sig) } catch { /* 이미 없다 */ } }
}

async function stopAll(list) {
  for (const p of [...list].reverse()) signal(p.pid, 'SIGTERM')
  const until = Date.now() + 5000
  while (Date.now() < until && list.some((p) => alive(p.pid))) await new Promise((r) => setTimeout(r, 100))
  for (const p of list) if (alive(p.pid)) { console.log(`  ${p.name} 이 안 내려가 SIGKILL`); signal(p.pid, 'SIGKILL') }
  rmSync(PIDS, { force: true })
}

function portBusy(port) {
  return new Promise((r) => {
    const s = connect(port, '127.0.0.1')
    s.once('connect', () => { s.destroy(); r(true) })
    s.once('error', () => r(false))
  })
}

async function waitPort(port, name, ms = 30_000) {
  const until = Date.now() + ms
  while (Date.now() < until) {
    if (await portBusy(port)) return
    await new Promise((r) => setTimeout(r, 200))
  }
  throw new Error(`${name} 가 ${ms / 1000}s 안에 ${port} 를 열지 않았다 — .local/log/ 를 본다`)
}

function run(label, command, args, cwd) {
  console.log(`· ${label}`)
  const r = spawnSync(command, args, { cwd, stdio: 'inherit' })
  if (r.status !== 0) throw new Error(`${label} 실패(종료 코드 ${r.status})`)
}

// 시험 PKI — CA · hub 서버(SAN 127.0.0.1 · localhost) · 3rd 클라이언트(CN = 계정 키). oxlens-sfu dev/gen_pki.sh 와 같은 꼴 · 있으면 다시 짓지 않는다
function ensurePki() {
  if (existsSync(join(PKI, `${KKT_ACCOUNT}.pem`))) return
  mkdirSync(PKI, { recursive: true })
  const sh = `set -euo pipefail
cd "${PKI}"
ec() { openssl genpkey -algorithm EC -pkeyopt ec_paramgen_curve:P-256 -out "$1" 2>/dev/null; }
ec ca.key
openssl req -x509 -new -key ca.key -out ca.pem -days 3650 -subj "/CN=oxlens demo local zenoh ca" -addext "basicConstraints=critical,CA:TRUE" -addext "keyUsage=critical,keyCertSign,cRLSign" 2>/dev/null
leaf() {
  ec "$1.key"
  openssl req -new -key "$1.key" -out "$1.csr" -subj "/CN=$2" 2>/dev/null
  openssl x509 -req -in "$1.csr" -CA ca.pem -CAkey ca.key -CAcreateserial -out "$1.pem" -days 3650 -extfile <(printf '%b' "$3") 2>/dev/null
  rm -f "$1.csr"
}
leaf hub hub 'basicConstraints=CA:FALSE\nkeyUsage=critical,digitalSignature\nextendedKeyUsage=serverAuth\nsubjectAltName=IP:127.0.0.1,DNS:localhost'
leaf ${KKT_ACCOUNT} ${KKT_ACCOUNT} 'basicConstraints=CA:FALSE\nkeyUsage=critical,digitalSignature\nextendedKeyUsage=clientAuth'
rm -f ca.srl`
  const r = spawnSync('bash', ['-c', sh], { stdio: 'inherit' })
  if (r.status !== 0) throw new Error('시험 PKI 를 짓지 못했다(openssl)')
}

function systemToml() {
  const sfud = join(SFU, 'target', 'debug', 'oxsfud')
  const policy = join(SFU, 'policy.toml')
  return `# scripts/local.mjs 가 짓는다 — 고치지 말 것
[hub]
listen = "127.0.0.1:${PORT.hub}"
base_path = "/media"
log_dir = "${join(LOCAL, 'log')}"

[hub.auth]
jwt_secret = "oxlens-demo-local"

[[hub.auth.api_keys]]
key = "ox_k_demo"
secret = "ox_s_demo"
name = "demo"
participant_types = [0, 1]
hidden_allowed = false
ops_allowed = false
hook_allowed = false

[[hub.auth.api_keys]]
key = "ox_k_bot"
secret = "ox_s_bot"
name = "bot"
participant_types = [2]
hidden_allowed = false
ops_allowed = false
hook_allowed = false

[[hub.auth.api_keys]]
key = "ox_k_ops"
secret = "ox_s_ops"
name = "ops"
participant_types = []
hidden_allowed = false
ops_allowed = true
hook_allowed = false
${KKT ? `
[[hub.auth.api_keys]]
key = "${KKT_ACCOUNT}"
secret = "ox_s_kkt"
name = "kkt-referee"
participant_types = []
hidden_allowed = false
ops_allowed = false
hook_allowed = true
facts = [${KKT_FACTS.map((f) => `"${f}"`).join(', ')}]
` : ''}
[[unit]]
id = "demo-local"
kind = "process"
order = 1
role = "sfu"
addr = "127.0.0.1:${PORT.sfuGrpc}"
cmd = ["${sfud}", "--grpc-listen", "127.0.0.1:${PORT.sfuGrpc}", "--udp-port", "${PORT.sfuMedia}", "--policy", "${policy}", "--public-ip", "auto"]

[[unit]]
id = "bot-demo-local"
kind = "process"
order = 3
role = "bot"
addr = "127.0.0.1:${PORT.botGrpc}"
cmd = ["${join(SFU, 'target', 'debug', 'oxbotd')}", "--grpc-listen", "127.0.0.1:${PORT.botGrpc}"]
api_key = "ox_k_bot"

[data]
root = "${join(LOCAL, 'data')}"

[bus]
listen = ["tcp/127.0.0.1:${PORT.bus}"]
connect = []
namespace = "${BUS_NS}"
${KKT ? `
[hook]
zenoh_listen = "tls/127.0.0.1:${PORT.hook}"
zenoh_cert = "${join(PKI, 'hub.pem')}"
zenoh_key = "${join(PKI, 'hub.key')}"
zenoh_ca = "${join(PKI, 'ca.pem')}"
` : ''}${CHAT ? `
[chat]
db = "${CHAT_DB}"
` : ''}`
}

async function up() {
  const stale = readPids().filter((p) => alive(p.pid))
  if (stale.length) throw new Error(`이미 떠 있다(${stale.map((p) => `${p.name} ${p.pid}`).join(' · ')}) — 먼저 npm run local:down`)
  for (const [name, port] of Object.entries(PORT)) {
    if (name === 'sfuMedia') continue
    if (await portBusy(port)) throw new Error(`포트 ${port}(${name}) 를 이미 누가 쓴다 — LOCAL_*_PORT · PORT 로 바꾼다`)
  }
  for (const b of ['oxhubd', 'oxsfud', 'oxbotd']) {
    if (!existsSync(join(SFU, 'target', 'debug', b))) throw new Error(`${SFU}/target/debug/${b} 가 없다 — oxlens-sfu 에서 cargo build -p oxhubd -p oxsfud -p oxbotd`)
  }
  if (!existsSync(join(ROOT, 'node_modules', '@oxlens', 'sdk', 'dist', 'index.js'))) throw new Error('웹 SDK 배포본이 없다 — npm install 뒤 ../oxlens-sdk-web 에서 npm run build')
  if (BUILD) {
    run('사이트 짓기(vite build)', 'npm', ['run', 'build', '--silent'], ROOT)
  } else if (!existsSync(join(ROOT, 'build', 'index.html'))) {
    throw new Error('--no-build 인데 산출물이 없다 — 한 번은 짓기를 거친다')
  }

  mkdirSync(join(LOCAL, 'log'), { recursive: true })
  // 앞 실행의 로그는 .prev 로 하나 남긴다 — 다시 띄워도 직전 판(예: 부장님 확인 판)의 근거가 지워지지 않게
  for (const name of ['hub', 'app', 'kkt-referee', 'kkt-ai', 'llm', 'talk']) {
    const f = join(LOCAL, 'log', `${name}.out`)
    if (existsSync(f)) renameSync(f, join(LOCAL, 'log', `${name}.prev.out`))
  }
  mkdirSync(join(LOCAL, 'data'), { recursive: true })
  if (KKT) ensurePki()
  writeFileSync(join(LOCAL, 'system.toml'), systemToml())
  const kktSecret = randomBytes(16).toString('hex')
  const talkSecret = randomBytes(16).toString('hex')
  const base = `http://127.0.0.1:${PORT.hub}/media`
  const procs = []
  const start = (name, command, args, opts = {}) => {
    const log = join(LOCAL, 'log', `${name}.out`)
    const out = spawn('sh', ['-c', `exec "$0" "$@" > "${log}" 2>&1`, command, ...args], { cwd: opts.cwd ?? ROOT, env: { ...process.env, ...opts.env }, detached: true, stdio: 'ignore' })
    procs.push({ name, pid: out.pid })
    writeFileSync(PIDS, JSON.stringify(procs))
    return out
  }

  const shutdown = async (code) => {
    console.log('\n내리는 중…')
    await stopAll(procs)
    console.log('모두 내렸다')
    process.exit(code)
  }
  process.on('SIGINT', () => void shutdown(0))
  process.on('SIGTERM', () => void shutdown(0))

  try {
    start('hub', join(SFU, 'target', 'debug', 'oxhubd'), ['--system', join(LOCAL, 'system.toml'), '--policy', join(SFU, 'policy.toml')], { cwd: SFU })
    await waitPort(PORT.hub, 'hub')
    const until = Date.now() + 30_000
    for (;;) {
      const r = await fetch(`http://127.0.0.1:${PORT.hub}/healthz/ready`).then((x) => x.json()).catch(() => null)
      if (r?.ready) break
      if (Date.now() > until) throw new Error('hub 가 30s 안에 ready 가 되지 않았다 — .local/log/hub.out')
      await new Promise((r2) => setTimeout(r2, 300))
    }
    start('app', process.execPath, [join(ROOT, 'server', 'server.mjs'), ...(HTTPS ? ['--https'] : [])], {
      env: { OXLENS_BASE: base, PORT: String(PORT.app), OXLENS_DEMO_DIAG_FILE: join(LOCAL, 'log', 'diag.jsonl'), ...(CHAT ? { OXLENS_CHAT_SEED: CHAT_SEED, OXLENS_CHAT_DB: CHAT_DB } : {}),
        ...(KKT ? { KKT_URL: `http://127.0.0.1:${PORT.referee}`, KKT_TICKET_SECRET: kktSecret } : {}),
        ...(TALK ? { TALK_URL: `http://127.0.0.1:${PORT.talk}`, TALK_TICKET_SECRET: talkSecret } : {}) },
    })
    await waitPort(PORT.app, 'app')
    if (KKT) {
      start('kkt-referee', KKT_PY, ['-m', 'referee', '--hub', base, '--zenoh', `tls/127.0.0.1:${PORT.hook}`, '--ns', BUS_NS, '--account', KKT_ACCOUNT,
        '--pki', PKI, '--port', String(PORT.referee), '--log-dir', join(LOCAL, 'log'), '--ai-url', `ws://127.0.0.1:${PORT.kktAi}/agent`,
        ...(KKT_AI ? ['--bridge', BRIDGE] : [])], { cwd: KKT_DIR, env: { KKT_TICKET_SECRET: kktSecret, PYTHONUNBUFFERED: '1' } })
      await waitPort(PORT.referee, 'kkt-referee')
      if (KKT_AI) {
        start('kkt-ai', AIDEMO_PY, ['-m', 'ai', '--port', String(PORT.kktAi), '--referee', `http://127.0.0.1:${PORT.referee}`],
          { cwd: KKT_DIR, env: { PYTHONPATH: `${KKT_DIR}:${AIDEMO}`, PYTHONUNBUFFERED: '1', HF_HUB_OFFLINE: '1' } })
        await waitPort(PORT.kktAi, 'kkt-ai', 180_000)
      }
    }
    if (TALK) {
      start('llm', join(AIDEMO, 'llm.sh'), ['qwen35', String(PORT.llm)], { cwd: AIDEMO })
      await waitPort(PORT.llm, 'llm', 120_000)
      // 포트는 모델을 다 올리기 전에 열린다(그동안 503) — /health 가 200 일 때까지
      const llmUntil = Date.now() + 120_000
      while ((await fetch(`http://127.0.0.1:${PORT.llm}/health`).then((x) => x.status).catch(() => 0)) !== 200) {
        if (Date.now() > llmUntil) throw new Error('llm 이 120s 안에 모델을 올리지 못했다 — .local/log/llm.out')
        await new Promise((r) => setTimeout(r, 300))
      }
      start('talk', AIDEMO_PY, ['-m', 'agent', '--hub', base, '--port', String(PORT.talk), '--ws-port', String(PORT.talkWs),
        '--llm', `http://127.0.0.1:${PORT.llm}`, '--bridge', BRIDGE, '--log-dir', join(LOCAL, 'log'), '--wav-dir', join(LOCAL, 'talk-wav'), ...(process.env.TALK_TTS ? ['--tts', process.env.TALK_TTS] : [])],
        { cwd: TALK_DIR, env: { PYTHONPATH: `${TALK_DIR}:${AIDEMO}`, PYTHONUNBUFFERED: '1', HF_HUB_OFFLINE: '1', TALK_TICKET_SECRET: talkSecret } })
      await waitPort(PORT.talk, 'talk', 240_000)
    }
  } catch (e) {
    console.error(`띄우지 못했다 — ${e instanceof Error ? e.message : e}`)
    await shutdown(1)
  }

  const appLine = readFileSync(join(LOCAL, 'log', 'app.out'), 'utf8').trim().split('\n').filter((l) => l.startsWith('oxlens demo') || l.includes('폰'))
  console.log('\n떴다 —')
  console.log(`  hub      ${base}  (sfud 미디어 UDP ${PORT.sfuMedia} · 제어 ${PORT.sfuGrpc} · 봇 유닛 ${PORT.botGrpc})`)
  console.log(`  채팅     ${CHAT ? CHAT_DB : `없음 — ${CHAT_SEED} 가 없다(oxlens-sfu 에서 cargo build -p oxhubd --bin chat_seed)`}`)
  console.log(`  AI 대화  ${TALK ? `대화 서비스 127.0.0.1:${PORT.talk} · 브리지 WS :${PORT.talkWs} · LLM :${PORT.llm}` : `없음 — ${TALK_MISSING.join(' · ')} 가 없다(oxlens-labs/aidemo README 「설치」)`}`)
  console.log(`  쿵쿵따   ${KKT ? `심판 127.0.0.1:${PORT.referee} · HOOK 입구 tls/127.0.0.1:${PORT.hook}${KKT_AI ? ` · AI 서비스 :${PORT.kktAi} · 브리지 ${BRIDGE}` : ' · AI 없음(aidemo venv 또는 브리지가 없다)'}` : (process.argv.includes('--kkt') ? '없음 — kkt/.venv 가 없다(python3.12 -m venv kkt/.venv && kkt/.venv/bin/pip install eclipse-zenoh==1.10.1)' : '보류 — 띄우려면 --kkt')}`)
  for (const l of appLine) console.log(`  ${l.trim()}`)
  console.log(`  로그     ${join(LOCAL, 'log')}/`)
  console.log(`  관측     ${join(SFU, 'target', 'debug', 'oxadmin')} --hub 127.0.0.1:${PORT.hub} --api-key ox_k_ops --api-secret ox_s_ops <명령>`)
  console.log('Ctrl+C 로 모두 내린다(다른 창에서는 npm run local:down)')

  // 하나가 죽으면 나머지도 내린다
  setInterval(() => {
    if (!existsSync(PIDS)) { console.log('\nnpm run local:down 으로 내려갔다'); process.exit(0) }
    const dead = procs.find((p) => !alive(p.pid))
    if (dead) { console.error(`${dead.name} 가 멈췄다 — .local/log/${dead.name}.out`); void shutdown(1) }
  }, 1000)
}

async function down() {
  const list = readPids()
  if (!list.length) { console.log('띄운 것이 없다(.local/pids.json 없음)'); return }
  console.log(`내리는 중 — ${list.map((p) => `${p.name} ${p.pid}`).join(' · ')}`)
  // 띄운 창의 감시가 「멈췄다」로 오인하지 않게 표를 먼저 지운다
  rmSync(PIDS, { force: true })
  await new Promise((r) => setTimeout(r, 1200))
  await stopAll(list)
  console.log('모두 내렸다')
}

try {
  if (cmd === 'up') await up()
  else if (cmd === 'down') await down()
  else { console.error('사용: node scripts/local.mjs up [--https] [--no-build] [--kkt] | down'); process.exit(2) }
} catch (e) {
  console.error(e instanceof Error ? e.message : String(e))
  process.exit(1)
}

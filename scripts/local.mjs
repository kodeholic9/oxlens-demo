// author: kodeholic (powered by Claude)
// 맥에서 데모 한 벌을 한 번에 띄우고 내린다 — hub(+ sfud · 봇 유닛 oxbotd) · 음성무전용 에코 봇(bots/echo) · 앱 서버. 의존성 없음.
// 에코 데모의 봇은 hub 감독자가 띄우는 봇 유닛 oxbotd 다(봇 방 `bot:"echo"` — 연:RULE-ROOM-BOT-ROOM). bots/echo 는 음성무전 방에 부르는 봇(앱 서버 POST /bot)만 맡는다.
//   node scripts/local.mjs up [--https] [--no-build]   띄운다(앞에 붙어 있다 · Ctrl+C 로 모두 내린다)
//   node scripts/local.mjs down                         다른 창에서 띄운 것까지 내린다(.local/pids.json)
// hub · sfud · oxbotd 는 형제 저장소 oxlens-sfu 의 바이너리를 쓴다(짓지 않는다 — 그 target 은 다른 작업과 같이 쓴다).
// 포트는 2층 시험(oxe2epy · hub 1974~1976)과 겹치지 않게 1984 판을 기본으로 둔다. 설정 파일 · 로그는 .local/ 에 둔다(git 밖) · 직전 실행 로그는 *.prev.out.
// 채팅(화상회의): hub 의 채팅 저장소를 .local/data/chat.db(sqlite)로 켜고, 공간은 앱 서버가 서버의 개발 · 시험 도구 chat_seed 로 만든다
// (공간 관리 입구가 아직 없다 — server/server.mjs 머리). chat_seed 가 없으면 채팅 없이 띄운다.
import { spawn, spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { connect } from 'node:net'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const SFU = resolve(process.env.OXLENS_SFU_DIR ?? join(ROOT, '..', 'oxlens-sfu'))
const LOCAL = join(ROOT, '.local')
const PIDS = join(LOCAL, 'pids.json')
const BOT_DIR = join(ROOT, 'bots', 'echo')
const BOT_BIN = join(BOT_DIR, 'target', 'release', 'oxlens-echo-bot')
const CHAT_SEED = join(SFU, 'target', 'debug', 'chat_seed')
const CHAT_DB = `sqlite:${join(LOCAL, 'data', 'chat.db')}`
const CHAT = existsSync(CHAT_SEED)

const env = (k, d) => Number(process.env[k] ?? d)
const PORT = {
  hub: env('LOCAL_HUB_PORT', 1984),
  sfuGrpc: env('LOCAL_SFU_GRPC_PORT', 50091),
  sfuMedia: env('LOCAL_SFU_MEDIA_PORT', 20031),
  botGrpc: env('LOCAL_BOT_GRPC_PORT', 50291),
  bus: env('LOCAL_BUS_PORT', 7491),
  bot: env('LOCAL_BOT_PORT', 5591),
  app: env('PORT', 5590),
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
participant_types = [0, 1, 2]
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
namespace = "oxdemolocal"
${CHAT ? `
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
    run('음성무전 에코 봇 짓기(cargo build --release)', 'cargo', ['build', '--release', '-j', '4'], BOT_DIR)
  } else if (!existsSync(BOT_BIN) || !existsSync(join(ROOT, 'build', 'index.html'))) {
    throw new Error('--no-build 인데 산출물이 없다 — 한 번은 짓기를 거친다')
  }

  mkdirSync(join(LOCAL, 'log'), { recursive: true })
  // 앞 실행의 로그는 .prev 로 하나 남긴다 — 다시 띄워도 직전 판(예: 부장님 확인 판)의 근거가 지워지지 않게
  for (const name of ['hub', 'echo-bot', 'app']) {
    const f = join(LOCAL, 'log', `${name}.out`)
    if (existsSync(f)) renameSync(f, join(LOCAL, 'log', `${name}.prev.out`))
  }
  mkdirSync(join(LOCAL, 'data'), { recursive: true })
  writeFileSync(join(LOCAL, 'system.toml'), systemToml())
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
    start('echo-bot', BOT_BIN, ['--listen', `127.0.0.1:${PORT.bot}`, '--dump-dir', join(LOCAL, 'log', 'echo-ogg')], { cwd: BOT_DIR })
    await waitPort(PORT.bot, 'echo-bot')
    start('app', process.execPath, [join(ROOT, 'server', 'server.mjs'), ...(HTTPS ? ['--https'] : [])], {
      env: { OXLENS_BASE: base, OXLENS_ECHO_BOT: `http://127.0.0.1:${PORT.bot}`, PORT: String(PORT.app), OXLENS_DEMO_DIAG_FILE: join(LOCAL, 'log', 'diag.jsonl'), OXLENS_DEMO_DIAG_OGG: join(LOCAL, 'log', 'echo-ogg'), ...(CHAT ? { OXLENS_CHAT_SEED: CHAT_SEED, OXLENS_CHAT_DB: CHAT_DB } : {}) },
    })
    await waitPort(PORT.app, 'app')
  } catch (e) {
    console.error(`띄우지 못했다 — ${e instanceof Error ? e.message : e}`)
    await shutdown(1)
  }

  const appLine = readFileSync(join(LOCAL, 'log', 'app.out'), 'utf8').trim().split('\n').filter((l) => l.startsWith('oxlens demo') || l.includes('폰'))
  console.log('\n떴다 —')
  console.log(`  hub      ${base}  (sfud 미디어 UDP ${PORT.sfuMedia} · 제어 ${PORT.sfuGrpc} · 봇 유닛 ${PORT.botGrpc})`)
  console.log(`  음성무전 에코 봇  http://127.0.0.1:${PORT.bot}/rooms`)
  console.log(`  채팅     ${CHAT ? CHAT_DB : `없음 — ${CHAT_SEED} 가 없다(oxlens-sfu 에서 cargo build -p oxhubd --bin chat_seed)`}`)
  for (const l of appLine) console.log(`  ${l.trim()}`)
  console.log(`  로그     ${join(LOCAL, 'log')}/`)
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
  else { console.error('사용: node scripts/local.mjs up [--https] [--no-build] | down'); process.exit(2) }
} catch (e) {
  console.error(e instanceof Error ? e.message : String(e))
  process.exit(1)
}

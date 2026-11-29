// author: kodeholic (powered by Claude)
// 에코 품질 상시 확인 — 로컬 한 벌(npm run local · local:https)이 떠 있는 상태에서 돈다. 판정은 ★듣는 브라우저 끝에서 한다.
//   npm run check:echo                       떠 있는 판의 주소(.local/log/app.out)로
//   npm run check:echo -- --app <URL> [--lengths 1,3,8] [--headed]
// 방법: 크로뮴 가짜 마이크에 길이를 아는 연속 음(440Hz)을 넣고 에코 방에서 N 초 누르고 말한 뒤 놓는다.
//   페이지의 송신 · 수신 오디오에 인코딩 프레임 통과 변환(RTCRtpScriptTransform — 프레임을 그대로 넘기고 RTP 시각 · 번호만 읽는다)을 걸어
//   ① 누르는 동안 보낸 프레임(RTP ts 범위)과 ④ 듣는 쪽이 받은 되울림 프레임(RTP ts 범위 · seq)을 견준다.
// 기준(하나라도 넘으면 종료 코드 1):
//   · 길이 — 받은 되울림 길이와 보낸 길이의 차 ≤ 20ms(1 프레임) · 프레임 수 같음(처음 · 끝 잘림 없음)
//   · 빈틈 — 되울림 안에 seq 끊김 0 · RTP 시각 간격 > 40ms 0 · 빈 프레임(페이로드 0 바이트) 0
//   · 입력 — 보낸 쪽에도 빈틈이 없을 것(연속 음이라 DTX 가 없다 — 있으면 재료가 틀렸다)
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { chromium } from 'playwright'

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const LOCAL = join(ROOT, '.local')
const FRAME_MS = 20
const TS_PER_MS = 48
const GAP_MS = 40

function arg(name, d) {
  const i = process.argv.indexOf(name)
  return i >= 0 ? process.argv[i + 1] : d
}

function appUrl() {
  const given = arg('--app')
  if (given) return given.replace(/\/+$/, '')
  try {
    const lines = readFileSync(join(LOCAL, 'log', 'app.out'), 'utf8').split('\n')
    const m = lines.map((l) => l.match(/^oxlens demo\s+(https?:\/\/\S+)/)).filter(Boolean).pop()
    if (m) return m[1].replace(/\/+$/, '')
  } catch { /* 떠 있지 않다 */ }
  return 'http://localhost:5590'
}

/** 연속 음 wav(48kHz · 16bit · mono) — 크로뮴 가짜 마이크가 되풀이한다 */
function tone(seconds) {
  const dir = join(LOCAL, 'check')
  mkdirSync(dir, { recursive: true })
  const file = join(dir, `tone-${seconds}s.wav`)
  if (existsSync(file)) return file
  const rate = 48_000
  const n = rate * seconds
  const b = Buffer.alloc(44 + n * 2)
  b.write('RIFF', 0); b.writeUInt32LE(36 + n * 2, 4); b.write('WAVE', 8); b.write('fmt ', 12)
  b.writeUInt32LE(16, 16); b.writeUInt16LE(1, 20); b.writeUInt16LE(1, 22); b.writeUInt32LE(rate, 24); b.writeUInt32LE(rate * 2, 28)
  b.writeUInt16LE(2, 32); b.writeUInt16LE(16, 34); b.write('data', 36); b.writeUInt32LE(n * 2, 40)
  for (let i = 0; i < n; i++) b.writeInt16LE(Math.round(12_000 * Math.sin((2 * Math.PI * 440 * i) / rate)), 44 + i * 2)
  writeFileSync(file, b)
  return file
}

/** 페이지 안 — 모든 PeerConnection 의 송신 · 수신에 통과 변환을 건다. 오디오 프레임마다 { dir, ts, seq, at(epoch ms) } */
function tapScript() {
  const src = `onrtctransform = (e) => {
    const t = e.transformer
    t.readable.pipeThrough(new TransformStream({ transform(f, c) {
      if (f instanceof RTCEncodedAudioFrame) {
        const m = f.getMetadata()
        postMessage({ dir: t.options.dir, ts: m.rtpTimestamp ?? f.timestamp, seq: m.sequenceNumber ?? null, bytes: f.data.byteLength, at: performance.timeOrigin + performance.now() })
      }
      c.enqueue(f)
    } })).pipeTo(t.writable)
  }`
  const worker = new Worker(URL.createObjectURL(new Blob([src], { type: 'text/javascript' })))
  window.__frames = []
  worker.onmessage = (e) => { window.__frames.push(e.data) }
  const pcs = []
  const Orig = window.RTCPeerConnection
  // ★송신 변환은 트랜시버가 생기는 그 자리에서 건다 — 협상 뒤에 걸면 크로뮴이 송신 프레임을 변환에 넘기지 않는다(153 실측)
  window.RTCPeerConnection = function (...a) {
    const pc = new Orig(...a)
    pcs.push(pc)
    const addTransceiver = pc.addTransceiver.bind(pc)
    pc.addTransceiver = (...x) => { const t = addTransceiver(...x); tap(t.sender, 'tx'); tap(t.receiver, 'rx'); return t }
    const addTrack = pc.addTrack.bind(pc)
    pc.addTrack = (...x) => { const s = addTrack(...x); tap(s, 'tx'); return s }
    pc.addEventListener('track', (e) => tap(e.receiver, 'rx'))
    return pc
  }
  window.RTCPeerConnection.prototype = Orig.prototype
  const tap = (x, dir) => { if (!x.transform) x.transform = new RTCRtpScriptTransform(worker, { dir }) }
  setInterval(() => {
    for (const pc of pcs) {
      if (pc.connectionState === 'closed') continue
      for (const s of pc.getSenders()) tap(s, 'tx')
      for (const r of pc.getReceivers()) tap(r, 'rx')
    }
  }, 20)
  window.__now = () => performance.timeOrigin + performance.now()
}

/** RTP 프레임 묶음 → 수 · 길이 · 빈틈 */
function measure(frames, bySeq) {
  if (!frames.length) return { n: 0, ms: 0, gaps: [], seqBreaks: 0, empty: 0 }
  const list = [...frames]
  // seq 로 줄 세우기(받는 쪽) — 16bit 둘레를 편다
  const unwrap = (vals, mod) => {
    const out = []
    let base = 0
    let prev = null
    for (const v of vals) {
      if (prev !== null) {
        const d = v - prev
        if (d < -mod / 2) base += mod
        else if (d > mod / 2) base -= mod
      }
      out.push(v + base)
      prev = v
    }
    return out
  }
  let seqBreaks = 0
  if (bySeq && list.every((f) => typeof f.seq === 'number')) {
    const seqs = unwrap(list.map((f) => f.seq), 65_536)
    const order = seqs.map((s, i) => [s, i]).sort((a, b) => a[0] - b[0]).map(([, i]) => i)
    const sorted = order.map((i) => list[i])
    const ss = order.map((i) => seqs[i])
    for (let i = 1; i < ss.length; i++) if (ss[i] - ss[i - 1] !== 1) seqBreaks++
    list.splice(0, list.length, ...sorted)
  }
  const ts = unwrap(list.map((f) => f.ts), 2 ** 32)
  const gaps = []
  for (let i = 1; i < ts.length; i++) {
    const d = (ts[i] - ts[i - 1]) / TS_PER_MS
    if (d > GAP_MS || d <= 0) gaps.push(Math.round(d))
  }
  return { n: list.length, ms: Math.round((ts[ts.length - 1] - ts[0]) / TS_PER_MS) + FRAME_MS, gaps, seqBreaks, empty: list.filter((f) => !f.bytes).length, firstAt: list.reduce((m, f) => Math.min(m, f.at), Infinity) }
}

const APP = appUrl()
const LENGTHS = arg('--lengths', '1,3,8').split(',').map(Number).filter((x) => x > 0)
const longest = Math.max(...LENGTHS)
const wav = tone(Math.ceil(longest) + 4)
const botUrl = arg('--bot', 'http://127.0.0.1:5591')

console.log(`에코 확인 — ${APP}/demo/echo/ · 말 길이 ${LENGTHS.join(' · ')} s`)
const browser = await chromium.launch({
  headless: !process.argv.includes('--headed'),
  args: ['--use-fake-ui-for-media-stream', '--use-fake-device-for-media-stream', `--use-file-for-fake-audio-capture=${wav}`, '--autoplay-policy=no-user-gesture-required'],
})
let failed = false
try {
  const ctx = await browser.newContext({ ignoreHTTPSErrors: true, permissions: ['microphone'], viewport: { width: 1200, height: 900 } })
  await ctx.addInitScript(tapScript)
  const page = await ctx.newPage()
  const errors = []
  page.on('console', (m) => { if (m.type() === 'error') errors.push(m.text()) })
  page.on('pageerror', (e) => errors.push(String(e)))
  const state = (t, ms = 15_000) => page.waitForFunction((t) => document.querySelector('.echo-state')?.textContent === t, t, { timeout: ms, polling: 10 })
  const now = () => page.evaluate(() => window.__now())

  await page.goto(`${APP}/demo/echo/`)
  await page.click('form.enter button[type=submit]')
  await state('듣는 중', 30_000)
  const room = `echo-${(await page.textContent('.live .status')).match(/방 ([a-z0-9-]+)/)?.[1]}`

  const rows = []
  for (const sec of LENGTHS) {
    await page.focus('.ptt-big')
    const pressAt = await now()
    await page.keyboard.down('Space')
    await state('말하는 중')
    await page.waitForTimeout(sec * 1000)
    const releaseAt = await now()
    await page.keyboard.up('Space')
    await state('되돌려 주는 중', 20_000)
    await state('듣는 중', sec * 1000 + 20_000)
    const idleAt = await now()
    await page.waitForTimeout(1000)
    const frames = await page.evaluate(() => window.__frames.splice(0))
    const sent = measure(frames.filter((f) => f.dir === 'tx' && f.at >= pressAt && f.at <= releaseAt + 500), false)
    const got = measure(frames.filter((f) => f.dir === 'rx' && f.at > releaseAt && f.at <= idleAt + 1000), true)
    const bot = await fetch(`${botUrl}/rooms`).then((r) => r.json()).then((b) => b.rooms.find((x) => x.room === room)?.last ?? null).catch(() => null)
    const diff = got.ms - sent.ms
    const why = []
    if (!sent.n) why.push('보낸 프레임 없음')
    if (sent.gaps.length) why.push(`보낸 쪽 빈틈 ${sent.gaps.length}(재료 이상)`)
    if (Math.abs(diff) > FRAME_MS) why.push(`길이 차 ${diff}ms`)
    if (got.n !== sent.n) why.push(`프레임 수 ${got.n}/${sent.n}`)
    if (got.seqBreaks) why.push(`seq 끊김 ${got.seqBreaks}`)
    if (got.empty) why.push(`빈 프레임 ${got.empty}`)
    if (got.gaps.length) why.push(`간격 > ${GAP_MS}ms ${got.gaps.length}(${got.gaps.slice(0, 5).join(',')}ms)`)
    if (why.length) failed = true
    rows.push({
      말: `${sec}s`, 보낸: `${sent.n} · ${sent.ms}ms`, 받은: `${got.n} · ${got.ms}ms`, 차: `${diff}ms`,
      빈틈: got.gaps.length + got.seqBreaks + got.empty, 돌아오기: Number.isFinite(got.firstAt) ? `${Math.round(got.firstAt - releaseAt)}ms` : '—',
      봇: bot ? `받 ${bot.heard}/${bot.heard_ms}ms 늦 ${bot.late} 보 ${bot.sent} 막 ${bot.gated}` : '—',
      판정: why.length ? `실패 — ${why.join(' · ')}` : '통과',
    })
    await page.waitForTimeout(300)
  }
  console.table(rows)
  if (errors.length) { failed = true; console.log('콘솔 오류 —', errors) }
  await page.click('.live button:has-text("나가기")').catch(() => undefined)
  await page.waitForTimeout(300)
} catch (e) {
  failed = true
  console.error('확인 중단 —', e instanceof Error ? e.message : e)
} finally {
  await browser.close()
}
console.log(failed ? '실패' : '통과')
process.exit(failed ? 1 : 0)

// author: kodeholic (powered by Claude)
// AI 대화 확인 — 로컬 한 벌(npm run local · local:https)이 떠 있는 상태에서 돈다(context 202612/20261205a T5).
//   npm run check:talk [-- --app <URL>] [--headed] [--shots <폴더>]
// 방법: 브라우저 마이크를 초기화 스크립트로 WebAudio 트랙으로 바꿔 끼우고(제품 코드는 그대로) 맥 `say -v Yuna` 로 지은 한국어 문장을 흘린다.
//   ①방문자 AAA(1280) — AI 가 들어오면 세 턴(인사 · 앞 말을 묻는 말 · 맺음). 둘째 턴은 대화 이력을 쓰는지 본다(AI 답에 「날씨」가 나오는지 — 기준 아님 · 출력)
//   ②그동안 방문자 BBB(375) — 줄을 서는지(busy) → AAA 가 나가면 차례가 와서 한 턴
//   ③BBB 가 나가고 12초 뒤 — 대화 서비스에 차례인 방이 없고 브리지 프로세스가 0
// 기준(하나라도 어기면 종료 코드 1): 턴마다 들은 말 · AI 답 글(잘림 없음) · AI 소리 첫 패킷 · BBB busy 뒤 차례 · 정리 · 가로 넘침 0 · 콘솔 오류 0
// 실측(출력): 허가 · 멈춤 → AI 첫 음성(페이지) · ASR · LLM 첫 문장 · TTS 첫 조각(서버 · 턴 끝 기준)
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { chromium } from 'playwright'

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const LOCAL = join(ROOT, '.local')
const CACHE = join(LOCAL, 'talk-say')
const arg = (n, d) => { const i = process.argv.indexOf(n); return i >= 0 ? process.argv[i + 1] : d }
const APP = arg('--app', 'https://localhost:5590')
const HEADED = process.argv.includes('--headed')
const SHOTS = arg('--shots', '')
const TALK = arg('--talk', 'http://127.0.0.1:5592')
const TAIL = arg('--tail', '')   // 말끝 보냄 A/B — 페이지 ?tail=<ms>
const STOP_AFTER = Number(arg('--stop-after', '350'))   // 문장이 끝나고 멈춤을 누르기까지(ms) — 0 이면 끝나는 순간(말끝 잘림 A/B)

const A_LINES = ['안녕하세요. 오늘 서울 날씨 어때요?', '방금 제가 어느 도시 날씨를 물어봤죠?', '고마워요. 좋은 하루 보내세요.']
const B_LINES = ['안녕하세요. 자기소개 한 문장만 해 주세요.']

function synth(text, i) {
  mkdirSync(CACHE, { recursive: true })
  const wav = join(CACHE, `${Buffer.from(text).toString('hex').slice(0, 40)}-${i}.wav`)
  if (!existsSync(wav)) {
    const aiff = wav.replace(/\.wav$/, '.aiff')
    execFileSync('say', ['-v', 'Yuna', '-r', '180', '-o', aiff, text])
    execFileSync('afconvert', ['-f', 'WAVE', '-d', 'LEI16@48000', aiff, wav])
  }
  return readFileSync(wav).toString('base64')
}

const MIC = `(() => {
  const orig = navigator.mediaDevices.getUserMedia.bind(navigator.mediaDevices)
  let ctx = null, dest = null
  const ensure = () => { if (!ctx) { ctx = new AudioContext({ sampleRate: 48000 }); dest = ctx.createMediaStreamDestination() } return { ctx, dest } }
  navigator.mediaDevices.getUserMedia = async (c) => {
    if (c && c.audio && !c.video) { const m = ensure(); await m.ctx.resume(); return new MediaStream([m.dest.stream.getAudioTracks()[0].clone()]) }
    return orig(c)
  }
  window.__mic = { async play(b64) { const m = ensure(); await m.ctx.resume(); const bin = Uint8Array.from(atob(b64), (x) => x.charCodeAt(0)); const buf = await m.ctx.decodeAudioData(bin.buffer); const s = m.ctx.createBufferSource(); s.buffer = buf; s.connect(m.dest); s.start(); return buf.duration } }
})()`

const view = (p) => p.page.evaluate(() => window.__talk?.view ?? null)
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

async function enter(browser, name, viewport) {
  const ctx = await browser.newContext({ ignoreHTTPSErrors: true, viewport })
  await ctx.addInitScript(MIC)
  const page = await ctx.newPage()
  const errors = []
  page.on('console', (m) => { if (m.type() === 'error') errors.push(`${name}: ${m.text()}`) })
  page.on('pageerror', (e) => errors.push(`${name}: ${String(e)}`))
  await page.goto(`${APP}/demo/talk/${TAIL ? `?tail=${TAIL}` : ''}`)
  await page.fill('input[name=userId]', name)
  await page.click('button[type=submit]')
  await page.waitForFunction(() => window.__talk && window.__talk.view !== 'preparing', null, { timeout: 15000 })
  return { ctx, page, name, errors }
}

/** 한 턴 — 탭 → 허가 → 문장 → 탭 → AI 답이 끝나 다시 내 차례 */
async function turn(p, text, i) {
  const before = await p.page.evaluate(() => window.__talk.lines.filter((l) => l.who === 'ai').length)
  await p.page.click('.ptt-big')
  await p.page.waitForFunction(() => window.__talk.view === 'talking', null, { timeout: 8000 })
  await sleep(150)
  const dur = await p.page.evaluate((b) => window.__mic.play(b), synth(text, i))
  await sleep(dur * 1000 + STOP_AFTER)
  await p.page.click('.ptt-big')
  const done = await p.page.waitForFunction((n) => {
    const t = window.__talk
    const ai = t.lines.filter((l) => l.who === 'ai')
    return ai.length > n && t.view === 'idle' && t.turns.length > 0 && t.turns[t.turns.length - 1].timing ? true : null
  }, before, { timeout: 40000, polling: 100 }).then(() => true).catch(() => false)
  const s = await p.page.evaluate(() => ({ lines: window.__talk.lines, turn: window.__talk.turns[window.__talk.turns.length - 1] ?? null }))
  const you = [...s.lines].reverse().find((l) => l.who === 'you')
  const ai = [...s.lines].reverse().find((l) => l.who === 'ai')
  console.log(`  ${p.name} said  「${text}」(${(dur * 1000).toFixed(0)} ms)`)
  const bare = (x) => (x ?? '').replace(/[\s.,?!]/g, '')
  const tailOk = bare(you?.text).endsWith(bare(text).slice(-2))
  console.log(`      heard 「${you?.text ?? '∅'}」${tailOk ? '' : ' (last syllables differ)'}`)
  console.log(`      AI    「${ai?.text ?? '∅'}」${ai?.cancelled ? ' (cut off)' : ''}`)
  const t = s.turn
  if (t) console.log(`      grant ${t.grantMs ?? '—'} ms · stop → first AI audio ${t.firstVoiceMs ?? '—'} ms · ASR ${t.timing?.asr_ms ?? '—'} · LLM 1st sentence ${t.timing?.llm_first_sentence_ms ?? '—'} · TTS 1st chunk ${t.timing?.tts_first_ms ?? '—'} ms`)
  const fails = []
  if (!done) fails.push(`${p.name} turn ${i + 1}: no finished AI answer within 40 s (view ${await view(p)})`)
  if (!you?.text) fails.push(`${p.name} turn ${i + 1}: nothing heard`)
  if (!ai?.text || ai.cancelled) fails.push(`${p.name} turn ${i + 1}: AI answer missing or cut off`)
  if (!t?.firstVoiceMs) fails.push(`${p.name} turn ${i + 1}: no AI audio packet reached the page`)
  return { fails, t: t && { ...t, tailOk }, ai: ai?.text ?? '' }
}

/** 먼저 인사 — 방문자가 들면 AI 가 화제를 권하며 먼저 말한다(20261205a 실기 3회차) · 끝나 다시 내 차례가 될 때까지 */
async function greeting(p) {
  const ok = await p.page.waitForFunction(() => {
    const t = window.__talk
    const ai = t.lines.filter((l) => l.who === 'ai')
    return ai.length > 0 && ai[0].text && t.view === 'idle' ? true : null
  }, null, { timeout: 20000, polling: 100 }).then(() => true).catch(() => false)
  const g = await p.page.evaluate(() => window.__talk.lines.find((l) => l.who === 'ai')?.text ?? '')
  console.log(`  ${p.name} greeted 「${g || '∅'}」`)
  return ok && g ? [] : [`${p.name}: no greeting from the AI within 20 s`]
}

async function health() {
  return fetch(`${TALK}/talk/health`).then((r) => r.json()).catch(() => null)
}

function bridges() {
  try { return execFileSync('pgrep', ['-f', 'oxbridge-ai --base'], { encoding: 'utf8' }).trim().split('\n').filter(Boolean).length } catch { return 0 }
}

async function shot(p, tag) {
  if (!SHOTS) return
  mkdirSync(SHOTS, { recursive: true })
  await p.page.screenshot({ path: join(SHOTS, `${tag}-${p.name}.png`), fullPage: true })
}

const pct = (xs, q) => { if (!xs.length) return null; const s = [...xs].sort((a, b) => a - b); return s[Math.min(s.length - 1, Math.floor(q * (s.length - 1)))] }
const stat = (name, xs) => console.log(`  ${name}: n ${xs.length}${xs.length ? ` · p50 ${pct(xs, 0.5)} · max ${Math.max(...xs)}` : ''}`)

const browser = await chromium.launch({ headless: !HEADED, args: ['--autoplay-policy=no-user-gesture-required', '--use-fake-ui-for-media-stream'] })
const fails = []
const turns = []
try {
  if (bridges()) console.log(`  (note: ${bridges()} bridge process(es) already running before the check)`)
  console.log('① AAA — three turns')
  const a = await enter(browser, 'AAA', { width: 1280, height: 900 })
  await a.page.waitForFunction(() => window.__talk.view === 'idle', null, { timeout: 40000 }).catch(() => fails.push('AAA: the AI did not join within 40 s'))
  fails.push(...await greeting(a))
  await shot(a, 'ready')
  for (const [i, text] of A_LINES.entries()) {
    const r = await turn(a, text, i)
    fails.push(...r.fails)
    if (r.t) turns.push(r.t)
    if (i === 1) console.log(`      (history check — answer mentions 서울: ${r.ai.includes('서울') ? 'yes' : 'no'})`)
  }
  await shot(a, 'talk')

  console.log('② BBB — waits in line, then gets the AI when AAA leaves')
  const b = await enter(browser, 'BBB', { width: 375, height: 812 })
  const busy = await b.page.waitForFunction(() => window.__talk.view === 'busy', null, { timeout: 10000 }).then(() => true).catch(() => false)
  if (!busy) fails.push(`BBB: expected busy while AAA talks — view ${await view(b)}`)
  await shot(b, 'busy')
  for (const p of [a, b]) {
    const over = await p.page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth)
    if (over > 0) fails.push(`${p.name}: page overflows horizontally by ${over}px`)
  }
  const tLeave = Date.now()
  await a.page.click('text=Leave')
  const handed = await b.page.waitForFunction(() => window.__talk.view === 'idle', null, { timeout: 40000 }).then(() => true).catch(() => false)
  console.log(`  AAA left → BBB's turn after ${handed ? Date.now() - tLeave : '—'} ms (includes the 10 s grace for AAA's page to come back)`)
  if (!handed) fails.push(`BBB: did not get the AI after AAA left — view ${await view(b)}`)
  else fails.push(...await greeting(b))
  if (handed) for (const [i, text] of B_LINES.entries()) { const r = await turn(b, text, i); fails.push(...r.fails); if (r.t) turns.push(r.t) }
  await shot(b, 'talk')

  console.log('③ cleanup — BBB leaves')
  await b.page.click('text=Leave')
  await sleep(12_500)
  const h = await health()
  console.log(`  talk service: ${JSON.stringify(h)} · bridge processes ${bridges()}`)
  if (!h || h.active !== null) fails.push(`talk service still has an active room: ${JSON.stringify(h)}`)
  if (bridges() !== 0) fails.push(`bridge processes left: ${bridges()}`)
  fails.push(...a.errors, ...b.errors)
  await a.ctx.close()
  await b.ctx.close()
} finally {
  await browser.close()
}
console.log('\nmeasures (ms)')
stat('floor grant', turns.map((t) => t.grantMs).filter((x) => x !== null))
stat('stop → first AI audio (page)', turns.map((t) => t.firstVoiceMs).filter((x) => x !== null))
stat('ASR (server)', turns.map((t) => t.timing?.asr_ms).filter((x) => typeof x === 'number'))
stat('LLM first sentence (server)', turns.map((t) => t.timing?.llm_first_sentence_ms).filter((x) => typeof x === 'number'))
stat('TTS first chunk (server)', turns.map((t) => t.timing?.tts_first_ms).filter((x) => typeof x === 'number'))
console.log(`  last two syllables heard: ${turns.filter((t) => t.tailOk).length}/${turns.length}${TAIL ? ` (tail ${TAIL} ms)` : ' (tail = page default 150 ms)'}`)
stat('first audio ready (server)', turns.map((t) => t.timing?.first_audio_ms).filter((x) => typeof x === 'number'))
if (fails.length) { console.log(`\nFAIL ${fails.length}`); for (const f of fails) console.log(`  - ${f}`); process.exit(1) }
console.log('\nOK')

// author: kodeholic (powered by Claude)
// 쿵쿵따 확인 — 로컬 한 벌(npm run local · local:https)이 떠 있는 상태에서 돈다(context 202612/20261204b T7).
//   npm run check:kkt                  두 판: ①사람 둘(AAA · BBB) — 세 마디를 잇고 넷째 마디에 BBB 가 끝말을 어긴다 → 심판이 chain 으로 BBB 를 잡는지
//                                            ②사람 둘 + AI(쉬움) — 여섯 마디까지 이어지는지(AI 낱말을 사람이 받아 잇는다)
//   npm run check:kkt -- --app <URL> [--only 1|2] [--headed]
// 방법: 브라우저 마이크를 초기화 스크립트로 WebAudio 트랙으로 바꿔 끼운다(제품 코드는 그대로). 제 마디가 오면 앞 낱말(심판 SSE 의 need)에 맞는 낱말을 골라
//   맥 `say -v Yuna`(한국어)로 지어 그 트랙에 흘린다 — 사람처럼 앞 낱말을 듣고(판정 뒤) 말한다. 낱말은 흔한 말 목록 → 없으면 사전에서.
// 기준(하나라도 어기면 종료 코드 1): ①BBB 가 넷째 마디(bar 3)에 chain 으로 걸림 · 앞 세 마디 인정 · 벌칙 BBB 1 · 다음 판 첫 사람 BBB · ②여섯 마디 인정 · AI 낱말 둘 이상 · 콘솔 오류 0
// 실측(기준 아님 · 출력): 마디 시작 → 허가(ms) · 심판 판정 지연(마디 끝 기준) · ctl 왕복 · ASR · AI 첫 소리(마디 시작 기준)
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { chromium } from 'playwright'

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const LOCAL = join(ROOT, '.local')
const CACHE = join(LOCAL, 'kkt-say')
const arg = (n, d) => { const i = process.argv.indexOf(n); return i >= 0 ? process.argv[i + 1] : d }
const APP = arg('--app', 'https://localhost:5590')
const ONLY = arg('--only', '')
const HEADED = process.argv.includes('--headed')
const SHOTS = arg('--shots', '')   // 장면 사진 폴더 — AAA 는 1280 · BBB 는 375(폰 꼴)

// 흔한 세 글자 명사 — 사전에 있는 것만 쓴다
const COMMON = `일각수 수소탄 탄젠트 트럼펫 고양이 이야기 기러기 기차표 표고버섯 자동차 차표값 사과나무 무지개 개나리 리어카 카메라 라디오 오디오 오렌지 지우개
개구리 리본끈 거북이 이름표 표지판 판사님 소나기 기념품 품앗이 이불장 장난감 감자전 전화기 기타줄 줄넘기 기관차 차림표 표범무늬 무궁화 화장실 실내화 화요일
일요일 일기장 장미꽃 꽃다발 발자국 국수집 집배원 원숭이 이발소 소방차 차례상 상장값 사다리 리모컨 컨테이너 너구리 리듬감 감나무 무용수 수영장 장구채 채소밭 밭고랑
랑데부 부엉이 이삿짐 짐수레 레몬차 차양막 막걸리 리코더 더하기 기상청 청소기 기와집 집중력 력사 역사책 책가방 방송국 국자감 감기약 약국집 집게발 발레단 단풍잎
잎사귀 귀걸이 이쑤시개 개미집 집안일 일기예보 보물섬 섬마을 마을회관 관광지 지하철 철도청 청바지 지갑끈 끈기 기름값 값어치 치약통 통나무 무지렁이 이웃집 집주인
인형극 극장표 표준어 어린이 이별가 가로등 등대지기 기사님 님프 프라이팬 팬케이크 크레용 용수철 철새떼 떼까치 치과의사 사진기 기자단 단골집 집게손 손수건 건빵 빵가루
루비 비행기 기계실 실타래 래프팅 팅커벨 벨소리 리어커 커피숍 숍 수박씨 씨름판 판소리 리본`.split(/\s+/).filter(Boolean)

// 사전(낱말 · 친숙도 — 낮을수록 흔한 말 · kkt/tools/rank_words.py) — 사람 역할도 AI 와 같이 흔한 말부터 고른다
function words() {
  const out = new Map()
  for (const l of readFileSync(join(ROOT, 'kkt', 'data', 'words.tsv'), 'utf8').split('\n')) {
    if (!l || l.startsWith('#')) continue
    const [w, c] = l.split('\t')
    out.set(w, Number(c ?? 0))
  }
  return out
}
const DICT = words()
const common = COMMON.filter((w) => DICT.has(w))
const RANKED = [...DICT.keys()].sort((x, y) => DICT.get(x) - DICT.get(y))
const FIRSTS = new Set(RANKED.map((w) => `${w.length}:${w[0]}`))
// 두음법칙 한 번(리 → 이 · 래 → 내 · 녀 → 여) — kkt/referee/rules.py starts 와 같은 규칙
function starts(ch) {
  const c = ch.charCodeAt(0) - 0xac00
  if (c < 0 || c > 11171) return [ch]
  const cho = Math.floor(c / 588), jung = Math.floor((c % 588) / 28), jong = c % 28
  const iLike = [20, 2, 6, 12, 17, 7].includes(jung) // ㅣ ㅑ ㅕ ㅛ ㅠ ㅖ
  const mk = (x) => String.fromCharCode(0xac00 + x * 588 + jung * 28 + jong)
  if (cho === 5) return [ch, mk(iLike ? 11 : 2)]
  if (cho === 2 && iLike) return [ch, mk(11)]
  return [ch]
}
const deadEnd = (w, nextLen) => !starts(w[w.length - 1]).some((c) => FIRSTS.has(`${nextLen}:${c}`))

function pick(need, len, used, nextLen = 3) {
  const ok = (w) => w.length === len && (need.length === 0 || need.includes(w[0])) && !used.has(w)
  const c = common.filter((w) => ok(w) && !deadEnd(w, nextLen))
  if (c.length) return c[0]
  return RANKED.find((w) => ok(w) && !deadEnd(w, nextLen)) ?? RANKED.find(ok) ?? null
}

function synth(word) {
  mkdirSync(CACHE, { recursive: true })
  const wav = join(CACHE, `${word}.wav`)
  if (!existsSync(wav)) {
    const aiff = join(CACHE, `${word}.aiff`)
    execFileSync('say', ['-v', 'Yuna', '-r', '190', '-o', aiff, word])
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

const SNAP = () => {
  const k = window.__kkt
  const v = k?.view
  if (!v) return null
  const r = v.round
  return { phase: v.phase, fail: v.fail, seats: v.seats, ai: v.ai, now: k.clock.now(), marks: k.marks,
    round: r && { n: r.n, t0: r.t0, barMs: r.barMs, intro: r.intro, order: r.order, mode: r.mode, need: r.need, words: r.words } }
}

async function enter(ctx, name, code, viewport = { width: 1280, height: 900 }) {
  const page = await ctx.newPage()
  await page.setViewportSize(viewport)
  const errors = []
  page.on('console', (m) => { if (m.type() === 'error') errors.push(m.text()) })
  page.on('pageerror', (e) => errors.push(String(e)))
  await page.goto(`${APP}/demo/kkt/?code=${code}`)
  await page.fill('input[name=userId]', name)
  await page.click('button[type=submit]')
  await page.waitForFunction(() => window.__kkt?.view?.seats?.length > 0, null, { timeout: 15000 })
  return { page, name, errors, spoken: new Set(), used: new Set() }
}

/** 한 사람 몰기 — 제 마디에 판정이 났으면(또는 첫 마디) 낱말을 골라 말한다. plan(k) 이 문자열이면 그 낱말을 그대로 말한다(일부러 틀리기) */
async function drive(p, plan, stopAt) {
  while (Date.now() < stopAt) {
    const s = await p.page.evaluate(SNAP)
    if (s?.phase === 'play' && s.round) {
      const r = s.round
      const k = Math.floor((s.now - r.t0) / r.barMs) - r.intro
      const start = r.t0 + (r.intro + k) * r.barMs
      const key = `${r.n}:${k}`
      if (k >= 0 && r.order[k % r.order.length] === p.name && !p.spoken.has(key) && s.now >= start + 80 && (k === 0 || r.words.length >= k)) {
        p.spoken.add(key)
        const len = r.mode === '3' || k % 2 === 0 ? 3 : 2
        const forced = plan?.(r.n, k)
        const nextLen = r.mode === '3' || (k + 1) % 2 === 0 ? 3 : 2
        const w = forced ?? pick(k === 0 ? [] : r.need, len, p.used, nextLen)
        if (w && Date.now() < stopAt) {
          p.used.add(w)
          const b64 = synth(w)
          const dur = await p.page.evaluate((b) => window.__mic.play(b), b64)
          const at = await p.page.evaluate(() => window.__kkt.clock.now())
          console.log(`  ${p.name} round ${r.n} bar ${k}: says ${w}${forced ? ' (on purpose)' : ''} · +${at - start} ms into the bar · ${(dur * 1000).toFixed(0)} ms`)
        }
      }
    }
    await new Promise((res) => setTimeout(res, 40))
  }
}

async function cmd(p, c, patch) {
  return p.page.evaluate(async ([cc, pp]) => {
    const t = window.__kkt
    const v = t.view
    const q = new URL(location.href)
    const room = v.room
    const user = document.querySelector('input[name=userId]').value
    // 페이지가 가진 표를 쓴다 — 페이지 버튼과 같은 길(시작 버튼 · 설정 칸)
    if (cc === 'start') { document.querySelector('.kkt-lobby button.primary').click(); return 'clicked' }
    if (cc === 'ai') { const b = document.querySelector('.kkt-lobby input[type=checkbox]'); if (b.checked !== pp) b.click(); return 'clicked' }
    if (cc === 'level') { const s = document.querySelectorAll('.kkt-lobby select')[2]; s.value = pp; s.dispatchEvent(new Event('change')); return 'set' }
    return [room, user, q.href]
  }, [c, patch])
}

function refereeLog(since) {
  const f = join(LOCAL, 'log', 'kkt-referee.out')
  return readFileSync(f, 'utf8').split('\n').filter((l) => l.startsWith('{')).map((l) => { try { return JSON.parse(l) } catch { return null } }).filter((e) => e && e.wall_ms >= since)
}
function aiLog(since) {
  const f = join(LOCAL, 'log', 'kkt-ai.out')
  return readFileSync(f, 'utf8').split('\n').filter((l) => l.startsWith('{')).map((l) => { try { return JSON.parse(l) } catch { return null } }).filter((e) => e && e.wall_ms >= since)
}

const pct = (xs, p) => { if (!xs.length) return null; const s = [...xs].sort((a, b) => a - b); return s[Math.min(s.length - 1, Math.floor(p * (s.length - 1)))] }
const stat = (name, xs) => console.log(`  ${name}: n ${xs.length}${xs.length ? ` · p50 ${pct(xs, 0.5)} · p95 ${pct(xs, 0.95)} · max ${Math.max(...xs)}` : ''}`)

function measures(t0, pages) {
  const log = refereeLog(t0)
  const ai = aiLog(t0)
  const grants = pages.flatMap((p) => p.marks ?? []).filter((m) => m.granted && m.start).map((m) => Math.round(m.granted - m.start))
  stat('bar start → floor granted (ms, client)', grants)
  stat('verdict after bar end (ms, referee)', log.filter((e) => e.ev === 'verdict' && e.user && !e.user.startsWith('AI-')).map((e) => e.lag_ms))
  stat('ctl round trip (ms)', log.filter((e) => e.ev === 'ctl' && e.ok).map((e) => e.ms))
  stat('ASR (ms)', ai.filter((e) => e.ev === 'heard').map((e) => e.asr_ms))
  stat('AI first audio after bar start (ms)', ai.filter((e) => e.ev === 'ai_said').map((e) => e.first_rel_start_ms))
  stat('AI audio end vs bar end (ms, <0 = inside)', ai.filter((e) => e.ev === 'ai_said').map((e) => e.end_rel_ms))
  const bad = log.filter((e) => e.ev === 'ctl' && !e.ok)
  if (bad.length) console.log(`  ctl failures: ${bad.length} — ${JSON.stringify(bad[0])}`)
  return log
}

async function scenario1(browser) {
  console.log('① two people — BBB breaks the chain on bar 3')
  const code = `chk-${Date.now().toString(36)}`
  const t0 = Date.now()
  const ctx = await browser.newContext({ ignoreHTTPSErrors: true })
  await ctx.addInitScript(MIC)
  const a = await enter(ctx, 'AAA', code)
  const b = await enter(ctx, 'BBB', code)
  await a.page.waitForFunction(() => window.__kkt.view.seats.filter((s) => s.kind === 'human').length === 2, null, { timeout: 10000 })
  await cmd(a, 'start')
  const stopAt = Date.now() + 60_000
  const plan = (n, k) => (n === 1 && k === 3 ? '바나나' : null)
  const until = (async () => { await a.page.waitForFunction(() => window.__kkt.view.phase === 'result', null, { timeout: 60_000 }) })()
  await Promise.race([Promise.all([drive(a, plan, stopAt), drive(b, plan, stopAt)]), until])
  const s = await a.page.evaluate(SNAP)
  const fails = []
  const words = s.round?.words ?? []
  console.log(`  words: ${words.map((w) => `${w.user}:${w.word || '∅'}(${w.reason}${w.reason === 'near' ? ` ← ${w.heard}` : ''})`).join(' · ')}`)
  console.log(`  out: ${JSON.stringify(s.fail)}`)
  await shot([a, b], 'out')
  if (!(s.fail && s.fail.user === 'BBB' && s.fail.reason === 'chain' && s.fail.bar === 3)) fails.push(`expected BBB out on bar 3 for chain — got ${JSON.stringify(s.fail)}`)
  if (words.slice(0, 3).some((w) => !w.ok)) fails.push('first three bars should be accepted')
  if ((s.seats.find((x) => x.user === 'BBB') ?? {}).penalties !== 1) fails.push('BBB should have one penalty')
  await a.page.waitForFunction(() => window.__kkt.view.phase === 'play' && window.__kkt.view.round.n === 2, null, { timeout: 12000 }).catch(() => fails.push('round 2 did not start'))
  const s2 = await a.page.evaluate(SNAP)
  if (s2.round?.order?.[0] !== 'BBB') fails.push(`round 2 should start with BBB — ${s2.round?.order}`)
  const marks = await Promise.all([a, b].map((p) => p.page.evaluate(() => window.__kkt.marks)))
  measures(t0, marks.map((m) => ({ marks: m })))
  fails.push(...a.errors, ...b.errors)
  await ctx.close()
  return fails
}

async function shot(pages, tag) {
  if (!SHOTS) return
  mkdirSync(SHOTS, { recursive: true })
  for (const p of pages) {
    await p.page.locator('.kkt').scrollIntoViewIfNeeded().catch(() => undefined)
    await p.page.screenshot({ path: join(SHOTS, `${tag}-${p.name}.png`) })
  }
}

async function scenario2(browser) {
  let fails = null
  console.log('② two people + AI (easy) — six bars in a row')
  const code = `chk-${Date.now().toString(36)}`
  const t0 = Date.now()
  const ctx = await browser.newContext({ ignoreHTTPSErrors: true })
  await ctx.addInitScript(MIC)
  const a = await enter(ctx, 'AAA', code)
  const b = await enter(ctx, 'BBB', code, { width: 375, height: 812 })
  await a.page.waitForFunction(() => window.__kkt.view.ai !== null && window.__kkt.view.seats.filter((s) => s.kind === 'human').length === 2, null, { timeout: 15000 })
  await cmd(a, 'ai', true)
  await a.page.waitForFunction(() => window.__kkt.view.settings.ai === true, null, { timeout: 5000 })
  await cmd(a, 'level', 'easy')
  await a.page.waitForFunction(() => window.__kkt.view.settings.level === 'easy', null, { timeout: 5000 })
  await shot([a, b], 'lobby')
  await cmd(a, 'start')
  if (SHOTS) void (async () => {
    await a.page.waitForFunction(() => { const v = window.__kkt.view; return v.round && window.__kkt.clock.now() > v.round.t0 + (v.round.intro + 2.6) * v.round.barMs }, null, { timeout: 30000 }).catch(() => null)
    await shot([a, b], 'play')
  })()
  const stopAt = Date.now() + 70_000
  const until = a.page.waitForFunction(() => { const v = window.__kkt.view; return v.phase === 'result' || (v.round && v.round.words.length >= 6) }, null, { timeout: 70_000, polling: 100 }).catch(() => null)
  await Promise.race([Promise.all([drive(a, null, stopAt), drive(b, null, stopAt)]), until])
  const s = await a.page.evaluate(SNAP)
  const words = s.round?.words ?? []
  console.log(`  words: ${words.map((w) => `${w.user}:${w.word || '∅'}(${w.reason}${w.reason === 'near' ? ` ← ${w.heard}` : ''})`).join(' · ')}`)
  for (const p of [a, b]) {
    const over = await p.page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth)
    if (over > 0) fails = [...(fails ?? []), `${p.name} page overflows horizontally by ${over}px`]
  }
  if (s.fail) console.log(`  out: ${JSON.stringify(s.fail)}`)
  fails = fails ?? []
  const ok = words.filter((w) => w.ok)
  if (ok.length < 6) fails.push(`expected six accepted bars — got ${ok.length}${s.fail ? ` (out: ${s.fail.user} ${s.fail.reason} heard "${s.fail.heard}")` : ''}`)
  if (ok.filter((w) => w.user === s.ai).length < 2) fails.push('expected at least two AI words')
  const marks = await Promise.all([a, b].map((p) => p.page.evaluate(() => window.__kkt.marks)))
  measures(t0, marks.map((m) => ({ marks: m })))
  fails.push(...a.errors, ...b.errors)
  await ctx.close()
  return fails
}

const browser = await chromium.launch({ headless: !HEADED, args: ['--autoplay-policy=no-user-gesture-required', '--use-fake-ui-for-media-stream'] })
const fails = []
try {
  if (ONLY !== '2') fails.push(...(await scenario1(browser)).map((f) => `① ${f}`))
  if (ONLY !== '1') fails.push(...(await scenario2(browser)).map((f) => `② ${f}`))
} finally {
  await browser.close()
}
if (fails.length) { console.log(`\nFAIL ${fails.length}`); for (const f of fails) console.log(`  - ${f}`); process.exit(1) }
console.log('\nOK')

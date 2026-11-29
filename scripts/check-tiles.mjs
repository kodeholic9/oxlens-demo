// author: kodeholic (powered by Claude)
// 영상 칸 상시 확인 — 로컬 한 벌(npm run local · local:https)이 떠 있는 상태에서 돈다. 판정은 ★받는 브라우저의 칸에서 한다.
//   npm run check:tiles                       떠 있는 판의 주소(.local/log/app.out)로
//   npm run check:tiles -- --app <URL> [--headed]
// 왜 있나(20261129 실기 결함 둘):
//   · 세로 원본(폰)을 가로 칸에 잘라 채워 가운데 4 할만 확대돼 보였다 → 칸 모양 = 원본 모양 · 잘림 없음
//   · 늦게 든 폰에서 화면 밖 칸이 「카메라 꺼짐」으로 굳었다 — adaptiveStream 이 안 보이는 칸을 paused 로 요청 → 서버가 줄을 내림 → SDK 가 핸들을 끝냄 →
//     다시 받자고 할 쪽이 없었다. 칸이 다 보이는 형상만 돌던 확인은 이 길을 한 번도 안 탔다 → 칸 일부가 화면 밖 · 늦게 듦을 늘 돈다
// 형상(보내는 쪽 영상은 캔버스 세로 720x1280 — getUserMedia 의 영상만 바꾼다 · 소리는 크로뮴 가짜 장치):
//   ① 화상회의 375x600 · 둘(세로 원본)이 먼저 · 셋째가 늦게 든다 → 셋째 화면에서 화면 밖 칸은 「영상 불러오는 중」(카메라 꺼짐 아님 · 칸 크기 그대로) →
//      스크롤해 보이면 영상이 다시 돈다(videoWidth > 0 · 프레임이 는다) → 맨 위로 갔다가 다시 내려와도 돈다
//   ② 대조군 — 같은 형상을 375x1400(칸이 다 보임)으로: 처음부터 다 돈다
//   ③ 세로 원본 칸 — 칸 모양이 세로(높이 > 너비) · 보이는 몫 1(object-fit contain)
//   ④ 상대가 카메라를 끄면(muted) 「카메라 꺼짐」 · 다시 켜면 돈다 — 「카메라 꺼짐」은 이때만. 끄고 켜는 사이 그 칸이 화면 밖으로 밀려 쉬었다 와도(끝난 핸들에 오는 muted) 돈다
//   ⑤ 음성무전 영상 줄 — 둘이 영상을 켜고 셋째가 든 뒤 줄을 화면 밖으로 밀었다가 돌아오면 다시 돈다
//   ⑥ 콘솔 오류 0 · 가로 넘침 0
import { readFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { chromium } from 'playwright'

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const WAIT_MS = 12_000

function arg(name, d) {
  const i = process.argv.indexOf(name)
  return i >= 0 ? process.argv[i + 1] : d
}

function appUrl() {
  const given = arg('--app')
  if (given) return given.replace(/\/+$/, '')
  try {
    const lines = readFileSync(join(ROOT, '.local', 'log', 'app.out'), 'utf8').split('\n')
    const m = lines.map((l) => l.match(/^oxlens demo\s+(https?:\/\/\S+)/)).filter(Boolean).pop()
    if (m) return m[1].replace(/\/+$/, '')
  } catch { /* 떠 있지 않다 */ }
  return 'http://localhost:5590'
}

const APP = appUrl()
const results = []
const errors = []
const ok = (name, pass, detail = '') => { results.push({ name, pass }); console.log(`${pass ? 'PASS' : 'FAIL'}  ${name}${detail ? `  — ${detail}` : ''}`) }
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const tag = () => Date.now().toString(36).slice(-5)
// 이름은 영문 대문자 + 숫자 3자(shell.ts) — 같은 이름이면 서버가 앞 연결을 내보내므로 판마다 무작위로 짓는다(다른 확인과 겹치지 않게)
const rid = (taken) => { for (;;) { const v = Array.from({ length: 3 }, () => 'ABCDEFGHJKMNPQRSTUVWXYZ23456789'[Math.floor(Math.random() * 31)]).join(''); if (!taken.includes(v)) return v } }
const A = rid([]), B = rid([A]), C = rid([A, B])

/** 세로 720x1280 캔버스 영상(움직이는 원) — 폰 카메라 대신 */
function portraitCamera() {
  const md = navigator.mediaDevices
  const orig = md.getUserMedia.bind(md)
  md.getUserMedia = async (c) => {
    const base = c?.audio ? await orig({ audio: c.audio }) : new MediaStream()
    if (!c?.video) return base
    const cv = document.createElement('canvas')
    cv.width = 720; cv.height = 1280
    const g = cv.getContext('2d')
    let n = 0
    setInterval(() => { n++; g.fillStyle = '#246'; g.fillRect(0, 0, 720, 1280); g.fillStyle = '#fc0'; g.beginPath(); g.arc(360, 640 + 300 * Math.sin(n / 20), 120, 0, 7); g.fill() }, 33)
    base.addTrack(cv.captureStream(30).getVideoTracks()[0])
    return base
  }
}

const browser = await chromium.launch({
  headless: !process.argv.includes('--headed'),
  args: ['--use-fake-ui-for-media-stream', '--use-fake-device-for-media-stream', '--autoplay-policy=no-user-gesture-required'],
})

async function user(demo, code, name, { h = 812, portrait = false, video = false } = {}) {
  const ctx = await browser.newContext({ viewport: { width: 375, height: h }, ignoreHTTPSErrors: true })
  if (portrait) await ctx.addInitScript(portraitCamera)
  const page = await ctx.newPage()
  page.on('console', (m) => { if (m.type() === 'error') errors.push(`${name}: ${m.text()}`) })
  page.on('pageerror', (e) => errors.push(`${name}: ${e.message}`))
  await page.goto(`${APP}/demo/${demo}/?code=${code}`)
  await page.fill('input[name=userId]', name)
  await page.click('form.enter button[type=submit]')
  if (video) {
    const on = page.locator('.radio-tools button:has-text("영상 켜기")')
    await on.waitFor({ timeout: 20_000 })
    await on.click()
  }
  return { name, ctx, page }
}

async function leave(list) {
  for (const u of list) await u.page.click('.live > button:has-text("나가기")', { timeout: 3000 }).catch(() => undefined)
  await sleep(300)
  for (const u of list) await u.ctx.close()
}

/** 받는 칸 하나 — 상태 · 영상 크기 · 화면 안 여부 · 디코딩 프레임 */
function tile(u, who) {
  return u.page.evaluate((w) => {
    const t = document.querySelector(`.tile[data-user="${w}"]`)
    if (!t) return null
    const v = t.querySelector('video')
    const r = t.getBoundingClientRect()
    const q = v?.getVideoPlaybackQuality?.()
    return {
      state: t.dataset.video, note: t.dataset.note ?? '', badge: t.querySelector('.tile-badges')?.textContent ?? '',
      w: v?.videoWidth ?? 0, h: v?.videoHeight ?? 0, frames: q?.totalVideoFrames ?? 0, boxW: Math.round(r.width), boxH: Math.round(r.height),
      onScreen: r.top < innerHeight && r.bottom > 0, fit: v ? getComputedStyle(v).objectFit : null,
    }
  }, who)
}

async function until(fn, ms = WAIT_MS) {
  const end = Date.now() + ms
  let last
  while (Date.now() < end) { last = await fn(); if (last) return last; await sleep(300) }
  return last
}

async function playing(u, who) {
  const a = await tile(u, who)
  await sleep(1000)
  const b = await tile(u, who)
  return a && b && b.state === 'on' && b.w > 0 && b.frames > a.frames ? b : null
}

const fmt = (t) => (t ? `${t.state}${t.note ? `(${t.note})` : ''}${t.badge ? `[${t.badge}]` : ''} ${t.w}x${t.h} box ${t.boxW}x${t.boxH} ${t.onScreen ? '화면 안' : '화면 밖'}` : '칸 없음')

// ① · ③ · ④ 화상회의 — 셋째 칸이 화면 밖
{
  const code = `ct${tag()}`
  const a = await user('meet', code, A, { portrait: true })
  const b = await user('meet', code, B, { portrait: true })
  await sleep(5000)
  const c = await user('meet', code, C, { h: 600 })
  await sleep(6000)
  const off = await tile(c, B)
  // 형상 전제 — 이 칸이 화면 밖이어야 이 길을 탄다(화면 문구가 늘어 칸이 올라오면 높이를 줄인다)
  ok('meet 늦게 듦: 형상 전제 — 셋째 칸이 화면 밖', !!off && !off.onScreen, fmt(off))
  ok('meet 늦게 듦: 화면 밖 칸은 「영상 불러오는 중」', !!off && off.state === 'loading' && !off.badge.includes('카메라 꺼짐') && off.boxH > 0, fmt(off))
  await c.page.evaluate(() => window.scrollTo(0, document.body.scrollHeight))
  const back = await until(() => playing(c, B))
  ok('meet 늦게 듦: 스크롤해 보이면 영상이 다시 돈다', !!back, fmt(back ?? (await tile(c, B))))
  await c.page.evaluate(() => window.scrollTo(0, 0))
  await sleep(4000)
  await c.page.evaluate(() => window.scrollTo(0, document.body.scrollHeight))
  const again = await until(() => playing(c, B))
  ok('meet 늦게 듦: 밖으로 갔다 다시 와도 돈다', !!again, fmt(again ?? (await tile(c, B))))
  const shape = await tile(c, B)
  const visible = await c.page.evaluate((w) => {
    const v = document.querySelector(`.tile[data-user="${w}"] video`)
    const r = v.getBoundingClientRect()
    const s = getComputedStyle(v).objectFit === 'cover' ? Math.max(r.width / v.videoWidth, r.height / v.videoHeight) : Math.min(r.width / v.videoWidth, r.height / v.videoHeight)
    return Math.round(Math.min(1, r.width / (v.videoWidth * s)) * Math.min(1, r.height / (v.videoHeight * s)) * 100) / 100
  }, B)
  ok('meet 세로 원본: 칸이 세로 · 잘림 없음', !!shape && shape.boxH > shape.boxW && visible === 1, `${fmt(shape)} · ${shape?.fit} · 보이는 몫 ${visible}`)
  await a.page.click('.meet-tools button:has-text("카메라 끄기")')
  const muted = await until(async () => { const t = await tile(c, A); return t?.state === 'off' && t.badge.includes('카메라 꺼짐') ? t : null })
  ok('meet: 상대가 카메라를 끄면 「카메라 꺼짐」', !!muted, fmt(muted ?? (await tile(c, A))))
  await a.page.click('.meet-tools button:has-text("카메라 켜기")')
  await c.page.evaluate(() => window.scrollTo(0, 0))
  const unmuted = await until(() => playing(c, A))
  ok('meet: 다시 켜면 돈다', !!unmuted, fmt(unmuted ?? (await tile(c, A))))
  for (const u of [a, b, c]) {
    const over = await u.page.evaluate(() => document.documentElement.scrollWidth - innerWidth)
    ok(`meet ${u.name}: 가로 넘침 0`, over <= 0, `${over}px`)
  }
  await leave([a, b, c])
}

// ② 대조군 — 칸이 다 보이면 처음부터 돈다
{
  const code = `cc${tag()}`
  const a = await user('meet', code, A, { portrait: true })
  const b = await user('meet', code, B, { portrait: true })
  await sleep(5000)
  const c = await user('meet', code, C, { h: 1400 })
  const both = await until(async () => ((await playing(c, A)) && (await playing(c, B)) ? true : null))
  ok('meet 대조군(칸이 다 보임): 처음부터 다 돈다', !!both, `${fmt(await tile(c, A))} · ${fmt(await tile(c, B))}`)
  await leave([a, b, c])
}

// ⑤ 음성무전 영상 줄
{
  const code = `cp${tag()}`
  const a = await user('ptt', code, A, { portrait: true, video: true })
  const b = await user('ptt', code, B, { portrait: true, video: true })
  await sleep(4000)
  const c = await user('ptt', code, C, { h: 600 })
  const first = await until(() => playing(c, B))
  ok('ptt 영상 줄: 늦게 든 쪽에 돈다', !!first, fmt(first ?? (await tile(c, B))))
  await c.page.evaluate(() => window.scrollTo(0, document.body.scrollHeight))
  await sleep(4000)
  const away = await tile(c, B)
  ok('ptt 영상 줄: 화면 밖으로 밀면 칸을 지우지 않는다', !!away && away.state !== 'off', fmt(away))
  await c.page.evaluate(() => window.scrollTo(0, 0))
  const back = await until(() => playing(c, B))
  ok('ptt 영상 줄: 돌아오면 다시 돈다', !!back, fmt(back ?? (await tile(c, B))))
  await leave([a, b, c])
}

await browser.close()
ok('콘솔 오류 0', errors.length === 0, errors.slice(0, 3).join(' || '))
const fails = results.filter((r) => !r.pass).length
console.log(`\n${results.length - fails}/${results.length} PASS · ${APP}`)
process.exit(fails ? 1 : 0)

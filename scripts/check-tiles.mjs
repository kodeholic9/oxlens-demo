// author: kodeholic (powered by Claude)
// 영상 칸 상시 확인 — 로컬 한 벌(npm run local · local:https)이 떠 있는 상태에서 돈다. 판정은 ★받는 브라우저의 칸에서 한다.
//   npm run check:tiles                       떠 있는 판의 주소(.local/log/app.out)로
//   npm run check:tiles -- --app <URL> [--headed]
// 왜 있나(20261129 실기 결함 둘):
//   · 세로 원본(폰)을 가로 칸에 잘라 채워 가운데 4 할만 확대돼 보였다 → 잘림 없음(contain) · 칸 모양은 원본과 무관하게 한 가지(원본 모양 칸은 격자가 길쭉해 어색했다) · 남는 곳은 흐린 바탕
//   · 늦게 든 폰에서 화면 밖 칸이 「카메라 꺼짐」으로 굳었다 — adaptiveStream 이 안 보이는 칸을 paused 로 요청 → 서버가 줄을 내림 → SDK 가 핸들을 끝냄 →
//     다시 받자고 할 쪽이 없었다. 칸이 다 보이는 형상만 돌던 확인은 이 길을 한 번도 안 탔다 → 칸 일부가 화면 밖 · 늦게 듦을 늘 돈다
//     (20261130 SDK 가 내가 멈춘 줄을 잃어도 핸들을 남긴다 — SDK:RULE-TRK-RECV-PAUSE · 데모의 다시 받기 재시도는 걷었다. 이 확인은 그 계약을 받는 쪽 칸에서 본다)
// 형상(보내는 쪽 영상은 캔버스 세로 720x1280 — getUserMedia 의 영상만 바꾼다 · 소리는 크로뮴 가짜 장치):
//   ① 화상회의 375x600 · 둘(세로 원본)이 먼저 · 셋째가 늦게 든다 → 셋째 화면에서 화면 밖 칸은 「영상 불러오는 중」(카메라 꺼짐 아님 · 칸 크기 그대로) →
//      스크롤해 보이면 영상이 다시 돈다(videoWidth > 0 · 프레임이 는다) → 맨 위로 갔다가 다시 내려와도 돈다
//   ② 대조군 — 같은 형상을 375x1400(칸이 다 보임)으로: 처음부터 다 돈다
//   ③ 칸 모양 한 가지(375 폭은 3:4 — 모든 칸 같은 크기) · 세로 원본 보이는 몫 1(contain) · 원본과 칸 모양이 다르면 흐린 바탕(data-fill=blur)
//   ④ 상대가 카메라를 끄면(muted) 「카메라 꺼짐」 · 다시 켜면 돈다 — 「카메라 꺼짐」은 이때만. 끄고 켜는 사이 그 칸이 화면 밖으로 밀려 쉬었다 와도 돈다
//   ⑤ 음성무전 영상 줄 — 둘이 영상을 켜고 셋째가 든 뒤 줄을 화면 밖으로 밀었다가 돌아오면 다시 돈다
//   ⑥ 콘솔 오류 0 · 가로 넘침 0
//   ⑦ 칸이 다 보일 때 상대가 카메라를 끄고 켜기 — 꺼짐 동안 「카메라 꺼짐」이 칸을 덮고(요소는 숨기지 않는다) 줄을 내리지 않는다(같은 트랙 그대로) ·
//      켜면 그림(밝기)이 PICTURE_MS 안에 돌아온다 — 걸린 ms 를 찍는다. 요소를 숨기면 SDK 가 paused 를 걸어 줄을 내리고, 다시 켤 때 줄을 다시 받고 키프레임을
//      기다려 그림이 늦다(20261130 A/B — 숨김 673 · 717 ms ↔ 덮기 112 ~ 114 ms · 그 전 SDK 는 뱃지 없는 검은 칸이었다 — 20261129 실기)
import { readFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { chromium } from 'playwright'

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const WAIT_MS = 12_000
const PICTURE_MS = 1500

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
    const on = page.locator('.radio-tools button:has-text("Turn on video")')
    await on.waitFor({ timeout: 20_000 })
    await on.click()
  }
  return { name, ctx, page }
}

async function leave(list) {
  for (const u of list) await u.page.click('.live > button:has-text("Leave")', { timeout: 3000 }).catch(() => undefined)
  await sleep(300)
  for (const u of list) await u.ctx.close()
}

/** 받는 칸 하나 — 상태 · 영상 크기 · 화면 안 여부 · 디코딩 프레임 */
function tile(u, who) {
  return u.page.evaluate((w) => {
    const t = document.querySelector(`.tile[data-user="${w}"]`)
    if (!t) return null
    const v = t.querySelector('video:not(.tile-bg)')
    const r = t.getBoundingClientRect()
    const q = v?.getVideoPlaybackQuality?.()
    let luma = null
    if (v?.videoWidth) {
      const cv = document.createElement('canvas'); cv.width = 32; cv.height = 32
      const g = cv.getContext('2d', { willReadFrequently: true }); g.drawImage(v, 0, 0, 32, 32)
      const d = g.getImageData(0, 0, 32, 32).data
      let sum = 0
      for (let i = 0; i < d.length; i += 4) sum += 0.2126 * d[i] + 0.7152 * d[i + 1] + 0.0722 * d[i + 2]
      luma = Math.round(sum / (d.length / 4))
    }
    return {
      luma, track: t.dataset.track ?? '', videoHidden: v ? v.hidden || getComputedStyle(v).display === 'none' : null, cover: !t.querySelector('.tile-face')?.hidden,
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
  // 칸 차례는 참가자 목록 차례라 판마다 다르다 — 들어온 때 화면 밖에 있는 받는 칸을 대상으로 삼는다
  const subj = (await tile(c, A))?.onScreen === false ? A : B
  const other = subj === A ? B : A
  const into = (w) => c.page.evaluate((x) => document.querySelector(`.tile[data-user="${x}"]`)?.scrollIntoView({ block: 'center' }), w)
  const off = await tile(c, subj)
  // 형상 전제 — 이 칸이 화면 밖이어야 이 길을 탄다(화면 문구가 늘어 칸이 올라오면 높이를 줄인다)
  ok('meet 늦게 듦: 형상 전제 — 받는 칸 하나가 화면 밖', !!off && !off.onScreen, fmt(off))
  ok('meet 늦게 듦: 화면 밖 칸은 「영상 불러오는 중」', !!off && off.state === 'loading' && !off.badge.includes('Camera off') && off.boxH > 0, fmt(off))
  await into(subj)
  const back = await until(() => playing(c, subj))
  ok('meet 늦게 듦: 보이면 영상이 다시 돈다', !!back, fmt(back ?? (await tile(c, subj))))
  await c.page.evaluate(() => window.scrollTo(0, 0))
  await into(other)
  await sleep(3000)
  await into(subj)
  const again = await until(() => playing(c, subj))
  ok('meet 늦게 듦: 밖으로 갔다 다시 와도 돈다', !!again, fmt(again ?? (await tile(c, subj))))
  const shape = await tile(c, subj)
  const visible = await c.page.evaluate((w) => {
    const v = document.querySelector(`.tile[data-user="${w}"] video:not(.tile-bg)`)
    const r = v.getBoundingClientRect()
    const s = getComputedStyle(v).objectFit === 'cover' ? Math.max(r.width / v.videoWidth, r.height / v.videoHeight) : Math.min(r.width / v.videoWidth, r.height / v.videoHeight)
    return Math.round(Math.min(1, r.width / (v.videoWidth * s)) * Math.min(1, r.height / (v.videoHeight * s)) * 100) / 100
  }, subj)
  const boxes = await c.page.evaluate(() => [...document.querySelectorAll('.tile')].map((t) => { const r = t.getBoundingClientRect(); return { w: Math.round(r.width), h: Math.round(r.height), fill: t.dataset.fill ?? '' } }))
  const oneShape = boxes.length >= 3 && boxes.every((b) => b.w === boxes[0].w && b.h === boxes[0].h) && Math.abs(boxes[0].w / boxes[0].h - 3 / 4) < 0.02
  ok('meet 칸 모양 한 가지(375 = 3:4)', oneShape, boxes.map((b) => `${b.w}x${b.h}`).join(' '))
  const bgFill = await c.page.evaluate((w) => document.querySelector(`.tile[data-user="${w}"]`)?.dataset.fill ?? '', subj)
  ok('meet 세로 원본: 잘림 없음 · 흐린 바탕', !!shape && visible === 1 && shape.fit === 'contain' && bgFill === 'blur', `${fmt(shape)} · ${shape?.fit} · 보이는 몫 ${visible} · 바탕 ${bgFill || '없음'}`)
  await a.page.click('.meet-tools button:has-text("Turn off camera")')
  const muted = await until(async () => { const t = await tile(c, A); return t?.state === 'off' && t.badge.includes('Camera off') ? t : null })
  ok('meet: 상대가 카메라를 끄면 「카메라 꺼짐」', !!muted, fmt(muted ?? (await tile(c, A))))
  await a.page.click('.meet-tools button:has-text("Turn on camera")')
  await into(A)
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

// ⑦ 칸이 다 보일 때 카메라 끄고 켜기 — 줄을 내리지 않고 · 켜면 그림이 곧 돌아온다
{
  const code = `cm${tag()}`
  const a = await user('meet', code, A)
  const c = await user('meet', code, C, { h: 1400 })
  const ready = await until(() => playing(c, A))
  ok('meet 끄고 켜기: 처음에 돈다', !!ready, fmt(ready ?? (await tile(c, A))))
  const before = await tile(c, A)
  await a.page.click('.meet-tools button:has-text("Turn off camera")')
  const offs = []
  for (let i = 0; i < 6; i++) { await sleep(500); offs.push(await tile(c, A)) }
  const covered = offs.every((t) => t && t.state === 'off' && t.badge.includes('Camera off') && t.cover && t.videoHidden === false)
  ok('meet 끄고 켜기: 꺼짐 동안 「카메라 꺼짐」이 덮고 요소는 그대로', covered, fmt(offs.at(-1)))
  const same = offs.every((t) => t && t.track === before?.track && before.track !== '')
  ok('meet 끄고 켜기: 꺼짐 동안 줄을 내리지 않는다(같은 트랙)', same, offs.map((t) => t?.track.slice(0, 7)).join(' '))
  const t0 = Date.now()
  await a.page.click('.meet-tools button:has-text("Turn on camera")')
  let pictureMs = null
  while (Date.now() - t0 < WAIT_MS) {
    const t = await tile(c, A)
    if (t && t.state === 'on' && !t.cover && (t.luma ?? 0) > 40) { pictureMs = Date.now() - t0; break }
    await sleep(30)
  }
  ok(`meet 끄고 켜기: 켜면 ${PICTURE_MS} ms 안에 그림`, pictureMs !== null && pictureMs <= PICTURE_MS, pictureMs === null ? `${WAIT_MS} ms 안에 없음 · ${fmt(await tile(c, A))}` : `${pictureMs} ms`)
  await leave([a, c])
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

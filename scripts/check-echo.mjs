// author: kodeholic (powered by Claude)
// 에코 품질 상시 확인 — 로컬 한 벌(npm run local · local:https)이 떠 있는 상태에서 돈다. 판정은 ★듣는 브라우저 끝에서 한다.
//   npm run check:echo                       떠 있는 판의 주소(.local/log/app.out)로
//   npm run check:echo -- --app <URL> [--material tone|speech|both] [--lengths 1,3,8] [--speech-lengths 3,8] [--headed]
//   npm run check:echo -- --camera           카메라를 켠 판 — 「카메라 켜기」로 simulcast 영상을 보내고 에코 봇이 되돌린 영상을 받는 채 같은 기준으로 잰다.
//     더해서 소리 내는 audio 요소가 하나인지 · 돌아온 영상의 FPS 가 0 보다 큰지 본다
//   npm run check:echo -- --camera --mobile  폰 꼴(384×693 · 터치 · DPR 2.8 · Android 자동 재생 정책)로 같은 판 — 사람처럼 페이지 끝까지 내리면(버튼은 화면 아래에 떠 있다) 돌아온 영상 칸이 화면 위로 밀려난다.
//     그 상태에서 돌아온 영상이 계속 오는지(받은 프레임 수가 판 내내 는다) 본다 — 받는 쪽이 「안 보임」으로 멈춤을 내면 빨강(202612/20261201a 영상 멈춤)
// 방법: 크로뮴 가짜 마이크에 재료를 넣고 에코 방에서 버튼을 탭해 N 초 말하고 다시 탭해 멈춘다. 재료 둘(재료마다 브라우저를 따로 띄운다 — 가짜 마이크 파일은 띄울 때 정해진다):
//   · tone   — 연속 음(440Hz). 쉼이 없어 DTX 를 타지 않는다 — 길이 · 끝 잘림을 가장 곧게 본다
//   · speech — 쉼이 든 말소리(맥이면 say 로 지은 한국어 말 · 아니면 음절 꼴 음 묶음). 무전 프로필은 DTX(usedtx=1)라 쉼마다 RTP 시각이 뛴다 — 실제 말과 같은 길을 탄다
//   페이지의 송신 · 수신 오디오에 인코딩 프레임 통과 변환(RTCRtpScriptTransform — 프레임을 그대로 넘기고 RTP 시각 · 번호 · 크기만 읽는다)을 걸어
//   ① 누르는 동안 보낸 프레임과 ④ 듣는 쪽이 받은 되울림 프레임을 견준다.
// 기준(하나라도 넘으면 종료 코드 1):
//   · 길이 — 받은 되울림 길이(RTP 시각 범위)와 보낸 길이의 차 ≤ 20ms(1 프레임) · 프레임 수 같음(처음 · 끝 잘림 없음)
//   · 빠짐 — 되울림 안 seq 끊김 0 · RTP 시각 역행 · 제자리 0 · 빈 프레임(페이로드 0 바이트) 0
//   · 쉼(DTX) — seq 는 이어지는데 RTP 시각만 > 40ms 뛴 곳은 쉼이다. 받은 쪽 쉼은 보낸 쪽 쉼과 하나씩 맞아야 한다(수 같음 · 쉼마다 차 ≤ 20ms · 봇 상한 1s)
//   · 재료 — tone 은 보낸 쪽에 쉼이 없어야 한다(있으면 재료가 틀렸다)
//   · 끝맺음 — 되울림 끝에 봇이 붙인 Opus 무음 프레임 다섯과 맨 끝 DTX 표지 하나(듣는 쪽 끝 메움이 무음 · 편안한 잡음이 되게)가 다 왔을 것(길이 견줌에서는 뺀다)
//   · 멈춤을 탭하면 SDK 가 말끝(pttTailMs 300ms)을 보낸 뒤 놓으므로(SDK:RULE-FLR-TALK-TAIL) 보낸 쪽 창은 실제 놓은 때까지
//   · 콘솔 오류 0
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { chromium } from 'playwright'
import { cutEchoTail, ECHO_TAIL_BYTES } from './echotail.mjs'

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const LOCAL = join(ROOT, '.local')
const FRAME_MS = 20
const TS_PER_MS = 48
const GAP_MS = 40
// 봇은 되울림 끝에 Opus 무음 프레임(0xF8 0xFF 0xFE · 3 바이트) 다섯 개와 DTX 표지(TOC 한 바이트) 하나를 붙인다(oxlens-sfu crates/oxbotd echo.rs TAIL · 정:IMPL-OPS-BOT-UNIT 「에코 — 음성」 끝맺음)
// 떼는 규칙은 한 곳(./echotail.mjs) — 정확히 그 꼴일 때만 뗀다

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

function wavHeader(n, rate = 48_000) {
  const b = Buffer.alloc(44)
  b.write('RIFF', 0); b.writeUInt32LE(36 + n * 2, 4); b.write('WAVE', 8); b.write('fmt ', 12)
  b.writeUInt32LE(16, 16); b.writeUInt16LE(1, 20); b.writeUInt16LE(1, 22); b.writeUInt32LE(rate, 24); b.writeUInt32LE(rate * 2, 28)
  b.writeUInt16LE(2, 32); b.writeUInt16LE(16, 34); b.write('data', 36); b.writeUInt32LE(n * 2, 40)
  return b
}

/** 쉼이 든 말소리 wav — 맥이면 say(한국어 · Yuna · 말 사이 0.8~1.5s 쉼 — DTX 가 걸릴 만큼) → afconvert 48kHz mono, 아니면 음절 꼴 음 묶음(180ms 소리 · 120ms 쉼 · 다섯 음절마다 600ms 쉼) */
function speech() {
  const dir = join(LOCAL, 'check')
  mkdirSync(dir, { recursive: true })
  const file = join(dir, 'speech.wav')
  if (existsSync(file)) return { file, kind: readFileSync(join(dir, 'speech.kind'), 'utf8').trim() }
  try {
    const aiff = join(dir, 'speech.aiff')
    execFileSync('say', ['-v', 'Yuna', '-o', aiff, '안녕하세요. [[slnc 800]] 지금 에코를 시험하고 있습니다. [[slnc 800]] 하나, 둘, 셋, 넷. [[slnc 1200]] 끝까지 잘 들리나요? [[slnc 1500]]'], { stdio: 'ignore' })
    execFileSync('afconvert', ['-f', 'WAVE', '-d', 'LEI16@48000', '-c', '1', aiff, file], { stdio: 'ignore' })
    writeFileSync(join(dir, 'speech.kind'), 'say')
    return { file, kind: 'say' }
  } catch {
    const rate = 48_000
    const pcm = []
    for (let syl = 0; syl < 20; syl++) {
      const f = 180 + (syl % 4) * 40
      for (let i = 0; i < rate * 0.18; i++) pcm.push(Math.round(10_000 * Math.sin((2 * Math.PI * f * i) / rate) * Math.sin((Math.PI * i) / (rate * 0.18))))
      const pause = syl % 5 === 4 ? 0.6 : 0.12
      for (let i = 0; i < rate * pause; i++) pcm.push(0)
    }
    const b = Buffer.concat([wavHeader(pcm.length), Buffer.alloc(pcm.length * 2)])
    pcm.forEach((v, i) => b.writeInt16LE(v, 44 + i * 2))
    writeFileSync(file, b)
    writeFileSync(join(dir, 'speech.kind'), 'synthetic')
    return { file, kind: 'synthetic' }
  }
}

/** 페이지 안 — 모든 PeerConnection 의 송신 · 수신에 통과 변환을 건다. 오디오 프레임마다 { dir, ts, seq, at(epoch ms) } */
function tapScript() {
  const src = `onrtctransform = (e) => {
    const t = e.transformer
    t.readable.pipeThrough(new TransformStream({ transform(f, c) {
      if (f instanceof RTCEncodedAudioFrame) {
        const m = f.getMetadata()
        postMessage({ dir: t.options.dir, pc: t.options.pc, ts: m.rtpTimestamp ?? f.timestamp, seq: m.sequenceNumber ?? null, bytes: f.data.byteLength, at: performance.timeOrigin + performance.now() })
      }
      c.enqueue(f)
    } })).pipeTo(t.writable)
  }`
  const worker = new Worker(URL.createObjectURL(new Blob([src], { type: 'text/javascript' })))
  window.__frames = []
  worker.onmessage = (e) => { window.__frames.push(e.data) }
  const pcs = []
  window.__pcs = pcs
  const Orig = window.RTCPeerConnection
  // ★송신 변환은 트랜시버가 생기는 그 자리에서 건다 — 협상 뒤에 걸면 크로뮴이 송신 프레임을 변환에 넘기지 않는다(153 실측)
  window.RTCPeerConnection = function (...a) {
    const pc = new Orig(...a)
    pcs.push(pc)
    const addTransceiver = pc.addTransceiver.bind(pc)
    const i = pcs.length - 1
    pc.addTransceiver = (...x) => { const t = addTransceiver(...x); tap(t.sender, 'tx', i); tap(t.receiver, 'rx', i); return t }
    const addTrack = pc.addTrack.bind(pc)
    pc.addTrack = (...x) => { const s = addTrack(...x); tap(s, 'tx', i); return s }
    pc.addEventListener('track', (e) => tap(e.receiver, 'rx', i))
    return pc
  }
  window.RTCPeerConnection.prototype = Orig.prototype
  const tap = (x, dir, pc) => { if (!x.transform) x.transform = new RTCRtpScriptTransform(worker, { dir, pc }) }
  setInterval(() => {
    pcs.forEach((pc, i) => {
      if (pc.connectionState === 'closed') return
      for (const s of pc.getSenders()) tap(s, 'tx', i)
      for (const r of pc.getReceivers()) tap(r, 'rx', i)
    })
  }, 20)
  window.__now = () => performance.timeOrigin + performance.now()
}

/** RTP 프레임 묶음 → 수 · 길이 · 쉼(DTX) · 빠짐 */
/** 받은 프레임을 seq 차례로 — 도착 차례로 놓고 seq 를 펼친 값(65535 → 0 을 넘으면 65536 을 더한다)으로 줄 세운다. 생값으로 줄 세우면 그 판에 seq 가 한 바퀴를 넘을 때 끝맺음이 맨 끝에 안 온다(실측 20261201 tone 8s — 받은 423 = 보낸 417 + 끝맺음 6 · 끝맺음 0+0) */
function inSeqOrder(frames) {
  const list = [...frames].sort((a, b) => a.at - b.at)
  let base = 0
  let prev = null
  const seqs = list.map((f) => {
    const v = f.seq ?? 0
    if (prev !== null) { const d = v - prev; if (d < -32_768) base += 65_536; else if (d > 32_768) base -= 65_536 }
    prev = v
    return v + base
  })
  return seqs.map((q, i) => [q, i]).sort((a, b) => a[0] - b[0] || a[1] - b[1]).map(([, i]) => list[i])
}

function measure(frames, bySeq) {
  if (!frames.length) return { n: 0, ms: 0, pauses: [], back: 0, seqBreaks: 0, empty: 0 }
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
  let list = [...frames].sort((a, b) => a.at - b.at)
  let seqBreaks = 0
  if (bySeq && list.every((f) => typeof f.seq === 'number')) {
    const seqs = unwrap(list.map((f) => f.seq), 65_536)
    const order = seqs.map((s, i) => [s, i]).sort((a, b) => a[0] - b[0]).map(([, i]) => i)
    const ss = order.map((i) => seqs[i])
    list = order.map((i) => list[i])
    for (let i = 1; i < ss.length; i++) if (ss[i] - ss[i - 1] !== 1) seqBreaks++
  }
  const ts = unwrap(list.map((f) => f.ts), 2 ** 32)
  const pauses = []
  let back = 0
  for (let i = 1; i < ts.length; i++) {
    const d = (ts[i] - ts[i - 1]) / TS_PER_MS
    if (d <= 0) back++
    else if (d > GAP_MS) pauses.push(Math.round(d))
  }
  return {
    n: list.length, ms: Math.round((ts[ts.length - 1] - ts[0]) / TS_PER_MS) + FRAME_MS, pauses, back, seqBreaks,
    empty: list.filter((f) => !f.bytes).length, firstAt: list.reduce((m, f) => Math.min(m, f.at), Infinity),
  }
}

/** 쉼 맞대기 — 봇은 쉼을 1s 로 자른다(oxlens-sfu crates/oxbotd echo.rs MAX_GAP) */
function pausesMismatch(sent, got) {
  const s = sent.map((x) => Math.min(x, 1000))
  if (s.length !== got.length) return `쉼 수 ${got.length}/${s.length}`
  const bad = s.map((x, i) => Math.abs(x - got[i])).filter((d) => d > FRAME_MS).length
  return bad ? `쉼 길이 어긋남 ${bad}` : null
}

const APP = appUrl()
const MATERIAL = arg('--material', 'both')
const CAMERA = process.argv.includes('--camera')
const MOBILE = process.argv.includes('--mobile')
const runs = []
if (MATERIAL === 'tone' || MATERIAL === 'both') {
  const lengths = arg('--lengths', '1,3,8').split(',').map(Number).filter((x) => x > 0)
  runs.push({ name: 'tone', file: tone(Math.ceil(Math.max(...lengths)) + 4), lengths })
}
if (MATERIAL === 'speech' || MATERIAL === 'both') {
  const sp = speech()
  runs.push({ name: `speech(${sp.kind})`, file: sp.file, lengths: arg('--speech-lengths', '3,8').split(',').map(Number).filter((x) => x > 0), speech: true })
}

let failed = false
for (const run of runs) {
  console.log(`에코 확인 — ${APP}/demo/echo/ · 재료 ${run.name} · 말 길이 ${run.lengths.join(' · ')} s${CAMERA ? ' · 카메라 켬' : ''}${MOBILE ? ' · 폰 꼴 384×693' : ''}`)
  const browser = await chromium.launch({
    headless: !process.argv.includes('--headed'),
    // 폰 꼴은 Android Chrome 의 자동 재생 정책 그대로(사용자 활성화가 있어야 소리 재생 — 데스크톱은 미디어 참여 점수로 풀려 숨는다)
    args: ['--use-fake-ui-for-media-stream', '--use-fake-device-for-media-stream', `--use-file-for-fake-audio-capture=${run.file}`, `--autoplay-policy=${MOBILE ? 'document-user-activation-required' : 'no-user-gesture-required'}`],
  })
  try {
    const ctx = await browser.newContext({
      ignoreHTTPSErrors: true, permissions: CAMERA ? ['microphone', 'camera'] : ['microphone'],
      ...(MOBILE ? { viewport: { width: 384, height: 693 }, deviceScaleFactor: 2.8125, isMobile: true, hasTouch: true } : { viewport: { width: 1200, height: 900 } }),
    })
    await ctx.addInitScript(tapScript)
    const page = await ctx.newPage()
    const errors = []
    page.on('console', (m) => { if (m.type() === 'error') errors.push(m.text()) })
    page.on('pageerror', (e) => errors.push(String(e)))
    const state = (t, ms = 15_000) => page.waitForFunction((t) => document.querySelector('.echo-state')?.textContent === t, t, { timeout: ms, polling: 10 })
    const now = () => page.evaluate(() => window.__now())

    await page.goto(`${APP}/demo/echo/`)
    await page.click('form.enter button[type=submit]')
    // 「Listening」 = 마이크 준비 · 명단에 에코 봇이 섰다(그 전엔 「Waiting for the echo bot」)
    await state('Listening', 30_000)
    if (CAMERA) {
      await page.click('.echo-cam button')
      await page.waitForFunction(() => { const v = document.querySelector('.vecho-side.back video'); return !!v && v.videoWidth > 0 }, null, { timeout: 40_000, polling: 200 })
      console.log(`  카메라 켬 — 돌아온 영상 ${await page.evaluate(() => { const v = document.querySelector('.vecho-side.back video'); return `${v.videoWidth}×${v.videoHeight}` })}`)
    }
    // 돌아온 영상 프레임 수 — 판 앞뒤로 견준다(폰 꼴은 페이지 끝까지 내려 영상 칸을 화면 밖으로 보낸다 · 그래도 계속 와야 한다)
    // 버튼은 화면 아래에 떠 있어 초점을 줘도 페이지가 내려가지 않는다 — 사람이 내리는 것을 따로 한다
    if (MOBILE) await page.evaluate(() => window.scrollTo(0, document.documentElement.scrollHeight))
    const backFrames = () => page.evaluate(() => { const v = document.querySelector('.vecho-side.back video'); return { n: v?.getVideoPlaybackQuality?.().totalVideoFrames ?? 0, src: !!v?.srcObject, top: Math.round(v?.getBoundingClientRect().top ?? 0) } })
    const framesBefore = CAMERA ? await backFrames() : null

    const rows = []
    for (const sec of run.lengths) {
      await page.focus('.ptt-big')
      const pressAt = await now()
      // 버튼은 토글이다 — Space 한 번(브라우저가 click 으로 낸다)이 말하기 시작 · 한 번 더가 멈춤
      await page.keyboard.press('Space')
      await state('Talking')
      await page.waitForTimeout(sec * 1000)
      const liftAt = await now()
      await page.keyboard.press('Space')
      // SDK 가 멈춤 탭 뒤 말끝을 보내고 놓는다(SDK:RULE-FLR-TALK-TAIL) — 실제 놓은 때는 「말하는 중」이 끝난 때
      await page.waitForFunction(() => document.querySelector('.echo-state')?.textContent !== 'Talking', null, { timeout: 5000, polling: 10 })
      const releaseAt = await now()
      // 말소리 재료는 손을 뗀 때가 쉼 한가운데면 보낸 것이 없을 수 있다 — 되울림이 없으면 그 판은 건너뛴다
      const echoed = await state('Playing back', 20_000).then(() => true).catch(() => false)
      if (echoed) await state('Listening', sec * 1000 + 20_000)
      const idleAt = await now()
      await page.waitForTimeout(1000)
      const frames = await page.evaluate(() => window.__frames.splice(0))
      // 보낸 쪽은 변환이 인코더 출력을 다 본다 — DTX 동안 인코더가 내는 0 바이트 프레임은 망에 나가지 않으므로 뺀다(실측: 3s 말에 30개 · 빼면 봇이 받은 수와 같다)
      const sent = measure(frames.filter((f) => f.dir === 'tx' && f.bytes > 0 && f.at >= pressAt && f.at <= releaseAt + 500), false)
      // 받은 되울림 — seq 차례로 놓고 끝맺음(무음 프레임 3 바이트 다섯 뒤 맨 끝 DTX 표지 1 바이트)이 정확히 그 꼴이면 뗀다
      // 받는 창은 손을 뗀 때부터 — 봇은 내가 놓은 뒤에야 말하고 첫 프레임이 놓은 때를 읽기 전에 닿을 수 있다(실측 5ms)
      const rxAll = inSeqOrder(frames.filter((f) => f.dir === 'rx' && f.at > liftAt && f.at <= idleAt + 1000))
      const cut = cutEchoTail(rxAll)
      const rx = cut ?? rxAll
      const tailAt = rxAll.slice(-ECHO_TAIL_BYTES.length).map((f) => f.bytes).join(',')
      const got = measure(rx, true)
      const diff = got.ms - sent.ms
      const why = []
      if (!sent.n) why.push('보낸 프레임 없음')
      if (!echoed) why.push('되울림 없음')
      if (!run.speech && sent.pauses.length) why.push(`보낸 쪽 쉼 ${sent.pauses.length}(재료 이상)`)
      if (Math.abs(diff) > FRAME_MS) why.push(`길이 차 ${diff}ms`)
      if (got.n !== sent.n) why.push(`프레임 수 ${got.n}/${sent.n}`)
      if (got.seqBreaks) why.push(`seq 끊김 ${got.seqBreaks}`)
      if (got.back) why.push(`RTP 시각 역행 · 제자리 ${got.back}`)
      if (got.empty) why.push(`빈 프레임 ${got.empty}`)
      if (echoed && !cut) why.push(`끝맺음 꼴 아님 — 끝 ${ECHO_TAIL_BYTES.length} 프레임 바이트 ${tailAt}(기대 ${ECHO_TAIL_BYTES.join(',')})`)
      const pm = pausesMismatch(sent.pauses, got.pauses)
      if (pm) why.push(pm)
      if (why.length) failed = true
      rows.push({
        말: `${sec}s`, 이어보냄: `${Math.round(releaseAt - liftAt)}ms`, 보낸: `${sent.n} · ${sent.ms}ms`, 받은: `${got.n} · ${got.ms}ms`, 차: `${diff}ms`,
        쉼: `${got.pauses.length}/${sent.pauses.length}`, 빠짐: got.seqBreaks + got.back + got.empty, 끝맺음: cut ? '5+1' : '없음',
        돌아오기: Number.isFinite(got.firstAt) ? `${Math.round(got.firstAt - releaseAt)}ms` : '—',
        판정: why.length ? `실패 — ${why.join(' · ')}` : '통과',
      })
      await page.waitForTimeout(300)
    }
    console.table(rows)
    if (CAMERA) {
      // 소리 내는 audio 요소 — 되울림(무전 슬롯) 하나여야 한다 · 돌아온 영상은 흐르고 있어야 한다
      const outs = await page.evaluate(() => [...document.querySelectorAll('audio')].map((a) => ({ muted: a.muted, volume: a.volume, paused: a.paused, live: !!a.srcObject?.getAudioTracks?.().some((t) => t.readyState === 'live') })))
      const audible = outs.filter((o) => o.live && !o.muted && !o.paused && o.volume > 0)
      const fps = Number(await page.evaluate(() => document.querySelector('.vecho-recv dd[data-k="FPS"]')?.textContent ?? '0'))
      const after = await backFrames()
      const flowing = !!framesBefore && after.src && after.n > framesBefore.n
      const ok = audible.length === 1 && fps > 0 && flowing
      if (!ok) failed = true
      console.log(`  소리 내는 audio ${audible.length} · 돌아온 영상 FPS ${fps} · 판 동안 받은 프레임 ${framesBefore?.n ?? '—'} → ${after.n}(칸 위 끝 ${after.top}px · srcObject ${after.src ? '있음' : '없음'}) — ${ok ? '통과' : '실패'}`, JSON.stringify(outs))
    }
    if (errors.length) { failed = true; console.log('콘솔 오류 —', errors) }
    await page.click('.live button:has-text("Leave")').catch(() => undefined)
    await page.waitForTimeout(300)
  } catch (e) {
    failed = true
    console.error('확인 중단 —', e instanceof Error ? e.message : e)
  } finally {
    await browser.close()
  }
}
console.log(failed ? '실패' : '통과')
process.exit(failed ? 1 : 0)

// author: kodeholic (powered by Claude)
// 영상 진단 표 — 로컬 진단 판의 .local/log/diag.jsonl 에서 kind:'video'(site/src/diag/video.ts · 5초마다 한 줄)를 방(= 영상 코덱)마다 모아 표로 낸다.
//   npm run diag:video                          지난 30분
//   npm run diag:video -- --since 10 [--room meet-ab-vp8] [--file <diag.jsonl>]
//   npm run diag:video -- --timeline [--room …] [--since …] [--secs]   초 단위 시간축(kind:'video-sec') — Mark 버튼(kind:'video-mark')으로 가른 구간마다
//      보내는 단말 × 층의 1초 평균 QP 중앙값 · 최댓값 · kbps · fps · 제한 사유, 받는 단말 × 보낸 단말의 디코딩 fps · freeze · 디코더 이름(바뀌었으면 모두). --secs 면 초마다 줄도
// 값은 그 단말 · 그 층 · 그 상대의 5초 줄들의 중앙값이다(freeze 는 늘어난 수 · 시간).
// ★평균 QP 는 코덱마다 척도가 다르다 — H264 0~51 · VP8 0~127. 두 코덱의 QP 를 서로 견주지 말고 같은 방(같은 코덱) 안에서만 읽는다.
import { readFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const arg = (n, d) => { const i = process.argv.indexOf(n); return i >= 0 ? process.argv[i + 1] : d }
const FILE = arg('--file', join(ROOT, '.local', 'log', 'diag.jsonl'))
const SINCE_MIN = Number(arg('--since', 30))
const ROOM = arg('--room', null)
const from = Date.now() - SINCE_MIN * 60_000

const med = (xs) => { const v = xs.filter((x) => typeof x === 'number' && Number.isFinite(x)).sort((a, b) => a - b); return v.length ? v[Math.floor(v.length / 2)] : null }
const f = (v, d = 0) => (v === null || v === undefined ? '—' : typeof v === 'number' ? v.toFixed(d) : String(v))
/** 인코더 · 디코더 이름 줄이기 — SimulcastEncoderAdapter(층마다 같은 이름 셋) · NdkVideoEncodeAccelerator(…) 껍데기를 벗긴다 */
const short = (name) => {
  if (typeof name !== 'string') return name
  const inner = [...name.matchAll(/NdkVideoEncodeAccelerator\(([^)]+)\)|(OpenH264|libvpx|VideoToolbox[A-Za-z]*|MediaCodecVideoDecoder|FFmpeg)/g)].map((m) => m[1] ?? m[2])
  const uniq = [...new Set(inner)]
  return uniq.length ? `${uniq.join(' · ')}${/fallback/.test(name) ? ' (fallback)' : ''}` : name
}
const dev = (ua) => (/Android/.test(ua ?? '') ? `Android${/Android (\d+)/.exec(ua)?.[1] ? ` ${/Android (\d+)/.exec(ua)[1]}` : ''}` : /Mac/.test(ua ?? '') ? 'Mac' : /iPhone|iPad/.test(ua ?? '') ? 'iOS' : '?')

const TIMELINE = process.argv.includes('--timeline')
const SECS = process.argv.includes('--secs')
const all = readFileSync(FILE, 'utf8').split('\n').filter(Boolean).flatMap((l) => { try { return [JSON.parse(l)] } catch { return [] } })
if (TIMELINE) { timeline(); process.exit(0) }

function timeline() {
  const pick = (k) => all.filter((r) => r.kind === k && (r.at ?? r.secs?.[0]?.at ?? 0) >= from && (!ROOM || r.room === ROOM))
  const secRecs = pick('video-sec')
  if (!secRecs.length) { console.log(`kind:'video-sec' 기록이 없다 — 지난 ${SINCE_MIN}분${ROOM ? ` · ${ROOM}` : ''}`); return }
  const byRoom = new Map()
  for (const r of secRecs) { if (!byRoom.has(r.room)) byRoom.set(r.room, []); byRoom.get(r.room).push(r) }
  for (const [room, list] of byRoom) {
    const codec = list.find((r) => r.roomCodec)?.roomCodec ?? '?'
    const marks = pick('video-mark').filter((m) => m.room === room).sort((a, b) => a.at - b.at)
    const edges = marks.map((m) => m.at)
    const seg = (at) => edges.filter((e) => e <= at).length
    const hhmmss = (t) => new Date(t).toTimeString().slice(0, 8)
    console.log(`\n## ${room} · 영상 코덱 ${codec} · QP 척도 ${codec === 'VP8' ? '0~127' : '0~51'} · 구간 경계 ${marks.length ? marks.map((m) => `${hhmmss(m.at)}(${m.user} #${m.n})`).join(' · ') : '없음(Mark 를 누르지 않았다 — 전체가 구간 0)'}`)
    const tx = new Map(), rx = new Map()
    for (const r of list) for (const s of r.secs ?? []) {
      for (const x of s.tx ?? []) { const k = `${r.user} ${dev(r.ua)}|${x.rid ?? '-'}`; if (!tx.has(k)) tx.set(k, []); tx.get(k).push({ at: s.at, ...x }) }
      for (const x of s.rx ?? []) { const k = `${r.user} ${dev(r.ua)}|${x.from}`; if (!rx.has(k)) rx.set(k, []); rx.get(k).push({ at: s.at, ...x }) }
    }
    const max = (xs) => { const v = xs.filter((x) => typeof x === 'number'); return v.length ? Math.max(...v) : null }
    const segs = [...new Set([...tx.values(), ...rx.values()].flat().map((x) => seg(x.at)))].sort((a, b) => a - b)
    console.log('\n보내는 쪽 — 구간마다(1초 표본)')
    const trows = []
    for (const [k, xs] of [...tx].sort()) for (const g of segs) {
      const v = xs.filter((x) => seg(x.at) === g)
      if (!v.length) continue
      const [who, rid] = k.split('|')
      const lim = [...new Set(v.map((x) => x.limit))].join(' · ')
      trows.push([who, rid, String(g), String(v.length), `${f(med(v.map((x) => x.qp)), 1)} / ${f(max(v.map((x) => x.qp)), 1)}`, f(med(v.map((x) => x.kbps))), f(med(v.map((x) => x.fps)), 1), f(med(v.map((x) => x.h))), lim])
    }
    table(['단말', '층', '구간', '초', 'QP 중앙 / 최대', 'kbps', 'fps', '높이', '제한 사유'], trows)
    console.log('\n받는 쪽 — 구간마다')
    const rrows = []
    for (const [k, xs] of [...rx].sort()) for (const g of segs) {
      const v = xs.filter((x) => seg(x.at) === g)
      if (!v.length) continue
      const [who, from] = k.split('|')
      rrows.push([who, from, String(g), String(v.length), f(med(v.map((x) => x.fps)), 1), f(v.reduce((a, x) => a + (x.freezes ?? 0), 0)), `${f(med(v.map((x) => x.qp)), 1)} / ${f(max(v.map((x) => x.qp)), 1)}`, [...new Set(v.map((x) => short(x.decoder)))].join(' → ')])
    }
    table(['받는 단말', '← 보낸 단말', '구간', '초', 'fps', 'freeze', 'QP 중앙 / 최대', '디코더'], rrows)
    if (SECS) {
      console.log('\n초마다(보내는 쪽)')
      for (const [k, xs] of [...tx].sort()) {
        console.log(`\n${k.replace('|', ' · 층 ')}`)
        for (const x of xs) console.log(`  ${hhmmss(x.at)} 구간${seg(x.at)} qp ${f(x.qp, 1)} · ${f(x.kbps)} kbps · ${f(x.fps, 1)} fps · h ${f(x.h)} · ${x.limit}`)
      }
    }
  }
}

const recs = all
  .filter((r) => r.kind === 'video' && r.at >= from && (!ROOM || r.room === ROOM))
if (!recs.length) { console.log(`kind:'video' 기록이 없다 — ${FILE} · 지난 ${SINCE_MIN}분${ROOM ? ` · ${ROOM}` : ''}`); process.exit(0) }

const rooms = new Map()
for (const r of recs) { if (!rooms.has(r.room)) rooms.set(r.room, []); rooms.get(r.room).push(r) }

function table(head, rows) {
  console.log(`| ${head.join(' | ')} |`)
  console.log(`|${head.map(() => '---').join('|')}|`)
  for (const row of rows) console.log(`| ${row.join(' | ')} |`)
}

for (const [room, list] of rooms) {
  const codec = list.find((r) => r.roomCodec)?.roomCodec ?? '?'
  const t0 = new Date(Math.min(...list.map((r) => r.at))), t1 = new Date(Math.max(...list.map((r) => r.at)))
  console.log(`\n## ${room} · 영상 코덱 ${codec} · ${t0.toTimeString().slice(0, 8)}~${t1.toTimeString().slice(0, 8)} · 줄 ${list.length}`)
  const qpScale = codec === 'VP8' ? '0~127' : '0~51'

  // 그리기 비용 — 단말 × 흐린 바탕 켬/끔(주소 ?blur=0) · 흐린 바탕 A/B 재료
  const paint = new Map()
  for (const r of list) if (r.paint) {
    const k = `${r.user}|${r.paint.blur ? 'on' : 'off'}`
    if (!paint.has(k)) paint.set(k, { user: r.user, dev: dev(r.ua), blur: r.paint.blur, rows: [] })
    paint.get(k).rows.push(r.paint)
  }
  if (paint.size) {
    console.log('\n그리기 비용(흐린 바탕 A/B — 5초 줄마다)')
    table(['단말', '흐린 바탕', '줄', '흐린 칸', '페이지 fps', '50ms 넘은 프레임(5초당)', '버린 영상 프레임(5초당)'],
      [...paint.values()].sort((a, b) => (a.user + a.blur).localeCompare(b.user + b.blur)).map((g) => [`${g.user} ${g.dev}`, g.blur ? '켬' : '끔(?blur=0)', String(g.rows.length),
        f(med(g.rows.map((x) => x.blurTiles))), f(med(g.rows.map((x) => x.rafFps)), 1), f(med(g.rows.map((x) => x.longFrames))), f(med(g.rows.map((x) => x.droppedFrames)))]))
  }

  // 보내는 쪽 — 단말 × 층
  const tx = new Map()
  for (const r of list) for (const x of r.tx ?? []) {
    const k = `${r.user}|${x.rid ?? '-'}`
    if (!tx.has(k)) tx.set(k, { user: r.user, dev: dev(r.ua), rid: x.rid ?? '-', rows: [] })
    tx.get(k).rows.push(x)
  }
  console.log(`\n보내는 쪽(평균 QP 척도 ${qpScale})`)
  table(['단말', '층', '인코더', '해상도', 'kbps / target', 'fps', '평균 QP', '인코딩 ms', '제한(마지막)', 'cpu 제한 몫 %'],
    [...tx.values()].sort((a, b) => (a.user + a.rid).localeCompare(b.user + b.rid)).map((g) => {
      const last = g.rows.at(-1)
      return [`${g.user} ${g.dev}`, g.rid, f(short(last.encoder)), f(last.size), `${f(med(g.rows.map((x) => x.kbps)))} / ${f(med(g.rows.map((x) => x.targetKbps)))}`,
        f(med(g.rows.map((x) => x.fps))), f(med(g.rows.map((x) => x.avgQp)), 1), f(med(g.rows.map((x) => x.encodeMs)), 1), f(last.limit), f(med(g.rows.map((x) => x.limitPct?.cpu ?? 0)))]
    }))

  // 받는 쪽 — 받는 단말 × 보낸 사람
  const rx = new Map()
  for (const r of list) for (const x of r.rx ?? []) {
    const k = `${r.user}|${x.from}`
    if (!rx.has(k)) rx.set(k, { user: r.user, dev: dev(r.ua), from: x.from, rows: [] })
    rx.get(k).rows.push(x)
  }
  console.log('\n받는 쪽')
  table(['받는 단말', '← 보낸 단말', '디코더', '받은 해상도', 'kbps', 'fps', '평균 QP', 'freeze 늘어난 수 · ms', '손실 늘어난 수', '그린 크기 · 배율 · 보이는 몫'],
    [...rx.values()].sort((a, b) => (a.user + a.from).localeCompare(b.user + b.from)).map((g) => {
      const first = g.rows[0], last = g.rows.at(-1)
      const d = (k) => (typeof last[k] === 'number' && typeof first[k] === 'number' ? last[k] - first[k] : null)
      const rd = last.render
      return [`${g.user} ${g.dev}`, g.from, f(short(last.decoder)), f(last.size), f(med(g.rows.map((x) => x.kbps))), f(med(g.rows.map((x) => x.fps))),
        f(med(g.rows.map((x) => x.avgQp)), 1), `${f(d('freezes'))} · ${f(d('freezeMs'))}`, f(d('lost')), rd ? `${rd.box} · ${f(rd.scale, 2)} · ${f(rd.visible, 2)}` : '—']
    }))
}

// author: kodeholic (powered by Claude)
// 최근 창(기본 60초) 선 그래프 — SVG 하나 · 라이브러리 없음. 값이 null 인 칸에서는 선을 끊는다.

const NS = 'http://www.w3.org/2000/svg'
const W = 300
const H = 72
const PAD_TOP = 12

export interface Series {
  readonly label: string
  readonly cls: string
  readonly values: readonly { readonly t: number; readonly v: number | null }[]
}

function niceMax(v: number): number {
  if (v <= 0) return 1
  const p = 10 ** Math.floor(Math.log10(v))
  for (const m of [1, 2, 5, 10]) if (v <= m * p) return m * p
  return 10 * p
}

/** 그리고 세로 눈금 위끝 값을 돌려준다(글자는 SVG 밖에서 — 가로세로 비가 늘어나도 글자가 찌그러지지 않게) */
export function drawChart(svg: SVGSVGElement, series: readonly Series[], now: number, windowMs: number): number {
  svg.setAttribute('viewBox', `0 0 ${W} ${H}`)
  svg.setAttribute('preserveAspectRatio', 'none')
  const from = now - windowMs
  let max = 0
  for (const s of series) for (const p of s.values) if (p.v !== null && p.t >= from) max = Math.max(max, p.v)
  const top = niceMax(max)
  const x = (t: number): number => ((t - from) / windowMs) * W
  const y = (v: number): number => H - (v / top) * (H - PAD_TOP)

  const kids: SVGElement[] = []
  const grid = document.createElementNS(NS, 'line')
  grid.setAttribute('x1', '0'); grid.setAttribute('x2', String(W))
  grid.setAttribute('y1', String(PAD_TOP)); grid.setAttribute('y2', String(PAD_TOP))
  grid.setAttribute('class', 'grid')
  kids.push(grid)
  const base = document.createElementNS(NS, 'line')
  base.setAttribute('x1', '0'); base.setAttribute('x2', String(W))
  base.setAttribute('y1', String(H - 0.5)); base.setAttribute('y2', String(H - 0.5))
  base.setAttribute('class', 'grid')
  kids.push(base)

  for (const s of series) {
    let d = ''
    let pen = false
    for (const p of s.values) {
      if (p.t < from) continue
      if (p.v === null) { pen = false; continue }
      d += `${pen ? 'L' : 'M'}${x(p.t).toFixed(1)},${y(p.v).toFixed(1)}`
      pen = true
    }
    const path = document.createElementNS(NS, 'path')
    path.setAttribute('d', d)
    path.setAttribute('class', `line ${s.cls}`)
    path.setAttribute('vector-effect', 'non-scaling-stroke')
    kids.push(path)
  }
  svg.replaceChildren(...kids)
  return top
}

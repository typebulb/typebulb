import { clock, formatTokens as tokens, percent, sizeText } from '../format.js'
import { caretHtml } from './icons.js'
import { barWord, current, widthSteps, type Activity, type AgentFact, type CpuFacts, type MachineFacts, type MemoryFacts, type Projection, type ProjectedBar, type RemoteFacts } from '../plan.js'

// The schedule's chart (TB-Agent-Schedule.md), drawn as HTML so the truth can be laid over the plan:
// each bar where it is now projected, over a ghost of where it was planned; under the bars, the load
// (agents running, CPU, memory), and the long commands; and the now and
// ETA lines across both. Positions are percentages, so it fills any width.

const MIN = 60_000
const STEPS = [5, 10, 15, 30, 60, 120, 180, 240, 360, 720, 1440].map(m => m * MIN)
// An agent with no command this long folds away.
// Gauges of the session and machine, then the runs that start and end.
const LOAD = 'Load'
const COMMANDS = 'Commands'
const FLAG_ROW = 1.4         // rem: one line of the axis, as styles.css sets it
const AXIS_ROWS = 2          // the times and the context under the flags

// `box`: when a running agent's time box runs out, were it to work without a break (the box counts active time).
interface Row { label: string; section: string; start: number; end: number; ghost?: [number, number]; box?: number; cls: string; tip: string; milestone?: boolean; agent?: string }
// A label led by its figure, in a fixed-width column so the figures line up down the chart; the name is markup.
const numLabel = (num: string, nameHtml: string, tip: string, cls = '') => `<span class="gantt-num${cls}" title="${esc(tip)}">${esc(num)}</span>${nameHtml}`
// A load figure's level, the same bands the legend gives: yellow past 70%, red past 90%.
const level = (v: number) => v >= 0.9 ? ' lvl-err' : v >= 0.7 ? ' lvl-warn' : ''

const esc = (s: string) => s.replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]!)
// Three looks, no more: done, running, waiting. A late bar shows as drawn past its planned outline, and a
// check has its own lane, so neither needs a colour; a bar's tip and `typebulb status` give the rest.
const look = (s: ProjectedBar['state']) => s === 'done' || s === 'stopped' ? 'v-done' : s === 'running' || s === 'failing' ? 'v-run' : 'v-wait'
const span = (a: number, b: number) => `${clock(a)} to ${clock(b)}`
const boxEnd = (a: AgentFact | undefined) => a?.boxMs !== undefined && a.started !== undefined && (a.state === 'running' || a.state === 'failing') ? a.started + a.boxMs : undefined
const todoLine = (a: AgentFact | undefined) => a?.todos ? `todos ${a.todos.done} of ${a.todos.total}` : ''

/** What the chart lays under the plan: `points` are the orchestrator's measured context, for the axis's
 *  token row. */
export interface ChartFacts { activity?: Activity[]; points?: { at: number; tokens: number }[]; machine?: MachineFacts; memory?: MemoryFacts; cpu?: CpuFacts; machines?: RemoteFacts[] }
/** What the reader opened: the finished agents' commands, and the gauges listing what holds them
 *  (`cpu`, `memory` for this machine, `cpu:<name>` for a remote one). */
export interface ChartOpen { earlier?: boolean; expanded?: string[] }

/** The projected plan and what runs under it as one chart; '' for a plan with no bars. `open`: what the reader
 *  unfolded (the finished agents' commands; a gauge's list of what holds it). */
export function scheduleChart(p: Projection, { activity = [], points = [], machine, memory, cpu, machines }: ChartFacts = {}, open: ChartOpen = {}): string {
  const rows: Row[] = p.bars.map(b => {
    const moved = !b.milestone && (Math.abs(b.pStart - b.start) > MIN || Math.abs(b.pEnd - b.end) > MIN)
    const tip = [b.title, b.agent ? `agent "${b.agent.name}"` : '', barWord(b),
      b.milestone ? clock(b.pStart) : `planned ${span(b.start, b.end)}`, moved ? `now ${span(b.pStart, b.pEnd)}` : '',
      todoLine(b.agent), b.tokensAtEnd !== undefined ? `context about ${tokens(b.tokensAtEnd)} at its end` : ''].filter(Boolean).join('\n')
    return { label: b.title, section: b.section, start: b.pStart, end: b.pEnd, ghost: moved ? [b.start, b.end] : undefined,
      box: boxEnd(b.agent), cls: look(b.state), tip, milestone: b.milestone, agent: b.agent?.id }
  })
  // Agents no bar names are drawn too, from their start: on the chart, not only in a "plan stale" line.
  rows.push(...p.unplanned.map(a => ({ label: a.name, section: 'Unplanned', start: a.started ?? p.now, end: p.now, box: boxEnd(a), cls: 'v-run', agent: a.id,
    tip: [a.name, 'running; no bar names it', todoLine(a)].filter(Boolean).join('\n') })))
  if (!rows.length) return ''
  return chart({ rows, activity, agents: p.agents, now: p.now, context: contextAt(p, points), eta: p.eta, machine, memory, cpu, machines, open })
}

// The context at a time: measured up to now (the last response before it), projected after it, where
// it steps up at each remaining bar's end by that bar's cost. Context grows as reports are read and
// tasks land, not as minutes pass, so the projection is steps, never a slope.
function contextAt(p: Projection, points: { at: number; tokens: number }[]): (t: number) => string {
  const projected = p.context?.needed !== undefined
  const steps = p.bars.filter(b => b.tokensAtEnd !== undefined).map(b => [b.pEnd, b.tokensAtEnd!] as const)
  return t => {
    if (t <= p.now) {
      let last: number | undefined
      for (const pt of points) if (pt.at <= t) last = pt.tokens
      return last === undefined ? '' : tokens(last)
    }
    if (!projected) return ''
    let v = p.context!.used
    for (const [end, at] of steps) if (end <= t) v = Math.max(v, at)
    return `~${tokens(v)}`
  }
}

interface ChartInput { rows: Row[]; activity: Activity[]; agents: AgentFact[]; now: number; context: (t: number) => string; eta?: number; machine?: MachineFacts; memory?: MemoryFacts; cpu?: CpuFacts; machines?: RemoteFacts[]; open: ChartOpen }

function chart({ rows, activity, agents, now, context, eta, machine, memory, cpu, machines, open }: ChartInput): string {
  let lo = Math.min(now, ...rows.map(r => Math.min(r.start, r.ghost?.[0] ?? Infinity)))
  let hi = Math.max(now, ...rows.map(r => Math.max(r.end, r.ghost?.[1] ?? -Infinity, r.box ?? -Infinity)))
  if (hi - lo < 30 * MIN) hi = lo + 30 * MIN
  const pad = (hi - lo) * 0.02
  lo -= pad; hi += pad
  const pct = (t: number) => `${((t - lo) / (hi - lo) * 100).toFixed(2)}%`
  const width = (a: number, b: number) => `${Math.max(0.4, (b - a) / (hi - lo) * 100).toFixed(2)}%`
  // Ticks on round local times.
  const step = STEPS.find(s => (hi - lo) / s <= 8) ?? STEPS.at(-1)!
  const offset = new Date(lo).getTimezoneOffset() * MIN
  const ticks: number[] = []
  for (let t = Math.ceil((lo - offset) / step) * step + offset; t <= hi; t += step) ticks.push(t)
  // The now and ETA lines: a flag on the axis, a mark down the body.
  const lines: [string, number, string][] = [['now', now, 'now']]
  if (eta !== undefined) lines.push(['eta', eta, `ETA ${clock(eta)}`])
  const flags = lines.map(([c, t, l]) => `<span class="gantt-flag ${c}" style="left:${pct(t)}">${l}</span>`).join('')
  const axis = ticks.map((t, i) => `<span class="gantt-tick" data-i="${i}" style="left:${pct(t)}">${clock(t)}</span>`
    + (s => s ? `<span class="gantt-tok${s.startsWith('~') ? ' proj' : ''}" data-i="${i}" style="left:${pct(t)}">${s}</span>` : '')(context(t))).join('')
  const marks = [...ticks.map((t, i) => `<div class="gantt-grid" data-i="${i}" style="left:${pct(t)}"></div>`),
    ...lines.map(([c, t]) => `<div class="gantt-mark ${c}" style="left:${pct(t)}"></div>`)].join('')

  let section: string | undefined
  const head = (s: string) => { if (s === section) return ''; section = s; return s ? `<div class="gantt-sec">${esc(s)}</div>` : '' }
  const rowsHtml = (list: Row[]) => list.map(r => {
    const ghost = r.ghost ? `<div class="gantt-ghost" style="left:${pct(r.ghost[0])};width:${width(r.ghost[0], r.ghost[1])}"></div>` : ''
    const bar = r.milestone ? `<div class="gantt-ms ${r.cls}" style="left:${pct(r.start)}" data-tip="${esc(r.tip)}"></div>`
      : `<div class="gantt-bar ${r.cls}" style="left:${pct(r.start)};width:${width(r.start, r.end)}" data-tip="${esc(r.tip)}"></div>`
    const box = r.box !== undefined ? `<div class="gantt-box" style="left:${pct(r.box)}" data-tip="Time box ends about ${clock(r.box)}, if it works without a break"></div>` : ''
    return head(r.section) + `<div class="gantt-row${r.agent ? ' has-agent' : ''}"${r.agent ? ` data-agent="${esc(r.agent)}"` : ''}>`
      + `<div class="gantt-label" title="${esc(r.label)}">${esc(r.label)}</div><div class="gantt-track">${ghost}${bar}${box}</div></div>`
  }).join('')
  // The width lane: how many agents ran, from the first one's start to now, an empty stretch shaded, so an
  // idle gap or a long tail of one agent is plain. Facts only; whether it's enough is the project's to say.
  const first = Math.min(Infinity, ...agents.map(a => a.started ?? Infinity))
  const steps = first < now ? widthSteps(agents, Math.max(lo, first), now) : []
  const peak = Math.max(1, ...steps.map(s => s[2]))
  // A gauge: its figure and name, then its stretches across the track.
  const gauge = (num: string, name: string, tip: string, parts: string[], cls = '', attrs = '') => parts.length
    ? `<div class="gantt-row"${attrs}><div class="gantt-label">${numLabel(num, name, tip, cls)}</div><div class="gantt-track gantt-width-track"><div class="gantt-width-area">${parts.join('')}</div></div></div>` : ''
  // A gauge's figure is the value now; the bars show the history, and the figure's tip gives the peak.
  const widthRow = gauge(String(steps.at(-1)?.[2] ?? 0), 'Agents running', `peak ${peak}`, steps.map(([a, b, n]) => `<div class="gantt-width${n ? '' : ' idle'}" style="left:${pct(a)};width:${width(a, b)};height:${n ? Math.round(n / peak * 100) : 100}%"`
    + ` data-tip="${n} agent${n === 1 ? '' : 's'} running, ${clock(a)} to ${clock(b)}"></div>`))
  // A machine's CPU and Memory gauges over its samples, each opening on a click into what holds it at the latest
  // listing; `key` tells a remote machine's clicks from this one's, which are bare. `off`: a remote down or
  // unreadable now, whose figure says so; its off spans are drawn hatched, apart from a gap no mirror sampled.
  const sub = (num: string, name: string, tip: string) => `<div class="gantt-row gantt-sub"><div class="gantt-label">${numLabel(num, esc(name), tip)}</div><div class="gantt-track"></div></div>`
  const named = (h: { label: string; n: number }) => `${h.label}${h.n > 1 ? ` ×${h.n}` : ''}`
  const gaugesOf = (m: MachineFacts | undefined, memory: MemoryFacts | undefined, cpu: CpuFacts | undefined, key = '', off?: { word: string; tip: string }) => {
    const ss = m?.samples ?? [], up = ss.filter(s => !s.off)
    const gb = (share: number) => Math.round(share * (m?.memTotal ?? 0) / 2 ** 30)
    const offParts = ss.filter(s => s.off).map(s => [Math.max(s.at, lo), Math.min(s.to, now), s] as const).filter(([a, b]) => b > a)
      .map(([a, b, s]) => `<div class="gantt-load-off${s.off === 'unknown' ? ' unknown' : ''}" style="left:${pct(a)};width:${((b - a) / (hi - lo) * 100).toFixed(3)}%"`
        + ` data-tip="${esc(`${s.off === 'down' ? 'Down' : 'Unreadable'}${s.reason ? `: ${s.reason}` : ''}, ${span(a, b)}`)}"></div>`)
    // A gauge over samples: its figure now (unknown once no mirror has sampled for a minute), its peak in the tip.
    // Each stretch reaches a pixel into the next: stretches meeting at a fraction of a pixel left a hairline
    // between them, read as gaps. A real gap, minutes with no mirror, is still drawn.
    const load = (name: string, of: (s: MachineFacts['samples'][number]) => number, say: (s: MachineFacts['samples'][number]) => string, short: (v: number) => string, attrs = '', now$?: number) => {
      const segs = up.map(s => [Math.max(s.at, lo), Math.min(s.to, now), of(s), s] as const).filter(([a, b]) => b > a)
      // The figure is now: the value the opened list explains when there is one, else the latest sample while current.
      const last = segs.at(-1), known = !off && (now$ !== undefined || !!last && current(last[1], now)), v$ = now$ ?? last?.[2] ?? 0
      return gauge(off?.word ?? (known ? short(v$) : '–'), name, off?.tip ?? `peak ${short(Math.max(0, ...segs.map(s => s[2])))}`,
        [...segs.map(([a, b, v, s]) => `<div class="gantt-load" style="left:${pct(a)};width:calc(${((b - a) / (hi - lo) * 100).toFixed(3)}% + 1px);clip-path:inset(${100 - Math.round(v * 100)}% 0 0 0)"`
          + ` data-tip="${esc(say(s))}, ${clock(a)} to ${clock(b)}"></div>`), ...offParts], off?.word === 'down' ? ' lvl-err' : known ? level(v$) : '', attrs)
    }
    const k = (g: string) => key ? `${g}:${key}` : g
    const isOpen = (g: string) => !!open.expanded?.includes(k(g))
    const opener = (name: string, facts: unknown, on: boolean) => facts ? `${name}${caretHtml(on)}` : name
    const cpuTip = cpu ? `${clock(cpu.from)} to ${clock(cpu.at)}, of ${percent(cpu.busy)} in use` : ''
    const cpuRows = cpu && isOpen('cpu') ? [...cpu.holders.map(h => sub(percent(h.share), named(h), cpuTip)), sub(percent(cpu.rest), 'everything else', cpuTip),
      sub(percent(cpu.brief), 'too brief to name', `${cpuTip}: processes started and gone within it`)].join('') : ''
    const memTip = memory ? `at ${clock(memory.at)}, of ${sizeText(memory.usedMb)} in use` : ''
    const memRest = memory ? Math.max(0, memory.usedMb - memory.holders.reduce((n, h) => n + h.mb, 0)) : 0
    const memRows = memory && isOpen('memory') ? [...memory.holders.map(h => sub(sizeText(h.mb), named(h), memTip)), sub(sizeText(memRest), 'everything else', memTip)].join('') : ''
    const memShare = memory && m?.memTotal ? memory.usedMb * 2 ** 20 / m.memTotal : undefined
    return load(opener('CPU', cpu, isOpen('cpu')), s => s.cpu, s => `CPU ${percent(s.cpu)}`, percent, cpu ? ` data-expand="${k('cpu')}"` : '', cpu?.busy) + cpuRows
      + load(opener('Memory', memory, isOpen('memory')), s => s.mem, s => `Memory ${gb(s.mem)} of ${gb(1)} GB`, v => `${gb(v)}/${gb(1)} GB`, memory ? ` data-expand="${k('memory')}"` : '', memShare) + memRows
  }
  // Each machine under its name, this one first, once a project names others; agents run on this one only.
  // An idle remote beside a busy machine is a cue: its note in the warning colour, its gauges dimmed.
  const machineHead = (name: string, note = '', cue = '') => `<div class="gantt-row gantt-machine"><div class="gantt-label"${cue ? ` title="${esc(cue)}"` : ''}>${esc(name)}${note ? `<span class="gantt-sec-note${cue ? ' cue' : ''}"> · ${esc(note)}</span>` : ''}</div><div class="gantt-track"></div></div>`
  const local = gaugesOf(machine, memory, cpu)
  const gauges = widthRow + (machines?.length ? machineHead('this machine') + local + machines.map(m => {
    const off = m.state === 'down' ? { word: 'down', tip: `${m.reason ?? ''}${m.since !== undefined ? `, since ${clock(m.since)}` : ''}` } : m.state === 'unknown' ? { word: '–', tip: m.reason ?? '' } : undefined
    const idle = m.idle && `idle since ${clock(m.idle.since)} while this machine averaged ${percent(m.idle.localAvg)}`
    const head = machineHead(m.name, m.state === 'down' && m.since !== undefined ? `down since ${clock(m.since)}` : m.state === 'unknown' ? m.reason ?? '' : idle || '',
      idle ? `Up, CPU under 10% since ${clock(m.idle!.since)}, while this machine averaged ${percent(m.idle!.localAvg)} over the last 10 min` : '')
    const rows = gaugesOf(m, m.memory, m.cpu, m.name, off)
    return head + (idle ? `<div class="gantt-idle">${rows}</div>` : rows)
  }).join('') : local)
  const fold = (n: number) => n ? `<div class="gantt-row gantt-fold" data-fold><div class="gantt-label">${caretHtml(!!open.earlier)}${n} finished</div><div class="gantt-track"></div></div>` : ''
  // Each agent's commands as its busy stretches: the orchestrator, then the agents running or holding a command open,
  // newest run first; the finished fold under one line below them, newest first too.
  const actRow = (a: Activity) => `<div class="gantt-row${a.agent ? ' has-agent' : ''}"${a.agent ? ` data-agent="${esc(a.agent)}"` : ''}><div class="gantt-label" title="${esc(a.who)}">${esc(a.who)}</div><div class="gantt-track">`
    + a.spans.filter(s => s.end >= lo).map(s => `<div class="gantt-bar ${s.open ? 'v-run' : 'v-done'}" style="left:${pct(Math.max(s.at, lo))};width:${width(Math.max(s.at, lo), s.end)}"`
      + ` data-tip="${esc(`${a.who}: ${s.n} command${s.n === 1 ? '' : 's'}, ${span(s.at, s.end)}${s.open ? ', running' : ''}\nlatest: ${s.last}`)}"></div>`
      ).join('') + '</div></div>'
  const factOf = new Map(agents.map(a => [a.id, a]))
  const startOf = (a: Activity) => factOf.get(a.agent ?? '')?.started ?? a.spans[0]!.at
  const acts = activity.filter(a => a.spans.some(s => s.end >= lo)).sort((x, y) => Number(!!x.agent) - Number(!!y.agent) || startOf(y) - startOf(x))
  const running = (a: Activity) => !a.agent || a.spans.some(s => s.open) || ['running', 'failing'].includes(factOf.get(a.agent)?.state ?? '')
  const finished = acts.filter(a => !running(a))
  const commands = acts.length ? head(COMMANDS) + acts.filter(running).map(actRow).join('') + fold(finished.length) + (open.earlier ? finished.map(actRow).join('') : '') : ''
  const planned = rowsHtml(rows)
  const body = planned + (gauges && head(LOAD) + gauges) + commands
  return `<div class="gantt"><div class="gantt-head"><div class="gantt-axis-names"><span>time</span><span>context</span></div>`
    + `<div class="gantt-axis"><div class="gantt-flags">${flags}</div>${axis}</div></div>`
    + `<div class="gantt-body">${body}<div class="gantt-marks">${marks}</div></div></div>`
}

// After mounting, when label widths are known. Ticks are spaced by time alone, so on a narrow chart their
// labels collide: keep every second, third, … tick (its grid line and context value with it) until none do.
// Then the flags (now, ETA): one that would run past an edge hangs on the inner side of its line,
// and each takes the first row where it overlaps nothing, the axis growing a row for each one it adds.
// Every style is reset first, so a resize can run it again.
export function layoutAxis(root: Element) {
  const axis = root.querySelector<HTMLElement>('.gantt-axis')
  if (!axis) return
  const ticks = [...axis.querySelectorAll<HTMLElement>('.gantt-tick')]
  const show = (i: number, on: boolean) => root.querySelectorAll<HTMLElement>(`[data-i="${i}"]`).forEach(e => { e.style.display = on ? '' : 'none' })
  ticks.forEach((_, i) => show(i, true))
  const rects = ticks.map(t => t.getBoundingClientRect())
  const fits = (k: number) => { let end = -Infinity; for (let i = 0; i < rects.length; i += k) { if (rects[i]!.left < end + 8) return false; end = rects[i]!.right } return true }
  let every = 1
  while (every < ticks.length && !fits(every)) every++
  ticks.forEach((_, i) => show(i, i % every === 0))
  const box = axis.getBoundingClientRect()
  const flags = [...axis.querySelectorAll<HTMLElement>('.gantt-flag')]
  for (const f of flags) { f.style.transform = ''; f.style.top = '' }
  for (const f of flags) {
    const r = f.getBoundingClientRect()
    if (r.right > box.right) f.style.transform = 'translateX(-100%)'
    else if (r.left < box.left) f.style.transform = 'none'
  }
  const ends: number[] = []
  for (const f of flags.sort((a, b) => a.getBoundingClientRect().left - b.getBoundingClientRect().left)) {
    const r = f.getBoundingClientRect()
    let row = ends.findIndex(end => r.left >= end + 8)
    if (row < 0) row = ends.push(0) - 1
    ends[row] = r.right
    f.style.top = `${row * FLAG_ROW}rem`
  }
  axis.style.height = `${AXIS_ROWS * FLAG_ROW + Math.max(1, ends.length) * FLAG_ROW}rem`
}

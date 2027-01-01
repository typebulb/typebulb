import { execFile } from 'child_process'
import { realpathSync } from 'fs'
import { cpus, freemem, totalmem } from 'os'
import { clock, sizeText } from '../format.js'
import { current, type CpuFacts, type HeldGroup, type MemoryFacts } from '../plan.js'
import { loadMeter } from './machine.js'
import { errorMessage } from './context.js'
import { plural } from './text.js'

// The project's processes by memory, for `typebulb status`, babysit and one line of the schedule
// (TB-Agent-Schedule.md), grouped by what they run. Memory only: a runner's CPU comes in bursts from processes
// that live seconds, which no sampling reads truly. A process is the project's when its command line names the
// project's folder or an ancestor's does, which catches what a runner starts by a relative path (vitest's
// workers, a test's browser).

const EVERY_MS = 15_000
// Heavy, for status and babysit: a group past this together.
const HEAVY_MB = 500
// Held, for the schedule's line: memory a run has left this large is worth the owner's eye.
const HELD_MB = 2048
// ps dates a process from its elapsed time, which wobbles by a second between samples.
const SAME_START_MS = 5_000

export interface Proc { pid: number; ppid: number; name: string; start: number; mb: number; cpuMs: number; cmd: string }
/** The project's processes running one thing: how many, their memory together, the oldest one's start,
 *  and one of their command lines. */
export interface Group { root: string; label: string; n: number; mb: number; start: number; cmd: string }

const run = (file: string, args: string[]) => new Promise<string>(resolve =>
  execFile(file, args, { windowsHide: true, maxBuffer: 64 << 20, timeout: 20_000 }, (err, out) => resolve(err ? '' : out)))

const PS = "Get-CimInstance Win32_Process | ForEach-Object { [pscustomobject]@{ p = $_.ProcessId; q = $_.ParentProcessId; n = $_.Name; "
  + "s = [long]($_.CreationDate.ToUniversalTime() - [datetime]'1970-01-01').TotalMilliseconds; m = [long]$_.WorkingSetSize; "
  + "c = [long]($_.UserModeTime + $_.KernelModeTime); a = $_.CommandLine } } | ConvertTo-Json -Compress"

// ps's [dd-][hh:]mm:ss[.ss], in ms.
export const clockMs = (s: string) => {
  const [d, rest] = s.includes('-') ? s.split('-') : ['0', s]
  return (Number(d) * 86_400 + rest!.split(':').reduce((n, p) => n * 60 + Number(p), 0)) * 1000
}

/** The rows of `Get-CimInstance Win32_Process` as PS (above) shapes them, here or on a remote machine. */
export type CimRow = { p: number; q: number; n: string; s: number; m: number; c: number; a?: string | null }
export const procsFromCim = (rows: CimRow[]): Proc[] =>
  rows.map(r => ({ pid: r.p, ppid: r.q, name: r.n, start: r.s, mb: r.m / 2 ** 20, cpuMs: r.c / 10_000, cmd: r.a ?? '' }))
/** `ps`'s `pid ppid rss time etime command` lines; the program's name is the command's first word. */
export const procsFromPs = (text: string, now: number): Proc[] => text.split('\n').flatMap(l => {
  const m = /^\s*(\d+)\s+(\d+)\s+(\d+)\s+(\S+)\s+(\S+)\s+(.+)$/.exec(l)
  return m ? [{ pid: Number(m[1]), ppid: Number(m[2]), name: m[6]!.split(/\s/)[0]!.split('/').pop()!, start: now - clockMs(m[5]!), mb: Number(m[3]) / 1024, cpuMs: clockMs(m[4]!), cmd: m[6]! }] : []
})

/** Every process: its name, its parent, when it started, its memory, and the CPU time it has used. */
export async function listProcesses(): Promise<Proc[]> {
  if (process.platform === 'win32') {
    let rows: CimRow[] = []
    try { const j = JSON.parse(await run('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', PS]) || '[]'); rows = Array.isArray(j) ? j : [j] } catch {}
    return procsFromCim(rows)
  }
  return procsFromPs(await run('ps', ['-axww', '-o', 'pid=,ppid=,rss=,time=,etime=,command=']), Date.now())
}

const norm = (s: string) => s.replace(/\\/g, '/').toLowerCase().replace(/\/$/, '')
// Typebulb's own processes (a mirror, a babysit, a bulb) run its program, which in the typebulb repo lies
// in the project. Its real path: npx starts it through a link.
const program = (() => { try { return norm(realpathSync(process.argv[1] ?? '')) } catch { return '' } })()
const ours = (p: Proc) => p.pid === process.pid || !!program && norm(p.cmd).includes(program)
/** Whether a command line names the project's folder, or a path inside it (not a sibling sharing its prefix). */
export function inProject(root: string, cmd: string): boolean {
  const r = norm(root), c = norm(cmd)
  for (let i = c.indexOf(r); i >= 0; i = c.indexOf(r, i + 1)) if (!/[\w.-]/.test(c[i + r.length] ?? '')) return true
  return false
}

/** What a process runs: its script's name under the nearest folder whose name has no digit (a run's own
 *  folder, `engine-hosts/2176-mx2xoec5/2`, would split one kind of process into many), else the package
 *  it runs, else the program. */
export function processLabel(cmd: string): string {
  const toks = (cmd.match(/"[^"]*"|\S+/g) ?? []).map(t => t.replace(/^"|"$/g, '').replace(/\\/g, '/'))
  const files = toks.slice(1).filter(t => !t.startsWith('-') && /\.(m?js|cjs|m?ts)$/i.test(t))
  const own = files.find(f => !/(^|\/)node_modules\//.test(f))
  if (own) {
    const parts = own.split('/'), name = parts.pop()!, dir = parts.reverse().find(s => s && !/\d/.test(s) && !s.endsWith(':'))
    return dir ? `${dir}/${name}` : name
  }
  const pkg = files.map(f => /(?:^|\/)node_modules\/((?:@[^/]+\/)?[^/]+)/.exec(f)?.[1]).find(Boolean)
  return pkg ?? toks[0]?.split('/').pop() ?? cmd.slice(0, 40)
}

/** Each process that is one of `roots`', with that root: its command line names it, or an ancestor's does.
 *  Typebulb's own processes and what they start are no project's. */
export function projectProcesses(procs: Proc[], roots: string[]): Map<Proc, string> {
  const byPid = new Map(procs.map(p => [p.pid, p]))
  const memo = new Map<number, string | null>()
  const rootOf = (p: Proc): string | null => {
    if (memo.has(p.pid)) return memo.get(p.pid)!
    memo.set(p.pid, null)   // a cycle reads as none
    const parent = byPid.get(p.ppid)
    // A parent started after its child holds a reused pid: it is not the parent.
    const r = ours(p) ? null : roots.find(x => inProject(x, p.cmd)) ?? (parent && parent.start <= p.start + SAME_START_MS ? rootOf(parent) : null)
    memo.set(p.pid, r)
    return r
  }
  const out = new Map<Proc, string>()
  for (const p of procs) { const r = rootOf(p); if (r) out.set(p, r) }
  return out
}

/** The project's processes grouped by root and what they run. */
export function groupProcesses(procs: Proc[], roots: string[]): Group[] {
  const out = new Map<string, Group>()
  for (const [p, root] of projectProcesses(procs, roots)) {
    const label = processLabel(p.cmd), key = `${root}\0${label}`
    const g = out.get(key) ?? { root, label, n: 0, mb: 0, start: p.start, cmd: p.cmd }
    out.set(key, { ...g, n: g.n + 1, mb: g.mb + p.mb, start: Math.min(g.start, p.start) })
  }
  return [...out.values()]
}

const isHeavy = (g: Group) => g.mb >= HEAVY_MB

/** One listing of a machine's processes, the memory in use when it was taken (MB), and the CPU over the span
 *  since the listing before: each process's share, and the machine meter's over the same span. */
export interface Listing { at: number; procs: Proc[]; usedMb: number; cpu?: { from: number; busy: number; share: Map<Proc, number> } }

/** A listing taken at `at`, its CPU shares read against `prev` with the meter's `busy` over the span between. */
export function listingOf(procs: Proc[], at: number, usedMb: number, cores: number, prev?: Listing, busy?: number): Listing {
  if (!prev || busy === undefined) return { at, procs, usedMb }
  const before = new Map(prev.procs.map(p => [p.pid, p]))
  const wall = (at - prev.at) * cores, from = prev.at, share = new Map<Proc, number>()
  for (const p of procs) {
    if (p.name === 'System Idle Process') continue
    // CPU in the span: since the last listing, or all of it for a process started within the span.
    const q = before.get(p.pid), ms = q && Math.abs(q.start - p.start) < SAME_START_MS ? p.cpuMs - q.cpuMs : p.start >= from - SAME_START_MS ? p.cpuMs : 0
    if (ms > 0 && wall > 0) share.set(p, ms / wall)
  }
  return { at, procs, usedMb, cpu: { from, busy, share } }
}

const roots = new Set<string>()
// The latest listing of this machine, with its project groups.
let latest: (Listing & { groups: Group[] }) | undefined
let meter: ReturnType<typeof loadMeter> | undefined
let busy = false
let timer: ReturnType<typeof setInterval> | undefined

async function sample() {
  if (busy) return
  busy = true
  try {
    const procs = await listProcesses()
    if (!procs.length) return
    const l = listingOf(procs, Date.now(), (totalmem() - freemem()) / 2 ** 20, cpus().length, latest, meter?.().cpu)
    latest = { ...l, groups: groupProcesses(procs, [...roots]) }
  } catch (err) { console.error('[processes] sample failed:', errorMessage(err)) } finally { busy = false }
}

/** Sample the project's processes every EVERY_MS while this mirror runs. */
export function watchProjectProcesses(root: string) {
  roots.add(root)
  if (timer) return
  meter = loadMeter()
  void sample()
  timer = setInterval(() => void sample(), EVERY_MS)
  timer.unref()
}

/** The project's groups holding past HELD_MB at the latest sample, heaviest first; none while no sample is current. */
export function heldProcesses(root: string): HeldGroup[] {
  if (!latest || !current(latest.at, Date.now())) return []
  return latest.groups.filter(g => norm(g.root) === norm(root) && g.mb >= HELD_MB).sort((x, y) => y.mb - x.mb)
    .map(g => ({ label: g.label, n: g.n, mb: Math.round(g.mb) }))
}

/** What held the machine's memory at the latest sample: the biggest holders, the project's processes by what
 *  they run and every other program by name, with the memory in use then, so the rest can be named. */
export function memoryFacts(root: string, most = 6): MemoryFacts | undefined {
  return latest && current(latest.at, Date.now()) ? memoryOf(latest, root, most) : undefined
}

/** What used the machine's CPU over the latest sample's span: the busiest, the project's processes by what they
 *  run and every other program by name, the rest seen, and what no listing saw (a process started and gone
 *  within the span), so the rows add up to the meter's figure for the same span. */
export function cpuFacts(root: string, most = 6): CpuFacts | undefined {
  return latest && current(latest.at, Date.now()) ? cpuOf(latest, root, most) : undefined
}

// A holder's name: the project's processes by what they run, every other program by its name. With no `root`
// (a remote machine, whose project folder is not known here) every process is named by its program.
function namer(l: Listing, root?: string) {
  const mine = root ? projectProcesses(l.procs, [root]) : new Map<Proc, string>()
  const project = root?.replace(/[\\/]+$/, '').split(/[\\/]/).pop()
  return (p: Proc) => ({ label: mine.has(p) ? `${project}: ${processLabel(p.cmd)}` : p.name, project: mine.has(p) })
}

export function memoryOf(l: Listing, root?: string, most = 6): MemoryFacts {
  const name = namer(l, root), by = new Map<string, MemoryFacts['holders'][number]>()
  for (const p of l.procs) {
    const { label, project } = name(p), h = by.get(label) ?? { label, n: 0, mb: 0, project }
    by.set(label, { ...h, n: h.n + 1, mb: h.mb + p.mb })
  }
  const holders = [...by.values()].sort((x, y) => y.mb - x.mb).slice(0, most).map(h => ({ ...h, mb: Math.round(h.mb) }))
  return { at: l.at, usedMb: Math.round(l.usedMb), holders }
}

export function cpuOf(l: Listing, root?: string, most = 6): CpuFacts | undefined {
  const c = l.cpu
  if (!c) return undefined
  const name = namer(l, root), by = new Map<string, CpuFacts['holders'][number]>()
  for (const [p, s] of c.share) {
    const { label, project } = name(p), h = by.get(label) ?? { label, n: 0, share: 0, project }
    by.set(label, { ...h, n: h.n + 1, share: h.share + s })
  }
  const all = [...by.values()].sort((x, y) => y.share - x.share), seen = all.reduce((n, h) => n + h.share, 0)
  const holders = all.slice(0, most), shown = holders.reduce((n, h) => n + h.share, 0)
  return { from: c.from, at: l.at, busy: c.busy, holders, rest: seen - shown, brief: Math.max(0, c.busy - seen) }
}

/** The project's heavy groups running now, read live, heaviest first. */
export async function heavyProcesses(root: string): Promise<Group[]> {
  return groupProcesses(await listProcesses(), [root]).filter(isHeavy).sort((x, y) => y.mb - x.mb)
}

/** Heavy groups as one clause: how many processes, their memory together, and the heaviest named. */
export function heavyText(heavy: Group[], most = 4): string {
  return `${plural(heavy.reduce((n, g) => n + g.n, 0), 'process', 'processes')}, ${sizeText(heavy.reduce((n, g) => n + g.mb, 0))}: `
    + [...heavy.slice(0, most).map(g => `${g.label}${g.n > 1 ? ` ×${g.n}` : ''} ${sizeText(g.mb)}`), ...heavy.length > most ? [`${heavy.length - most} more`] : []].join(', ')
}

/** The project's heavy processes running now, as `typebulb status` states them: '' when none. */
export async function processLine(root: string): Promise<string> {
  const heavy = await heavyProcesses(root)
  if (!heavy.length) return ''
  return `Processes: heavy running in ${root}, oldest since ${clock(Math.min(...heavy.map(g => g.start)))}: ${heavyText(heavy)}.`
}

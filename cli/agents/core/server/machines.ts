import { spawn, type ChildProcess } from 'child_process'
import { existsSync } from 'fs'
import { join } from 'path'
import { createInterface } from 'readline'
import { clock, percent as pct } from '../format.js'
import { localSamples, peakSpan } from './machine.js'
import { current, type RemoteFacts } from '../plan.js'
import { windowFile } from './history.js'
import { clockMs, cpuOf, listingOf, memoryOf, procsFromCim, type CimRow, type Listing, type Proc } from './processes.js'

// The other machines a project's work runs on (TB-Agent-Machines.md): SSH aliases named in TB_MACHINES, each read
// over one standing ssh session the mirror holds. The remote runs a loop of reads in its own shell and prints raw
// counters; the figures are computed here by this machine's code. Babysit and status read the files, never ssh.

const TICK_S = 5             // the remote's loop: counters every tick, the listing every LIST_TICKS
const LIST_TICKS = 3
const LOAD_MS = 10_000       // a sample's span, as machine.ts samples
const WINDOW_MS = 12 * 60 * 60_000
const SILENT_MS = 60_000     // a session with no line this long is dead
const GRACE_MS = 2000        // after ssh exits, how long a leftover holder of its pipes may keep them
const BACKOFF_MS = [10_000, 20_000, 40_000, 80_000, 120_000]
const LIFE_S = 3600          // the remote's loop ends after an hour, so an orphaned one can't outlive it
const DOWN_WAKE_MS = 60_000
const SAME_MS = LOAD_MS / 2
const MAX_POINTS = 400
// A remote idle while this machine works hard (TB-Agent-Machines.md): a cue, never a wake.
const IDLE_CPU = 0.1
const HOT_CPU = 0.7
const IDLE_SPAN_MS = 10 * 60_000

/** A sample (`cpu`, `mem` as shares), or a span the machine was down or unreadable, with why and since when. */
export interface Row { at: number; to: number; cpu?: number; mem?: number; memTotalMb?: number; off?: 'down' | 'unknown'; reason?: string; since?: number }

/** The machines a project names, in its order. */
export const machineNames = (env: Record<string, string | undefined> = process.env) =>
  [...new Set((env.TB_MACHINES ?? '').split(',').map(s => s.trim()).filter(Boolean))]

const records = new Map<string, ReturnType<typeof windowFile<Row>>>()
const record = (name: string) => records.get(name) ?? records.set(name, windowFile<Row>(`machines/${name.replace(/[^\w.-]/g, '_')}.jsonl`, WINDOW_MS)).get(name)!

/** Rows merged across mirrors, oldest first: two mirrors holding a session each write the same spans twice. */
export function merged(rows: Row[]): Row[] {
  const s = rows.filter(r => r.to > r.at).sort((a, b) => a.at - b.at)
  return s.filter((r, i) => i === 0 || r.at - s[i - 1]!.at >= SAME_MS || r.off !== s[i - 1]!.off)
}

type Counters = { at: number; idle: number; total: number }

/** One cumulative CPU reading against the base held: busy since it, a sample once it spans LOAD_MS or so, the next base.
 *  A reading below the base (a reboot) or a base past SILENT_MS (a reopen after an outage) starts a fresh one. */
export function cpuReading(base: Counters | undefined, now: number, idle: number, total: number): { base: Counters; busy?: number; sample?: boolean } {
  if (!base || total < base.total || now - base.at > SILENT_MS) return { base: { at: now, idle, total } }
  if (total === base.total) return { base }
  const busy = Math.min(1, Math.max(0, 1 - (idle - base.idle) / (total - base.total)))
  return now - base.at >= LOAD_MS - 1000 ? { base: { at: now, idle, total }, busy, sample: true } : { base, busy }
}

// The remote's loops. Each prints `L <idle> <total> <memUsedKb> <memTotalKb> <cores>` every tick, idle and total
// cumulative, and its process listing every LIST_TICKS: PowerShell as one `P <json>` line, sh as `Q`, ps lines, `Z`.
// macOS has no cumulative CPU counter to read, so its branch sums top's shares, and top's span is the tick's sleep.
// Either ends with its session: sh by its next write failing, PowerShell once an ancestor is gone, since Windows'
// sshd leaves the shell under it running and writing into nothing (measured). Neither outlives the hour.
const PS_LOOP = `$ErrorActionPreference='Stop';$ProgressPreference='SilentlyContinue'
Add-Type -Name T -Namespace W -MemberDefinition '[DllImport("kernel32.dll")] public static extern bool GetSystemTimes(out long i, out long k, out long u);'
$o=[Console]::Out;$n=[Environment]::ProcessorCount;$t0=Get-Date;$a=@();$q=$PID
for($j=0;$j -lt 3;$j++){$q=(Get-CimInstance Win32_Process -Filter ('ProcessId='+$q)).ParentProcessId;if(-not $q){break};$a+=$q}
for($k=0;;$k++){
foreach($x in $a){if(-not (Get-Process -Id $x -ErrorAction SilentlyContinue)){exit}}
$i=0;$kk=0;$u=0;[void][W.T]::GetSystemTimes([ref]$i,[ref]$kk,[ref]$u)
$m=Get-CimInstance Win32_OperatingSystem -Property FreePhysicalMemory,TotalVisibleMemorySize
$o.WriteLine("L $i $($kk+$u) $($m.TotalVisibleMemorySize-$m.FreePhysicalMemory) $($m.TotalVisibleMemorySize) $n")
if($k%${LIST_TICKS} -eq 0){$p=@(Get-CimInstance Win32_Process|%{[pscustomobject]@{p=$_.ProcessId;q=$_.ParentProcessId;n=$_.Name;s=$(if($_.CreationDate){[long]($_.CreationDate.ToUniversalTime()-[datetime]'1970-01-01').TotalMilliseconds}else{0});m=[long]$_.WorkingSetSize;c=[long]($_.UserModeTime+$_.KernelModeTime)}})
$o.WriteLine('P '+(ConvertTo-Json -Compress -InputObject $p))}
$o.Flush()
if(((Get-Date)-$t0).TotalSeconds -ge ${LIFE_S}){break}
Start-Sleep -Seconds ${TICK_S}}`
const SH_LOOP = `k=0; t0=$(date +%s); mac=; idle=0; tot=0; export LC_ALL=C
[ "$(uname)" = Darwin ] && { mac=1; n=$(sysctl -n hw.ncpu); mt=$(($(sysctl -n hw.memsize)/1024)); }
while :; do
if [ $mac ]; then
i=$(top -l 2 -s ${TICK_S} -n 0 | awk '/^CPU usage/{v=$7} END{if(v!="")printf "%d",v*100}'); [ "$i" ] || { echo "top gave no CPU reading" >&2; exit 1; }
idle=$((idle+i)); tot=$((tot+10000))
mu=$(vm_stat | awk '/page size of/{p=$8} /^Anonymous pages/{a=$NF} /^Pages purgeable/{g=$NF} /^Pages wired/{w=$NF} /occupied by compressor/{c=$NF} END{printf "%d",(a-g+w+c)*p/1024}')
else
set -- $(head -1 /proc/stat); shift; tot=0; for v; do tot=$((tot+v)); done; idle=$(($4+$5)); n=$(nproc)
mt=$(awk '/^MemTotal:/{print $2}' /proc/meminfo); mu=$((mt-$(awk '/^MemAvailable:/{print $2}' /proc/meminfo)))
fi
echo "L $idle $tot $mu $mt $n" || exit
if [ $((k%${LIST_TICKS})) -eq 0 ]; then { echo Q; ps -e -o pid=,ppid=,rss=,time=,etime=,comm=; echo Z; } || exit; fi
[ $(($(date +%s)-t0)) -ge ${LIFE_S} ] && exit
k=$((k+1)); [ $mac ] || sleep ${TICK_S}
done`
// PowerShell's -EncodedCommand takes the script as UTF-16LE in base64; it must fit cmd.exe's 8191-character line.
const PS_COMMAND = `powershell -NoProfile -NonInteractive -EncodedCommand ${Buffer.from(PS_LOOP, 'utf16le').toString('base64')}`
const SH_COMMAND = `sh -c '${SH_LOOP.replace(/'/g, `'\\''`)}'`

// Windows' own OpenSSH, which uses the Windows ssh-agent; an ssh first on PATH may be Git's, which does not.
const sshExe = () => {
  const own = join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'OpenSSH', 'ssh.exe')
  return process.platform === 'win32' && existsSync(own) ? own : 'ssh'
}
const SSH_OPTS = ['-o', 'BatchMode=yes', '-o', 'ConnectTimeout=15', '-o', 'ServerAliveInterval=15', '-o', 'ServerAliveCountMax=4', '-o', 'LogLevel=ERROR']
// ssh's and PowerShell's noise, never a reason: OpenSSH's warning banners, a progress record.
const noise = (l: string) => !l.trim() || l.startsWith('**') || /^warning:/i.test(l) || l.startsWith('#< CLIXML') || l.startsWith('<Objs')

// A session's whole tree: ssh runs a ProxyJump hop as its own child, which a kill of ssh alone leaves running on Windows.
const endTree = (child: ChildProcess) => {
  if (process.platform === 'win32' && child.pid) spawn('taskkill', ['/T', '/F', '/PID', String(child.pid)], { windowsHide: true, stdio: 'ignore' }).on('error', () => child.kill())
  else child.kill()
}

/** One remote machine: its standing session, its state, and what it has read. */
class Remote {
  state: RemoteFacts['state'] = 'unknown'
  reason = 'connecting'
  since?: number
  #shell: 'ps' | 'sh' = 'ps'
  #child?: ChildProcess
  #fails = 0
  #lastLine = 0
  #opened = 0
  #wrote = 0
  #counters?: Counters
  #memTotalMb = 0
  #cores = 1
  #listing?: Listing
  #busy?: number
  #ps?: string[]
  #timer?: ReturnType<typeof setTimeout>
  samples: Row[]

  constructor(readonly name: string) {
    this.samples = merged(record(name).load(Date.now()))
  }

  start() {
    this.#open()
    // The watchdog: a silent session is ended, and a machine off is written every LOAD_MS, so readers tell off from unwatched.
    setInterval(() => {
      const now = Date.now()
      if (this.#child && now - Math.max(this.#lastLine, this.#opened) > SILENT_MS) {
        if (this.state === 'up') this.#off('down', 'no reading for a minute')
        endTree(this.#child)
        this.#child = undefined
      }
      if (this.state !== 'up' && this.#wrote) this.#add({ at: this.#wrote, to: now, off: this.state === 'down' ? 'down' : 'unknown', reason: this.reason, since: this.since })
    }, LOAD_MS).unref()
    process.on('exit', () => this.#child?.kill())
  }

  #add(r: Row) {
    this.samples.push(r)
    record(this.name).append([r])
    this.#wrote = r.to
    while (this.samples.length && this.samples[0]!.at < r.to - WINDOW_MS) this.samples.shift()
  }

  #off(state: 'down' | 'unknown', reason: string) {
    const now = Date.now()
    if (this.state !== state) { this.since = state === 'down' && this.#lastLine ? this.#lastLine : now; this.#wrote ||= now }
    this.state = state
    this.reason = reason
  }

  #open() {
    this.#opened = Date.now()
    let got = false
    const err: string[] = []
    let child: ChildProcess
    try {
      child = spawn(sshExe(), [...SSH_OPTS, this.name, this.#shell === 'ps' ? PS_COMMAND : SH_COMMAND], { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] })
    } catch (e) { this.#off('unknown', `ssh could not start: ${e instanceof Error ? e.message : e}`); return this.#retry() }
    this.#child = child
    createInterface({ input: child.stdout! }).on('line', l => { if (this.#line(l)) got = true })
    createInterface({ input: child.stderr! }).on('line', l => { if (!noise(l)) err.push(l.trim()); if (err.length > 20) err.shift() })
    child.on('error', e => { this.#off('unknown', `ssh could not start: ${e.message}`) })
    // 'close' waits on every holder of the pipes, so a hop stuck on a stalled link would hold it off for hours.
    child.on('exit', () => setTimeout(() => { child.stdout?.destroy(); child.stderr?.destroy() }, GRACE_MS).unref())
    child.on('close', code => {
      if (this.#child === child) this.#child = undefined
      const said = err.at(-1)
      if (got) { this.#fails = 0; return this.#open() }   // a session that read and ended (its hour, or silence): reopen at once
      if (code === 255 || code === null) this.#off('down', said ? said.startsWith('ssh:') ? said : `ssh: ${said}` : `ssh exit ${code ?? 'killed'}`)
      else if (this.#shell === 'ps' && /not recognized|not found|no such file/i.test(err.join(' '))) { this.#shell = 'sh'; return this.#open() }
      else this.#off('unknown', said ?? `its loop ended with exit ${code} and nothing read`)
      this.#retry()
    })
  }

  #retry() {
    clearTimeout(this.#timer)
    this.#timer = setTimeout(() => this.#open(), BACKOFF_MS[Math.min(this.#fails++, BACKOFF_MS.length - 1)])
    this.#timer.unref()
  }

  // One line from the remote's loop; true when it read as one.
  #line(l: string): boolean {
    const now = Date.now()
    if (this.#ps) {
      if (l.trim() !== 'Z') { this.#ps.push(l); return true }
      this.#listed(procsFromPsComm(this.#ps, now), now)
      this.#ps = undefined
    } else if (l.startsWith('L ')) {
      const [idle, total, usedKb, totalKb, cores] = l.slice(2).trim().split(/\s+/).map(Number)
      if (![idle, total, usedKb, totalKb, cores].every(Number.isFinite) || !totalKb) return false
      this.#memTotalMb = totalKb! / 1024
      this.#cores = cores! || 1
      // A sample spans LOAD_MS or so of the counters; the ticks between only keep the listing's figure fresh.
      const c = this.#counters, r = cpuReading(c, now, idle!, total!)
      if (r.busy !== undefined) this.#busy = r.busy
      if (r.sample) this.#add({ at: c!.at, to: now, cpu: r.busy, mem: usedKb! / totalKb!, memTotalMb: Math.round(this.#memTotalMb) })
      this.#counters = r.base
      this.#usedMb = usedKb! / 1024
    } else if (l.startsWith('P ')) {
      let rows: CimRow[] = []
      try { const j = JSON.parse(l.slice(2)); rows = Array.isArray(j) ? j : [j] } catch { return false }
      this.#listed(procsFromCim(rows), now)
    } else if (l.trim() === 'Q') this.#ps = []
    else return false
    this.#lastLine = now
    if (this.state !== 'up') { this.state = 'up'; this.reason = ''; this.since = undefined; this.#fails = 0 }
    return true
  }

  #usedMb = 0
  #listed(procs: Proc[], at: number) {
    if (procs.length) this.#listing = listingOf(procs, at, this.#usedMb, this.#cores, this.#listing, this.#busy)
  }

  facts(now: number): RemoteFacts {
    const l = this.#listing && current(this.#listing.at, now) ? this.#listing : undefined
    return { name: this.name, state: this.state, ...this.reason ? { reason: this.reason } : {}, ...this.since !== undefined ? { since: this.since } : {},
      samples: thin(this.samples), memTotal: (this.#memTotalMb || ([...this.samples].reverse().find(s => s.memTotalMb)?.memTotalMb ?? 0)) * 2 ** 20,
      ...l ? { memory: memoryOf(l), cpu: cpuOf(l) } : {}, ...(idle => idle ? { idle } : {})(this.state === 'up' ? idleWhileBusy(this.samples, localSamples(now), now) : undefined) }
  }
}

/** `ps -o pid=,ppid=,rss=,time=,etime=,comm=` lines: comm is the program's name (its path on macOS), and no command line is read. */
export function procsFromPsComm(lines: string[], now: number): Proc[] {
  return lines.flatMap(l => {
    const m = /^\s*(\d+)\s+(\d+)\s+(\d+)\s+(\S+)\s+(\S+)\s+(.+)$/.exec(l)
    return m ? [{ pid: Number(m[1]), ppid: Number(m[2]), name: m[6]!.trim().replace(/^\/.*\//, ''), start: now - clockMs(m[5]!), mb: Number(m[3]) / 1024, cpuMs: clockMs(m[4]!), cmd: '' }] : []
  })
}

// A few hundred points, each a peak of the samples it stands for; an off span never merges with a sample.
function thin(rows: Row[]): RemoteFacts['samples'] {
  const k = Math.ceil(rows.length / MAX_POINTS)
  const out: (RemoteFacts['samples'][number] & { n: number })[] = []
  for (const r of rows) {
    const p = out.at(-1)
    const s = r.off ? { at: r.at, to: r.to, cpu: 0, mem: 0, off: r.off, reason: r.reason } : { at: r.at, to: r.to, cpu: r.cpu ?? 0, mem: r.mem ?? 0 }
    if (p && p.n < k && s.at - p.to < SAME_MS && p.off === s.off) Object.assign(p, { to: s.to, cpu: Math.max(p.cpu, s.cpu), mem: Math.max(p.mem, s.mem), n: p.n + 1 })
    else out.push({ ...s, n: 1 })
  }
  return out.map(({ n, ...s }) => s)
}

/** A remote up and idle while this machine works hard: its CPU under IDLE_CPU through the last IDLE_SPAN_MS
 *  and this machine's averaging HOT_CPU or more over the same span, both sampled throughout. `since`: when the
 *  remote's idle stretch began. Often work placed here that could have gone there; whether it should is the project's. */
export function idleWhileBusy(remote: Row[], local: { at: number; to: number; cpu: number }[], now: number): RemoteFacts['idle'] {
  const from = now - IDLE_SPAN_MS, r = remote.filter(x => x.to > from), l = local.filter(x => x.to > from)
  if (!r.length || !l.length || r[0]!.at > from + LOAD_MS || l[0]!.at > from + LOAD_MS || !current(r.at(-1)!.to, now)) return undefined
  if (r.some(x => x.off || (x.cpu ?? 0) >= IDLE_CPU)) return undefined
  let span = 0, sum = 0
  for (const x of l) { const d = Math.min(x.to, now) - Math.max(x.at, from); if (d > 0) { span += d; sum += d * x.cpu } }
  const localAvg = span ? sum / span : 0
  if (localAvg < HOT_CPU) return undefined
  let since = r[0]!.at
  for (let i = remote.length - 1; i >= 0; i--) {
    const x = remote[i]!
    if (x.off || (x.cpu ?? 0) >= IDLE_CPU || i < remote.length - 1 && remote[i + 1]!.at - x.to > 2 * LOAD_MS) break
    since = x.at
  }
  return { since, localAvg }
}
const idleText = (i: NonNullable<RemoteFacts['idle']>) => `idle since ${clock(i.since)} while this machine averaged ${pct(i.localAvg)} over the last ${IDLE_SPAN_MS / 60_000} min`

const remotes = new Map<string, Remote>()

/** Open a session to each machine named, once per process. */
export function startRemoteMachines(names: string[]) {
  for (const name of names) if (!remotes.has(name)) { const r = new Remote(name); remotes.set(name, r); r.start() }
}

/** The named machines as the schedule draws them; none when the project names none. */
export function remoteFacts(now: number): RemoteFacts[] {
  return [...remotes.values()].map(r => r.facts(now))
}

// The latest row the file holds for a machine while a mirror still writes it.
function latestRows(name: string, now: number) {
  const rows = merged(record(name).read(now)), latest = rows.at(-1)
  return { rows, latest: latest && current(latest.to, now) ? latest : undefined }
}
const gb = (mb: number) => Math.round(mb / 1024)

/** `typebulb status`'s Load line with every named machine after this one's: '' while none is sampled. */
export function loadLine(local: string, now: number, names = machineNames()): string {
  const clauses = names.flatMap(name => {
    const { rows, latest } = latestRows(name, now)
    if (!latest) return []
    if (latest.off) return [`${name}: ${latest.off === 'down' ? `down since ${clock(latest.since ?? latest.at)}` : 'unreadable'} (${latest.reason}).`]
    const recent = rows.filter(r => !r.off && r.to >= now - 30 * 60_000), idle = idleWhileBusy(rows, localSamples(now), now)
    return [`${name}: CPU ${pct(latest.cpu ?? 0)} now, peak ${pct(Math.max(...recent.map(r => r.cpu ?? 0)))} ${peakSpan(rows.filter(r => !r.off), now)}; memory ${gb((latest.mem ?? 0) * (latest.memTotalMb ?? 0))} of ${gb(latest.memTotalMb ?? 0)} GB${idle ? `; ${idleText(idle)}` : ''}.`]
  })
  if (!clauses.length) return local
  return local ? `${local} ${clauses.join(' ')}` : `Load: ${clauses.join(' ')}`
}

/** Babysit's wakes for the named machines: one down a full minute, and its return once a down wake has fired.
 *  `held`: a fired down key to keep while no mirror says how the machine stands, so its return is still told. */
export function remoteEvents(now: number, fired: string[], names = machineNames()) {
  const events = new Map<string, string>(), hold = new Set<string>()
  for (const name of names) {
    const { rows, latest } = latestRows(name, now), down = `machine-down:${name}`
    if (!latest || latest.off === 'unknown') { if (fired.includes(down)) hold.add(down); continue }
    if (latest.off === 'down') {
      if (now - (latest.since ?? latest.at) >= DOWN_WAKE_MS) events.set(down, `Machine: ${name} unreachable since ${clock(latest.since ?? latest.at)} (${latest.reason}).`)
      else if (fired.includes(down)) hold.add(down)
    } else if (fired.includes(down)) {
      const i = rows.map(r => r.off).lastIndexOf('down'), was = rows[i], back = rows.slice(i + 1).find(r => !r.off)
      events.set(`machine-up:${name}`, `Machine: ${name} answers again${was && back ? ` (down ${clock(was.since ?? was.at)} to ${clock(back.at)})` : ''}.`)
    }
  }
  return { events, held: (key: string) => hold.has(key) }
}

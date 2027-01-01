import { openSync, readSync, closeSync, fstatSync, statSync, readFileSync, writeFileSync, mkdirSync, existsSync } from 'fs'
import { dirname, isAbsolute, join, relative, resolve } from 'path'
import type { AgentAdapter } from './adapter.js'
import { git } from './git.js'
import { readTranscript, sessionLive, childState } from './transcript.js'
import { childName, type ChildRow, type ChildTranscript } from '../events.js'
import { orderByDescending, byAncestry } from '../order.js'
import { childDigest, fileTouches, sharedFiles, agentReport, busy, laneRuns, NO_GIT, DEFAULT_SLOW_MS, type Digest, type Touches, type StatusReport, type Shared, type CheckFile, type Settled } from '../childStatus.js'
import type { Lane } from '../plan.js'
import { tagsOf, type Tag } from '../tags.js'
import { typebulbHome } from '../../../src/servers.js'

// A session's child Status reports (TB-Agent-Children.md), for `typebulb status` and the mirror's
// view alike: every child's transcript digested, its files set against its siblings', no model call.

export interface SessionChildren { sessionId: string; children: ChildRow[]; live: boolean; file?: string }

/** Every session's children, the caller's own session first, then the rest newest first: where a
 *  bare name is looked up, so an orchestrator finds its own agents before anyone else's. Lazy, since
 *  reading a session's children reads each one's tail, and the first session usually answers. */
export function* sessionsWithChildren<E>(adapter: AgentAdapter<E>, cwd: string): Generator<SessionChildren> {
  if (!adapter.listChildren) return
  const own = adapter.callerSessionId?.(cwd)
  const files = orderByDescending(adapter.listSessionFiles(cwd), f => f.mtime)
    .sort((a, b) => Number(b.sessionId === own) - Number(a.sessionId === own))
  for (const f of files) {
    const kids = adapter.listChildren(cwd, f.sessionId)
    if (!kids.length) continue
    yield childrenWithState(adapter, cwd, f.sessionId, f.file, kids)
  }
}

/** A session's children, each with its state: a child of a dead process is finished, whatever its tail shows. */
export function childrenWithState<E>(adapter: AgentAdapter<E>, cwd: string, sessionId: string, file: string | undefined, kids: ChildTranscript[]): SessionChildren {
  const live = sessionLive(adapter, sessionId, cwd, file)
  return { sessionId, live, file, children: kids.map(c => ({ ...c, state: childState(c, live) })) }
}

/** The caller's own session and the project it is filed under, which is not the cwd when its shell
 *  has `cd`'d into a subdirectory. No session id outside one. */
export function callerScope<E>(adapter: AgentAdapter<E>, cwd: string): { sessionId?: string; cwd: string } {
  const sessionId = adapter.callerSessionId?.(cwd)
  return { sessionId, cwd: (sessionId && adapter.sessionCwd?.(sessionId)) || cwd }
}

/** The session `typebulb babysit` watches: the caller's own, whether or not it has spawned anything
 *  yet (an orchestrator arms it before its fan-out), else the newest with children. Never another
 *  session merely because the caller's has no children. */
export function sessionToWatch<E>(adapter: AgentAdapter<E>, cwd: string): { sessionId?: string; cwd: string } {
  const own = callerScope(adapter, cwd)
  return own.sessionId ? own : { sessionId: sessionsWithChildren(adapter, cwd).next().value?.sessionId, cwd }
}

/** One session's children as they stand now, read afresh. */
export function sessionChildren<E>(adapter: AgentAdapter<E>, cwd: string, sessionId: string): SessionChildren {
  const file = adapter.listSessionFiles(cwd).find(f => f.sessionId === sessionId)?.file
  return childrenWithState(adapter, cwd, sessionId, file, adapter.listChildren?.(cwd, sessionId) ?? [])
}

/** The children of one session a query names: an exact id, else an id prefix or a case-insensitive
 *  piece of the description. */
export function matchChildren(s: SessionChildren, query: string): ChildRow[] {
  const q = query.trim().toLowerCase()
  const exact = s.children.filter(c => c.id.toLowerCase() === q)
  return exact.length ? exact : s.children.filter(c => c.id.toLowerCase().startsWith(q) || childName(c).toLowerCase().includes(q))
}

/** A session's slow limit: what its agent last set with `--slow`, else the default. Kept per session,
 *  so a later bare call and the mirror's view use it too. */
export function sessionSlowMs(sessionId: string, set?: number): number {
  const file = join(typebulbHome(), 'slow', sessionId)
  if (set) try { mkdirSync(join(file, '..'), { recursive: true }); writeFileSync(file, String(set)) } catch {}
  let kept = 0
  try { kept = Number(readFileSync(file, 'utf8')) } catch {}
  return set || kept || DEFAULT_SLOW_MS
}

// A digest and its file touches are a function of the file, so they hold until it changes: an idle
// child costs a stat. Only the session last reported is kept, so a long-lived mirror holds one
// session's agents rather than every one it has shown (86 of takeoff's held 59 MB).
interface Digested { size: number; mtime: number; cwd: string; d: Digest; touches: Touches; tags: Tag[] }
const digests = new Map<string, Digested>()
function digestOf<E>(adapter: AgentAdapter<E>, file: string, cwd: string, from: string): Digested {
  let st: { size: number; mtimeMs: number } = { size: -1, mtimeMs: -1 }
  try { st = statSync(file) } catch {}
  const hit = digests.get(file)
  if (hit && hit.size === st.size && hit.mtime === st.mtimeMs && hit.cwd === cwd) return hit
  const events = readTranscript(adapter, file, 'child')
  const d = childDigest(events)
  const entry = { size: st.size, mtime: st.mtimeMs, cwd, d, touches: fileTouches(d, cwd), tags: tagsOf(events, from) }
  digests.set(file, entry)
  return entry
}
// A session's digests, one per child in order, dropping every other session's. Each reader goes through
// here: the board and the schedule read without a Status call, and kept every session they had shown.
function digestsOf<E>(adapter: AgentAdapter<E>, kids: ChildTranscript[], cwd: string): Digested[] {
  const files = new Set(kids.map(c => c.file))
  for (const f of digests.keys()) if (!files.has(f)) digests.delete(f)
  return kids.map(c => digestOf(adapter, c.file, cwd, c.id))
}

/** The tags a session's children wrote, and each one's brief line, from the digest cache Status
 *  keeps, so the board reads no child twice (TB-Agent-Board.md). */
export function childFacts<E>(adapter: AgentAdapter<E>, cwd: string, kids: ChildTranscript[]): { tags: Tag[]; briefs: Map<string, string> } {
  const all = digestsOf(adapter, kids, cwd), got = kids.map((c, i) => ({ c, x: all[i]! }))
  return { tags: got.flatMap(g => g.x.tags), briefs: new Map(got.map(g => [g.c.id, g.x.d.brief?.line ?? ''])) }
}

// A background command's output file, its head and tail: where its first and last lines are. Gone
// once the harness cleans up, which leaves the run its exit alone.
const OUTPUT_EDGE = 4096
export function readOutput(file: string): string | undefined {
  let fd: number
  try { fd = openSync(file, 'r') } catch { return undefined }
  try {
    const size = fstatSync(fd).size
    const read = (pos: number, len: number) => { const b = Buffer.alloc(len); return b.subarray(0, readSync(fd, b, 0, len, pos)).toString('utf8') }
    return size <= 2 * OUTPUT_EDGE ? read(0, size) : `${read(0, OUTPUT_EDGE)}\n${read(size - OUTPUT_EDGE, OUTPUT_EDGE)}`
  } catch { return undefined } finally { closeSync(fd) }
}

export interface ChildPlanFacts { runStart?: number; boxMs?: number; todos?: { done: number; total: number } }
/** What the schedule needs of the children (TB-Agent-Schedule.md), from the digests Status keeps, so no
 *  child is read twice: each one's runs for the checks lane and for its activity row; when its latest run started (a follow-up to a
 *  finished agent is a new job, as it is a new time box) and that run's box; and its own todo list's
 *  progress, where it keeps one. */
export function childSchedule<E>(adapter: AgentAdapter<E>, cwd: string, rows: ChildRow[], live: boolean, now: number): { lanes: Lane[]; runs: (Lane & { agent: string })[]; facts: Map<string, ChildPlanFacts> } {
  const all = digestsOf(adapter, rows, cwd), got = rows.map((c, i) => ({ c, d: all[i]!.d }))
  const todosOf = (d: Digest) => {
    const list = [...d.calls].reverse().find(x => Array.isArray(x.input?.todos))?.input.todos as { status?: string }[] | undefined
    return list?.length ? { done: list.filter(t => t.status === 'completed').length, total: list.length } : undefined
  }
  return {
    lanes: got.flatMap(({ c, d }) => laneRuns(d.calls, now, live, c.state === 'running', readOutput).map(r => ({ ...r, who: childName(c) }))),
    runs: got.flatMap(({ c, d }) => laneRuns(d.calls, now, live, c.state === 'running', readOutput, 0).map(r => ({ ...r, who: childName(c), agent: c.id }))),
    facts: new Map(got.map(({ c, d }) => [c.id, { runStart: d.runStart, boxMs: d.boxMs, todos: todosOf(d) }])),
  }
}

/** Every child of a session reported, in ancestry order, with the files to check before `git add`.
 *  With `only` (an id, or the board's set of moving agents), just those reports and no files: their
 *  siblings still count for the files they share, but one view's refresh no longer builds every
 *  sibling's report. */
export async function sessionStatus<E>(adapter: AgentAdapter<E>, cwd: string, s: SessionChildren, only?: string | Set<string>): Promise<{ reports: (StatusReport & { depth: number; parentId?: string })[]; files: CheckFile[] }> {
  const kids = byAncestry([...s.children].sort((a, b) => (a.started ?? a.mtime) - (b.started ?? b.mtime)))
  const slowMs = sessionSlowMs(s.sessionId)
  const got = digestsOf(adapter, kids, cwd)
  const written = [...new Set(got.flatMap(g => g.touches.writes.map(w => w.path)))]
  const repos = repoMap(cwd, written)
  const shared = sharedFiles(kids.map((c, i) => ({ id: c.id, writes: got[i]!.touches.writes, reads: got[i]!.touches.reads })), repos.lands)
  const settled = await gitSettled(cwd, Math.min(Infinity, ...[...shared.writers.values()].flat().map(w => w.at)), written, repos)
  const names = new Map(kids.map(c => [c.id, childName(c)]))
  const skip = (id: string) => only !== undefined && (typeof only === 'string' ? id !== only : !only.has(id))
  const reports = kids.flatMap((c, i) => skip(c.id) ? []
    : [{ ...agentReport(c, got[i]!.d, got[i]!.touches, shared, names, s.live, readOutput, settled, slowMs), depth: c.depth, parentId: c.parentId }])
  return { reports, files: only !== undefined ? [] : checkFiles(reports, shared, settled) }
}

/** The overview's files to check before `git add`: still changed in git, and since the file's last
 *  commit written by a running or stopped agent (its edit may be half done) or by more than one. A
 *  write before that commit is settled, so it names no writer and marks no ⚠. Outside a repo every
 *  such file is listed. */
export function checkFiles(reports: StatusReport[], shared: Shared, settled: Settled): CheckFile[] {
  const moving = new Set(reports.filter(busy).map(r => r.id))
  const cut = new Set(reports.filter(r => r.state === 'stopped').map(r => r.id))
  const names = new Map(reports.map(r => [r.id, r.name]))
  // A file is the path it lands as; each write is judged in the tree it was made in.
  const out = [...shared.writers].filter(([, all]) => all.some(w => settled.uncommitted(w.path))).map(([path, all]): CheckFile | undefined => {
    const writers = all.filter(w => w.at > settled.since(w.path))
    if (writers.length < 2 && !writers.some(w => moving.has(w.id) || cut.has(w.id))) return undefined
    const blind = shared.blind.filter(b => all.some(w => w.path === b.path) && b.overAt > settled.since(b.path)).flatMap(b => [b.by, b.over])
    return { path, writers: writers.map(w => ({ id: w.id, name: names.get(w.id) ?? w.id, running: moving.has(w.id), stopped: cut.has(w.id) })), blind: [...new Set(blind)] }
  })
  return out.filter((f): f is CheckFile => !!f).sort((a, b) => a.path.localeCompare(b.path))
}

// Where each written file lives: its repository's root (a linked worktree has its own), and the path it
// lands as, the same file in the main tree, so builders editing one file in different worktrees are seen to
// share it (TB-Agent-Children.md). Read from the `.git` entries alone: a worktree's `.git` file names its
// gitdir under the main repository's `.git/worktrees/`. Paths come and go as the digests give them:
// relative to `cwd` where inside it, forward slashes.
export function repoMap(cwd: string, paths: string[]) {
  const roots = new Map<string, { root: string; main: string } | null>()
  const repoOf = (dir: string): { root: string; main: string } | null => {
    if (roots.has(dir)) return roots.get(dir)!
    let found: { root: string; main: string } | null = null
    const dot = join(dir, '.git')
    try {
      if (statSync(dot).isDirectory()) found = { root: dir, main: dir }
      else {
        const gitdir = /^gitdir:\s*(.+)$/m.exec(readFileSync(dot, 'utf8'))?.[1]?.trim()
        const common = gitdir && /^(.*)[\\/]worktrees[\\/][^\\/]+$/.exec(resolve(dir, gitdir))?.[1]
        found = { root: dir, main: common ? dirname(common) : dir }
      }
    } catch { const up = dirname(dir); found = up === dir ? null : repoOf(up) }
    roots.set(dir, found)
    return found
  }
  const shown = (abs: string) => { const r = relative(cwd, abs); return (r && !r.startsWith('..') && !isAbsolute(r) ? r : abs).replace(/\\/g, '/') }
  const at = new Map(paths.map(p => {
    const abs = resolve(cwd, p), repo = repoOf(dirname(abs))
    return [p, repo ? { root: repo.root, rel: relative(repo.root, abs).replace(/\\/g, '/'), lands: shown(join(repo.main, relative(repo.root, abs))) } : undefined] as const
  }))
  return { at: (p: string) => at.get(p), lands: (p: string) => at.get(p)?.lands ?? p }
}

// What git says of the session's files, asked of the repository each one lives in (a builder's worktree,
// not the parent's tree, which may ignore the whole worktree), three calls a repository limited to its
// files: which are still changed (`status`), which it ignores (`check-ignore`, which `status` leaves out,
// so scratch output read as committed), and when each was last committed since the first write (`log`).
// Compared without case on Windows. A file in no repository is never settled.
async function gitSettled(cwd: string, firstWrite: number, paths: string[], repos: ReturnType<typeof repoMap>): Promise<Settled> {
  const fold = (p: string) => process.platform === 'win32' ? p.toLowerCase() : p
  const byRoot = new Map<string, string[]>()
  for (const p of paths) { const r = repos.at(p); if (r) byRoot.set(r.root, [...byRoot.get(r.root) ?? [], r.rel]) }
  const each = new Map<string, Settled>()
  await Promise.all([...byRoot].map(async ([root, rels]) => {
    try {
      // A pathspec past what a command line holds falls back to the whole tree.
      const spec = rels.join(' ').length < 20_000 ? ['--', ...rels] : ['--', '.']
      const dirty = new Set<string>()
      const parts = (await git(['status', '--porcelain', '-z', '--untracked-files=all', ...spec], root)).split('\0')
      for (let i = 0; i < parts.length; i++) {
        const e = parts[i]!
        if (e.length < 4) continue
        if (e[0] === 'R' || e[0] === 'C') i++          // rename/copy: the next token is the original path
        dirty.add(fold(e.slice(3)))
      }
      const commits = new Map<string, number>()
      if (Number.isFinite(firstWrite)) {
        // Newest first, so a path's first sighting is its last commit.
        let at = 0
        for (const line of (await git(['log', `--since=${new Date(firstWrite).toISOString()}`, '--format=@%ct', '--name-only', ...spec], root)).split('\n')) {
          if (line.startsWith('@')) { at = Number(line.slice(1)) * 1000; continue }
          if (line.trim() && !commits.has(fold(line.trim()))) commits.set(fold(line.trim()), at)
        }
      }
      // check-ignore names the ignored paths as given, and exits 1 when there are none.
      const ignored = new Set((await git(['check-ignore', '--', ...rels], root).catch(() => '')).split('\n').map(l => fold(l.trim())).filter(Boolean))
      each.set(root, { uncommitted: p => dirty.has(fold(p)), ignored: p => ignored.has(fold(p)), since: p => commits.get(fold(p)) ?? 0 })
    } catch { each.set(root, NO_GIT) }
  }))
  const of = (p: string) => { const r = repos.at(p); return r && each.has(r.root) ? { s: each.get(r.root)!, rel: r.rel } : { s: NO_GIT, rel: p } }
  return { uncommitted: p => { const x = of(p); return x.s.uncommitted(x.rel) }, ignored: p => { const x = of(p); return x.s.ignored(x.rel) }, since: p => { const x = of(p); return x.s.since(x.rel) },
    gone: p => !existsSync(resolve(cwd, p)) }
}

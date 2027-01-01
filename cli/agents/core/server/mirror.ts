import { existsSync, openSync, readSync, closeSync, statSync, readdirSync, watchFile, unwatchFile, mkdirSync, writeFileSync, readFileSync, unlinkSync, rmSync } from 'fs'
import { stat } from 'fs/promises'
import { dirname, isAbsolute, join, resolve } from 'path'
import { errorMessage, projectCwd } from './context.js'
import { InlineStatusDedup } from './inlineStatusLog.js'
import { git, repoRoot } from './git.js'
import { searchHits, type SearchTurn } from './search.js'
import { savePaste, readPaste, type PasteRequest } from './paste.js'
import { summarizeProse } from './summarize.js'
import { entryEvents, sessionLive as sessionLiveOf, transcriptIndex, type TranscriptIndex } from './transcript.js'
import { lastEntryAt } from './sessions.js'
import { sessionStatus, childrenWithState } from './childReport.js'
import { sessionThreads, saveAnswer } from './board.js'
import { handoffView, setStopped } from './handoff.js'
import { sessionSchedule } from './schedule.js'
import type { ScheduleFacts } from '../plan.js'
import { machineFacts, startMachineSampler } from './machine.js'
import { machineNames, remoteFacts, startRemoteMachines } from './machines.js'
import { cpuFacts, heldProcesses, memoryFacts, watchProjectProcesses } from './processes.js'
import { answerLine, type Answer, type AnswerChoice } from '../tags.js'
import type { AgentAdapter, AgentDriver } from './adapter.js'
import { orderByDescending } from '../order.js'
import { rankFilter, pathRank, namedFiles, nameIndex } from '../fileMatch.js'
import type { ChildRow, ChildTranscript, ComposerPoll, Event, SessionFile, SessionRow, Thread, TokenCounts } from '../events.js'
import { childName } from '../events.js'

// The mirror's harness-NEUTRAL core (TB-Agent-Mirror.md, TB-Agent-Harness.md). It tails an on-disk JSONL
// transcript and renders it; it drives nothing. Everything format-specific — where the sessions live,
// the entry schema, the cleaning rules, liveness — is supplied by the `AgentAdapter` it's constructed
// with (Claude Code is the first; Pi the second). The engine owns the parent-linked tree walk, the
// per-session mutual-exclusion locks, the poll buffer, and the RPC surface.

// The mirror writes only per-session locks of its own, under <cwd>/.typebulb/ — the same project-local
// scratch convention a bulb run uses for its compiled cache. (The transcripts themselves are the
// agent's, read through the adapter.)
const RUNTIME_DIR = '.typebulb'

// Multi-bulb mutual exclusion: each mirror heartbeats a per-session lock file (mtime touched every
// poll) so two mirrors on the same cwd don't both attach to the newest session. Selection skips
// sessions with a live foreign-PID lock.
const LOCKS_DIR = `${RUNTIME_DIR}/locks`
const LOCK_TTL_MS = 5000                          // claim valid for 5s of mtime staleness
const LOCK_SWEEP_AGE_MS = 60_000                  // anything older than 1min on boot is junk

// A lock records the PID holding a session. process.kill(pid, 0) sends no signal, only the
// existence check: ESRCH ⇒ the process is gone (a dead lock), EPERM ⇒ alive but not ours to signal.
// (Mirrors src/serve/serverRegistry.ts `isAlive`; inlined to keep this neutral module off the src
// boundary.) A NaN pid returns true so an unreadable body stays "live" — the mtime TTL still bounds it.
function pidAlive(pid: number): boolean {
  if (!Number.isInteger(pid)) return true
  try { process.kill(pid, 0); return true }
  catch (e) { return (e as { code?: string }).code === 'EPERM' }
}

const SEARCH_MAX_SESSIONS = 50

// The mirror never creates sessions — it only tails what the terminal writes. Attachment: fresh boot
// (nothing attached yet → auto-attach the newest unclaimed session) / attached (file present,
// heartbeating) / lost (the file vanished → stay put, never hop to a different live session).
// Invariant: a file always carries a sessionId. The converse does NOT hold — a conversation the
// mirror owns whose file pi hasn't written yet is named by its driver's id alone (C7).
interface State<E> {
  cwd: string
  file?: string
  sessionId: string
  sessionStartMs: number                   // mirror start time; events newer than this are "live this session"
  buffer: Event[]
  base: number                             // events dropped before `buffer[0]`; poll cursors stay absolute
  partial: string                          // tail leftover (incomplete trailing line)
  offset: number                           // last byte offset read from `file`
  latest: TokenCounts                      // last response's usage = current window, NOT a session sum
  // The model the LAST assistant turn resolved to — the switcher watchdog's anchor
  // (TB-Agent-Switcher.md L1). null until a first assistant turn carries one.
  latestModel: string | null
  everAttached: boolean                    // we've committed to ≥1 session; gates the fresh-boot auto-attach
  // The JSONL is a tree (parent links); the live chain is the walk from the latest leaf to root.
  // index holds the tailed file's entries by id; chainLastId is the last-emitted leaf, so a drain can
  // tell extension (append) from divergence (rewind, re-emit).
  index: TranscriptIndex<E>
  chainLastId?: string
  // Which thread the view renders (TB-Agent-Children.md). A swap into a child retargets the tail and
  // nothing else: `sessionId`, the lock and the pid-store liveness stay the parent session's
  // (Children Invariant 2), so all the return needs is the file to drain again — the id it goes back
  // under is the one still in `sessionId`, and a field holding a second copy would imply otherwise.
  // The file it goes back TO is `sessionFile`, set wherever a conversation is bound.
  thread: Thread
  child?: ChildTranscript
}

/**
 * One mirror instance over `adapter`'s transcripts for this process's cwd. Generic over the adapter's
 * parsed-entry type `E`: the engine stores `Map<id, E>` and walks the tree purely through the adapter,
 * never inspecting E. Constructs the live state, runs the boot housekeeping (lock sweep + initial
 * attach), and returns the RPC surface the agent's server barrel re-exports for the browser.
 */
export function createMirror<E>(adapter: AgentAdapter<E>) {
  startMachineSampler()
  startRemoteMachines(machineNames())
  watchProjectProcesses(projectCwd)
  const state: State<E> = {
    cwd: projectCwd,
    sessionId: '',
    sessionStartMs: Date.now(),
    buffer: [],
    base: 0,
    partial: '',
    offset: 0,
    latest: { in: 0, out: 0, cached: 0, cacheCreate: 0 },
    latestModel: null,
    everAttached: false,
    index: transcriptIndex(adapter),
    thread: 'main',
  }

  // The attached session's own transcript: what a child view returns to (see State.thread). Set
  // wherever the view binds a conversation, which is exactly where `leaveChild` is — a swap into a
  // child is not one of those (Invariant 2).
  let sessionFile: string | undefined

  // A file's bytes past `offset`: the new offset and the text read, '' when there is nothing new or
  // the file can't be opened.
  function readNew(file: string, offset: number): { offset: number; text: string } {
    const none = { offset, text: '' }
    let size: number
    try { size = statSync(file).size } catch { return none }
    if (size <= offset) return none
    let fd: number
    try { fd = openSync(file, 'r') } catch { return none }
    try {
      const len = size - offset
      const buf = Buffer.alloc(len)
      let read = 0
      while (read < len) {
        const n = readSync(fd, buf, read, len - read, offset + read)
        if (!n) break
        read += n
      }
      return { offset: offset + read, text: buf.subarray(0, read).toString('utf8') }
    } finally { closeSync(fd) }
  }

  // ── the composer's drivers (TB-Agent-Composer.md — v2, concurrent conversations) ──
  // One driver PER CONVERSATION (Invariant C2), each pinned at spawn to the session it drives — a
  // driver never follows the mirror's attachment. Ownership is identity, never inference (C5): a
  // bound rec is found by its session file, an unresolved newborn through the `blank` view pointer.
  // `blank` is ONLY the view's pointer: from its first send a newborn is a conversation in its own
  // right — listed and attachable by `rec.id` (C7) — so re-pointing the view can no longer strand
  // it. Lives beside `state`, not in it: attachTo resets per-session tail state, but a
  // streaming driver deliberately survives an attach-away as a background conversation (C6).
  // `id` is the rec's own opaque identity — what the picker and attach() name a conversation by
  // before it has a file (C5: identity, never inference — deliberately not derived from the path,
  // which is the adapter's id scheme, not the engine's). `startedAt` is the pending row's stable
  // mtime (a moving one re-limes the unread cue and thrashes the peek/search caches); `prompt` is
  // the first message sent, which both marks the rec a conversation and previews it.
  interface DriverRec { d: AgentDriver; file: string | undefined; id: string; startedAt: number; prompt?: string }
  const drivers = new Set<DriverRec>()
  let blank: DriverRec | undefined
  let recSeq = 0

  // The VIEWED conversation's driver: by file for an attached view, the newborn — by identity —
  // for the blank one. Never a shape rule: under concurrency several drivers hold resolved files
  // at once, and a shape guess re-attaches the blank to the wrong conversation (the v1 snap-back).
  function viewedRec(): DriverRec | undefined {
    if (state.file) {
      for (const r of drivers) if (r.file === state.file) return r
      return undefined
    }
    return blank
  }

  // Spawn a driver rec against `file` (undefined ⇒ a sessionless newborn). A rec minted while the
  // view is blank becomes the blank's own pointer — the C5 identity the attach path keys off.
  function mintRec(file: string | undefined): DriverRec {
    const rec: DriverRec = { d: adapter.createDriver!(state.cwd, file), file, id: `new:${++recSeq}`, startedAt: Date.now() }
    drivers.add(rec)
    if (!state.file) blank = rec
    return rec
  }

  // Every bound driver paired with the id of the conversation it drives: the adapter's sessionId
  // once it lists the file, the rec's own until then — a conversation pi hasn't written yet (C7:
  // it creates a session's .jsonl only when its first message ends, measured, so a long thinking
  // turn lands nothing). `pending` is defined as the adapter not listing it, never a stat of our
  // own — the adapter owns what counts as a session, and that's the predicate resolveBindings
  // attaches on. One listing answers all three consumers: the picker union, `busy`, and attach.
  function recConversations(): { rec: DriverRec; sessionId: string; pending: boolean }[] {
    const bound = [...drivers].filter(r => r.file)
    if (!bound.length) return []                   // the common case pays no listing
    const listed = new Map(adapter.listSessionFiles(state.cwd).map(f => [f.file, f.sessionId]))
    return bound.map(rec => {
      const id = listed.get(rec.file!)
      return { rec, sessionId: id ?? rec.id, pending: id === undefined }
    })
  }

  // The pending conversations the picker lists. `prompt` is the gate: an unsent driver
  // (composerNew's newborn, the boot pre-warm) is a warm process, not yet a conversation.
  const pendingRecs = () => recConversations().filter(c => c.pending && c.rec.prompt !== undefined)

  async function disposeRec(rec: DriverRec) {
    drivers.delete(rec)
    if (blank === rec) blank = undefined
    try { await rec.d.dispose() } catch (err: unknown) { console.error('[composer] dispose:', errorMessage(err)) }
  }

  // Reap-at-agent_end (C2): the engine learns a background turn ended only from the driver's own
  // flags (no drain runs for unviewed files), so the sweep runs per poll. A non-viewed rec that is
  // neither streaming nor holding a queued follow-up buys nothing — the transcript already has
  // everything (C1) — so it's disposed; the same sweep reaps the idle driver a flip leaves behind
  // and abandoned newborns. Never a streaming rec (C6). A dead rec (error) is kept: it holds no
  // process, and its error must surface when its conversation is next viewed (C4).
  function sweepIdle() {
    const viewed = viewedRec()
    const pending = new Set(pendingRecs().map(c => c.rec))
    for (const rec of [...drivers]) {
      if (rec === viewed) continue
      // Reaping EOFs pi's stdin, and its first flush lands within the same tick as agent_end — so a
      // rec whose file hasn't appeared yet could be killed before it ever persists its turn.
      if (pending.has(rec)) continue
      if (rec.d.streaming || rec.d.queue || rec.d.error) continue
      void disposeRec(rec)
    }
  }

  // Bind each rec to the file its driver reports — first resolution and rebinds alike (a fork or
  // clone moves the pi process to a new file; the driver's own get_state is the identity report,
  // never inference — C5). Also — the one case the mirror "creates" a
  // session — attach the blank view to its OWN newborn's file once the first entry lands on disk.
  // The gate is the blank pointer (C5), never "the view is blank and some driver has a resolved
  // file". Resolution goes through the adapter's listing so locks/preview keep working; pi reports
  // its file immediately but writes it only on the first entry, so the attach retries every call
  // while the view is blank (giving up on the first miss left the draft as a never-landing card).
  function resolveBindings() {
    for (const r of drivers) if (r.d.sessionFile && r.file !== r.d.sessionFile) r.file = r.d.sessionFile
    if (blank && !state.file && blank.file) {
      const sf = adapter.listSessionFiles(state.cwd).find(f => f.file === blank!.file)
      if (sf) attachTo(sf)                 // clears the blank pointer; the rec stays, now file-keyed
    }
    // Still no file: a blank view whose newborn has been sent to adopts that rec's identity, so the
    // conversation is named — and reachable from the picker — from the send rather than from the
    // flush (C7). everAttached rides along: the view is committed to a conversation now, so the
    // fresh-boot auto-attach can't steal it away to a session a terminal happens to write.
    if (blank && !state.file && blank.prompt !== undefined && state.sessionId !== blank.id) {
      resetTail(undefined, blank.id)
      state.everAttached = true
    }
  }

  // ── per-session locks (neutral: about mirror instances, not the agent) ──

  const locksDir = (cwd: string) => join(cwd, LOCKS_DIR)
  const lockPath = (cwd: string, sessionId: string) => join(locksDir(cwd), `${sessionId}.lock`)

  function isLockLive(cwd: string, sessionId: string): boolean {
    try {
      const p = lockPath(cwd, sessionId)
      if (Date.now() - statSync(p).mtimeMs >= LOCK_TTL_MS) return false
      // Our own PID doesn't block us: hot-reload wipes state but keeps the PID, so the prior lock is
      // still "ours" — without this we'd skip our own session.
      try {
        const pid = parseInt(readFileSync(p, 'utf8').trim(), 10)
        if (pid === process.pid) return false
        // A fresh lock left by a just-stopped mirror (or a crash) keeps its heartbeat mtime for up to
        // LOCK_TTL_MS, but its owner is gone — a dead lock, so the newest session isn't skipped when
        // you relaunch within 5s (the "2nd-newest gets selected" bug).
        if (!pidAlive(pid)) return false
      } catch { /* unreadable lock body — fall through to "live" */ }
      return true
    } catch { return false }                        // missing → not live
  }
  // Synchronous, so we own the lock the instant we decide to attach.
  function claimLock(cwd: string, sessionId: string) {
    if (!sessionId) return
    try {
      mkdirSync(locksDir(cwd), { recursive: true })
      writeFileSync(lockPath(cwd, sessionId), String(process.pid))
    } catch (err: unknown) {
      console.error('[lock] claim failed:', errorMessage(err))
    }
  }
  // One-time migration: the locks dir used to be `.claude-bulb/` (vestige of when the mirror was a
  // bulb). Drop the orphaned dotdir so it doesn't linger in users' projects. Best-effort.
  function removeLegacyRuntimeDir(cwd: string) {
    try { rmSync(join(cwd, '.claude-bulb'), { recursive: true, force: true }) } catch { /* best-effort */ }
  }
  // Boot housekeeping: drop dead lock files (liveness is the mtime check at runtime).
  function sweepStaleLocks(cwd: string) {
    const dir = locksDir(cwd)
    if (!existsSync(dir)) return
    let names: string[]
    try { names = readdirSync(dir) } catch { return }
    const now = Date.now()
    for (const n of names) {
      if (!n.endsWith('.lock')) continue
      const p = join(dir, n)
      try {
        const stat = statSync(p)
        if (now - stat.mtimeMs > LOCK_SWEEP_AGE_MS) unlinkSync(p)
      } catch { /* races / permissions — skip */ }
    }
  }

  // existsSync collapses every error to "absent" — a transient Windows stat failure (sharing
  // violation, AV/indexer lock) on a live file would then read as deletion. Only a confirmed ENOENT
  // counts as gone; any other error keeps the current attachment.
  function fileGone(file: string): boolean {
    try { statSync(file); return false }
    catch (err: unknown) { return (err as { code?: string }).code === 'ENOENT' }
  }

  // ── attachment ──

  // If attached and the file is still there, stay put and heartbeat the lock — never auto-flip to a
  // newer sibling (that independence is the whole point, and how two mirrors avoid hijacking each
  // other). Otherwise consult nextFileToAttach. Runs on every poll.
  function refreshActive() {
    const s = state
    if (s.file && !fileGone(s.file)) {
      claimLock(s.cwd, s.sessionId)
      return
    }
    const found = nextFileToAttach(s)
    if (found) attachTo(found)
  }

  function nextFileToAttach(s: State<E>): SessionFile | undefined {
    // Auto-attach ONLY on a fresh boot. Once we've ever attached, a vanished file means stay put — we
    // never silently hop to a different live session, whether the attachment was boot-blank or picked.
    if (s.everAttached) return undefined
    // A hot reload or same-PID restart wipes `state` back to a fresh boot. Without this, boot re-picks
    // the *newest* file, which is whichever sibling session most recently wrote — so a result landing
    // in another session silently steals the view. Our prior incarnation still holds a freshly-
    // heartbeated lock on the session we were pinned to, so resume that. A genuine relaunch is a new
    // PID with no own lock and correctly falls through to the newest unclaimed pick.
    return ownPinnedSession(s.cwd) ?? pickUnclaimedJsonl(s.cwd, () => true)
  }

  // The session this PID was pinned to before a state reset: the freshest lock whose body is our own
  // PID and whose mtime is still within LOCK_TTL (a live prior incarnation, not a stale leftover) and
  // whose session file still exists. undefined ⇒ no such pin.
  function ownPinnedSession(cwd: string): SessionFile | undefined {
    const dir = locksDir(cwd)
    if (!existsSync(dir)) return undefined
    let names: string[]
    try { names = readdirSync(dir) } catch { return undefined }
    let best: { sessionId: string; mtime: number } | undefined
    for (const n of names) {
      if (!n.endsWith('.lock')) continue
      try {
        const st = statSync(join(dir, n))
        if (Date.now() - st.mtimeMs >= LOCK_TTL_MS) continue           // stale ⇒ not a live prior incarnation
        if (parseInt(readFileSync(join(dir, n), 'utf8').trim(), 10) !== process.pid) continue
        if (!best || st.mtimeMs > best.mtime) best = { sessionId: n.slice(0, -'.lock'.length), mtime: st.mtimeMs }
      } catch { /* races / unreadable — skip */ }
    }
    if (!best) return undefined
    // Resolve the session id back to its file through the adapter (a file isn't always `<id>.jsonl`).
    const sf = adapter.listSessionFiles(cwd).find(f => f.sessionId === best!.sessionId)
    if (!sf || fileGone(sf.file)) return undefined
    return sf
  }

  // Newest session file with no live lock that also passes `extra`.
  function pickUnclaimedJsonl(cwd: string, extra: (f: SessionFile) => boolean): SessionFile | undefined {
    return adapter.listSessionFiles(cwd)
      .sort((a, b) => b.mtime - a.mtime)
      .find(f => !isLockLive(cwd, f.sessionId) && extra(f))
  }

  // Reset per-session tail state to a given binding (undefined file = the blank state).
  function resetTail(file: string | undefined, sessionId: string) {
    const s = state
    if (s.file) { try { unwatchFile(s.file) } catch {} }
    s.file = file
    s.sessionId = sessionId
    s.partial = ''
    s.offset = 0
    s.latest = { in: 0, out: 0, cached: 0, cacheCreate: 0 }
    s.latestModel = null                     // new session: drop the prior session's resolved model
    s.index = transcriptIndex(adapter)
    s.chainLastId = undefined
    clearBuffer(sessionId)
  }

  // A page replaying the buffer wipes its view at `cleared`, so nothing before it is ever shown:
  // drop it, or a long-lived mirror resends every session it ever showed (past V8's string cap).
  function clearBuffer(sessionId: string) {
    state.base += state.buffer.length
    state.buffer = [{ type: 'cleared' }, { type: 'session', sessionId }]
  }

  // Single chokepoint for committing to a session file. Every path to ATTACHED funnels through here.
  function attachTo(found: { sessionId: string; file: string }) {
    const s = state
    // The view is no longer blank, so no rec is reachable through the blank pointer: the newborn is
    // either the very rec being attached (found by file from here on) or abandoned to the sweep.
    blank = undefined
    leaveChild()
    sessionFile = found.file
    resetTail(found.file, found.sessionId)
    s.everAttached = true
    claimLock(s.cwd, found.sessionId)        // claim before the drain so siblings skip us
    drainAndWatch(found.file)
  }

  // Drain the newly-bound file and (re)arm its watcher, dropping any stale one left by a hot-reload
  // import. Shared by the attach path and the child swap, so the tail is armed the same way for both.
  function drainAndWatch(file: string | undefined) {
    drainFile()
    if (!file) return
    try { unwatchFile(file) } catch {}
    // Outside any RPC, so a throw here would end the process; the next change reads again.
    watchFile(file, { interval: 200 }, () => {
      try { drainFile() } catch (err) { console.error('[mirror] transcript read failed:', errorMessage(err)) }
    })
  }

  // Back to the blank state — naming nothing, view cleared. The next send spawns a sessionless
  // driver, whose file resolveBindings attaches once its first entry lands. everAttached stays true,
  // so the fresh-boot auto-attach can't steal the blank view back to the newest old session.
  function detachToBlank() {
    leaveChild()
    sessionFile = undefined
    resetTail(undefined, '')
  }

  function drainFile() {
    const s = state
    if (!s.file) return
    const fresh = readNew(s.file, s.offset)
    if (!fresh.text) return
    s.offset = fresh.offset
    s.partial += fresh.text
    // Index the whole batch first (no events yet) so we can find the latest leaf, then chain-walk to
    // decide extension vs divergence.
    const cut = s.partial.lastIndexOf('\n')
    if (cut < 0) return
    const latestId = s.index.add(s.partial.slice(0, cut).split('\n'), s.thread)
    s.partial = s.partial.slice(cut + 1)
    if (!latestId) return
    // Walk parent→root. If we pass chainLastId, the new entries extend what we've emitted (common
    // case). If not, a terminal /rewind forked off our leaf — clear and re-emit so the UI matches.
    const walked: E[] = []                                    // leaf → root order
    const { entries } = s.index
    let cur: E | undefined = entries.get(latestId)
    let foundPrev = false
    while (cur) {
      walked.push(cur)
      if (adapter.idOf(cur) === s.chainLastId) { foundPrev = true; break }
      const pid = adapter.parentOf(cur)
      cur = pid ? entries.get(pid) : undefined
    }
    if (foundPrev) {
      // walked[last] is the prior leaf, already emitted; the rest is new (root→leaf).
      for (let i = walked.length - 2; i >= 0; i--) emitLive(walked[i])
    } else {
      // Divergence — clear so we don't show dead branches / double-count. Skip on the first drain
      // after attach (attachTo already pushed a cleared).
      if (s.chainLastId !== undefined) {
        clearBuffer(s.sessionId)
        s.latest = { in: 0, out: 0, cached: 0, cacheCreate: 0 }
      }
      // Full emit (initial attach OR a rewind/error-fork divergence) is the ONLY path where an
      // orphaned branch can appear, so it's the only one that pays for fork detection. As each chain
      // entry is emitted, surface any of its non-sidechain children that aren't on the live chain.
      // (TB-LostMessage.md)
      const liveSet = new Set(walked.map(e => adapter.idOf(e)))
      const childrenByParent = indexChildren(entries)
      for (let i = walked.length - 1; i >= 0; i--) {
        emitLive(walked[i])
        surfaceForks(adapter.idOf(walked[i]), childrenByParent, liveSet)
      }
    }
    s.chainLastId = latestId
  }

  // parent id → its child entries, over the whole accumulated tree. Built once per full emit.
  function indexChildren(entries: Map<string, E>): Map<string, E[]> {
    const byParent = new Map<string, E[]>()
    for (const e of entries.values()) {
      const pid = adapter.parentOf(e)
      if (!pid) continue
      const arr = byParent.get(pid)
      if (arr) arr.push(e)
      else byParent.set(pid, [e])
    }
    return byParent
  }

  // A fork = a chain entry with >1 non-sidechain child. The child(ren) not on the live chain are
  // orphaned branches the agent abandoned (a /rewind, or an api_error sibling). Render each orphan
  // subtree and, if it holds real content, emit one collapsed stub at the parent's position.
  // (TB-LostMessage.md)
  function surfaceForks(parentId: string | undefined, childrenByParent: Map<string, E[]>, liveSet: Set<string | undefined>) {
    if (!parentId) return
    const kids = childrenByParent.get(parentId)
    if (!kids) return
    const nonSide = kids.filter(k => !adapter.isSidechain(k, state.thread))
    if (nonSide.length < 2) return                            // single child ⇒ no fork
    const orphanRoots = nonSide.filter(k => !liveSet.has(adapter.idOf(k)))
    if (!orphanRoots.length) return
    const events: Event[] = []
    let count = 0
    for (const root of orphanRoots) {
      const b = renderOrphanBranch(root, childrenByParent)
      events.push(...b.events)
      count += b.count
    }
    if (count > 0) state.buffer.push({ type: 'fork', atId: parentId, count, events })
  }

  // Render one orphaned subtree (the orphan root + all its non-sidechain descendants, chronological)
  // through the SAME display path the live chain uses (adapter.apply), into a private sink so it never
  // touches latest/latestModel/usage. Recovery noise is skipped first. `count` is the user/assistant
  // tally; 0 ⇒ the caller treats the branch as noise and drops it. (TB-LostMessage.md)
  function renderOrphanBranch(root: E, childrenByParent: Map<string, E[]>): { count: number; events: Event[] } {
    const collected: E[] = []
    const stack: E[] = [root]
    while (stack.length) {
      const e = stack.pop()!
      if (adapter.isSidechain(e, state.thread)) continue
      collected.push(e)
      const kids = childrenByParent.get(adapter.idOf(e) ?? '')
      if (kids) for (const k of kids) stack.push(k)
    }
    collected.sort((a, b) => (Date.parse(adapter.timestampOf(a) ?? '') || 0) - (Date.parse(adapter.timestampOf(b) ?? '') || 0))
    const events: Event[] = []
    for (const e of collected) {
      if (adapter.isRecoveryNoise(e)) continue               // typed error-recovery noise, not a turn
      events.push(...entryEvents(adapter, e, state.thread, state.sessionStartMs).events)   // sink + no state tracking
    }
    const count = events.reduce((n, ev) => n + (ev.type === 'user' || ev.type === 'assistant' ? 1 : 0), 0)
    return { count, events }
  }

  // Emit one entry on the LIVE chain: its events into the buffer, then — only here, never for an
  // orphan — the assistant's model + usage (so a dead branch never moves the watchdog / token chip).
  // Guarded: this runs inside the watchFile callback, so a malformed entry must not crash the process.
  function emitLive(entry: E) {
    // An entry OFF the rendered thread is not rendered. TB-Agent-Children.md assumed a transcript
    // file never mixes threads, which is true of CC and false of Codex: a sub-agent's rollout is a
    // FORK that opens with a copy of the parent's entire conversation before the child's own brief
    // and work (TB-Agent-Children-Codex.md). The adapter says which side of the seam an entry sits
    // on; where children are wholly their own file, isSidechain is constant false here and nothing
    // changes. The leaf scan already excludes off-thread entries, so this only catches the ones the
    // chain walks THROUGH on its way to the root.
    if (adapter.isSidechain(entry, state.thread)) return
    try {
      const { events, usage, model, cost } = entryEvents(adapter, entry, state.thread, state.sessionStartMs)
      for (const e of events) state.buffer.push(e)
      // The durable row for a driver-streamed message just landed — drop the ephemeral draft so the
      // bubble hands off to the transcript without overlap (TB-Agent-Composer.md, Invariant C1). The
      // drain only ever runs for the viewed file, so this targets the viewed rec alone — background
      // drafts die with their reap, and a flip-to drains before rendering, preserving the order.
      if (events.some(e => e.type === 'assistant')) viewedRec()?.d.clearCompletedDraft()
      // The same handoff for the user side: the echoed prompt drops when its durable row lands.
      if (events.some(e => e.type === 'user')) viewedRec()?.d.clearEcho()
      // The model this turn resolved to — overwrite, like usage: the latest resolution, not a history.
      if (model) state.latestModel = model
      // Overwrite, never accumulate: the chip shows the CURRENT context window (the last response's
      // usage), not a session sum. `cost` is the exception — the client sums the per-entry costs; an
      // entry with cost but no valid usage (an aborted turn) still ships one, riding the last counts.
      if (usage) state.latest = usage
      if (usage || cost) state.buffer.push({ type: 'usage', ...state.latest, cost })
    } catch (err) { console.error('[mirror] skipped malformed entry:', errorMessage(err)) }
  }

  // ── exported RPC surface (callable from the browser as tb.server.<name>) ──

  async function info() {
    // pid lets the breakouts UI exclude this host's own running server from the list.
    // `composer` is the capability flag the client gates the panel on — static per adapter
    // (TB-Agent-Composer.md): a missing binary surfaces as a first-send error, not a probe here.
    // `elsewhere` is the wrong-cwd diagnosis for the client's empty state.
    // Summary is advertised on every settled prose turn. Its click checks the cheap-model ladder
    // and, when no supported key is present, explains the small project-.env setup.
    // `children` is the same shape of capability flag as `composer` (TB-Agent-Children.md): static per
    // adapter, so a harness with no children never polls for a list that is always empty.
    return { cwd: state.cwd, pid: process.pid, composer: !!adapter.createDriver, children: !!adapter.listChildren, elsewhere: await sessionsElsewhere() }
  }

  // Wrong-cwd diagnosis (TB-Agent-Mirror.md): zero sessions for this cwd while an ancestor INSIDE
  // the repo has some is the signature of a subfolder launch (sessions key by exact cwd). Bounded by
  // the git toplevel — above it, ancestor history (a sibling project's parent dir) proves nothing,
  // so a genuinely-fresh project is never pointed at unrelated sessions.
  async function sessionsElsewhere(): Promise<{ dir: string; count: number } | undefined> {
    if (adapter.listSessionFiles(state.cwd).length) return undefined
    const top = await repoRoot()
    if (!top) return undefined
    const topKey = resolve(top).toLowerCase()          // git prints forward slashes; compare normalized
    for (let dir = resolve(state.cwd); dir.toLowerCase() !== topKey; ) {
      const parent = dirname(dir)
      if (parent === dir) return undefined             // hit the drive root without meeting the toplevel
      dir = parent
      const count = adapter.listSessionFiles(dir).length
      if (count) return { dir, count }
    }
    return undefined
  }

  // The same diagnosis, once, in the terminal that launched — visible even if no browser opens.
  void sessionsElsewhere().then(h => {
    if (h) console.log(`No sessions for ${state.cwd} — ${h.count} exist for ${h.dir}. Launched from a subfolder? Relaunch from the project root.`)
  }).catch(() => {})

  // The mirror host's inline bulb-status forward (TB-Agent-Mirror-Inline.md, Iteration Invariant 7). The client
  // formats the line; we own the idempotency. console.log tees to `<pid>.log` (what `typebulb logs
  // <agent>` reads and `typebulb wait <agent>` wakes on); the dedup lives here, off the shared /__log
  // channel, so a refresh can't pile the line up.
  const inlineStatus = new InlineStatusDedup()
  async function logInlineStatus(tag: string, line: string) {
    // A child transcript's bulbs render, but their outcome never reaches the log
    // (TB-Agent-Children.md): nothing is waiting on a sub-agent's bulb, and the dedup key is
    // (name, version) per tag — so a parent and a child that both named a bulb `Chess` would land
    // in one tag and suppress each other's lines. The wake channel is the session's own.
    if (state.thread === 'child') return
    if (inlineStatus.accept(tag, line)) console.log(line)
  }

  // "The agent is mid-turn" is two predicates ANDed: the chain shape (adapter) and process liveness
  // (adapter), with a file-mtime fallback where liveness is unknowable from disk (Pi has no pid store).
  function sessionLive(): boolean {
    return sessionLiveOf(adapter, state.sessionId, state.cwd, state.file)
  }

  // The attached session's chain is mid-turn and its owner looks alive — a (possibly foreign)
  // harness working. Pass a materialized array, not entries.values(): an adapter may scan the
  // chain more than once, and a one-shot MapIterator would be exhausted after the first pass.
  function terminalTurnLive(): boolean {
    return adapter.chainWorking([...state.index.entries.values()]) && sessionLive()
  }

  // Pre-warm the viewed conversation's driver so the model pill shows what the composer WILL use,
  // before the first send.
  // The pill reads driverModel ?? latestModel; a fresh/empty session has no assistant turn on disk,
  // so both are null and the pill blanks until a send spawns the driver. composerNew already spawns
  // eagerly for exactly this reason (its boot get_state resolves the model) — the boot/attach path
  // did not. Gated so we never spawn needlessly: only when nothing shows from disk (latestModel is
  // null — a session with turns already has it) and no live (possibly foreign) turn we'd fork. A
  // no-spend get_state probe, one owned process, reaped on flip-away like any other idle driver.
  function prewarmDriver() {
    if (!adapter.createDriver || viewedRec()) return
    if (state.latestModel || terminalTurnLive()) return
    mintRec(state.file)
  }

  async function poll(cursor: number) {
    const s = state
    refreshActive()
    resolveBindings()
    prewarmDriver()
    sweepIdle()
    // latestModel rides the poll (not a menu open) so the switcher watchdog is live: the pill turns red
    // the instant a desynced turn lands on disk (TB-Agent-Switcher.md L1).
    // Driver slices are the VIEWED conversation's only (Invariant C4): every driver's ephemeral
    // state renders under its own session's view — the blank's newborn included, by identity (C5).
    const rec = viewedRec()
    // Reading a driver's dialog getter expires its stale requests — the poll is the expiry clock
    // (TB-Agent-Composer-Toolkit.md Piece 3) — so tick the background drivers' too; the viewed
    // one's clock is its read in the slice below.
    for (const r of drivers) if (r !== rec) void r.d.dialog
    // The one cross-conversation signal (C4): which conversations have a turn streaming, so the
    // picker can badge background work — a pending one under its own id, since the adapter has no
    // row to key it by. Nothing else about a background driver leaves its conversation.
    const busy = recConversations().filter(c => c.rec.d.streaming).map(c => c.sessionId)
    // One evaluation, two readers: `working` (any in-flight turn) and `foreign` (one we don't own).
    const turnLive = terminalTurnLive()
    const composer: ComposerPoll | undefined = adapter.createDriver
      ? {
          streaming: !!rec?.d.streaming,
          // The absence of a driver of ours, the same predicate `ensureDriver` refuses on. Decided
          // HERE because only this side knows that; the client's `working && !streaming` reading
          // inverted while one of our own accepted sends waited on a slow pi boot.
          foreign: !rec && turnLive,
          draft: rec?.d.draft ?? null,
          echo: rec?.d.echo ?? null,
          status: rec?.d.status ?? null,
          dialog: rec?.d.dialog ?? null,
          queue: rec?.d.queue ?? null,
          stats: rec?.d.stats ?? null,        // pi's own session totals (parity #5)
          model: rec?.d.model ?? null,        // the driver's configured model (next turn's)
          // A dead driver's error stays its conversation's too (C4) — it surfaces when viewed.
          error: rec?.d.error,
        }
      : undefined
    return {
      // A cursor behind `base` gets the whole buffer, which opens with `cleared`.
      events: s.buffer.slice(Math.max(0, cursor - s.base)),
      cursor: s.base + s.buffer.length,
      // The driver's own streaming flag (when its session is the viewed one) covers the long
      // single-message stream where the harness writes nothing to disk and the mtime fallback
      // alone would flicker the shimmer off mid-turn (TB-Agent-Composer.md).
      working: !!rec?.d.streaming || turnLive,
      latestModel: s.latestModel,
      // Which child the tail is on, so a page reload finds the pill wearing what the server is
      // actually draining rather than the transcript's identity going unnamed (TB-Agent-Children.md).
      child: s.child?.id ?? null,
      composer,
      busy,
    }
  }

  // ── the composer RPCs (TB-Agent-Composer.md) ──

  // Bind-or-create the VIEWED conversation's driver (Invariant C4: the user drives what they're
  // looking at, decided at gesture time — a turn streaming in another conversation is irrelevant;
  // conversations are independent). Reuses the live rec; replaces a dead one; refuses only when a
  // foreign terminal process owns the viewed session's in-flight turn.
  // Shared by composerSend and the spawn-permitted composerRpc path, so a recipe's fork/compact
  // gets exactly the guards a message send does.
  // Hands back the driver plus a `markSent` closed over its rec — the rec type itself stays private
  // to this closure, and the caller never has to re-derive which conversation it just drove.
  async function ensureDriver(): Promise<{ ok: true; d: AgentDriver; markSent: (text: string) => void } | { ok: false; error: string }> {
    refreshActive()
    resolveBindings()
    let rec = viewedRec()
    if (rec?.d.error && !rec.d.streaming) { await disposeRec(rec); rec = undefined }   // dead — replace
    if (!rec) {
      // Foreign-turn guard: the attached session's leaf is unresolved and its owner looks alive
      // (a terminal harness mid-turn). Driving now would fork its in-flight turn — refuse.
      if (terminalTurnLive()) {
        return { ok: false, error: 'the agent is mid-turn in a terminal — watch only' }
      }
      rec = mintRec(state.file)
    }
    const owner = rec
    return { ok: true, d: owner.d, markSent: (text: string) => { if (owner.prompt === undefined) owner.prompt = text } }
  }

  // Route a typed message to the driver. The ONE door for conversation (Toolkit T2) — composerRpc
  // cannot carry prompt/steer/follow_up. `followUp` = Alt+Enter: deliver after the turn ends.
  async function composerSend(text: string, opts?: { followUp?: boolean }) {
    if (!adapter.createDriver) return { ok: false, error: 'not supported' }
    const t = String(text ?? '').trim()
    if (!t) return { ok: false, error: 'empty message' }
    const r = await ensureDriver()
    if (!r.ok) return r
    const sent = await r.d.send(t, opts)
    // The first accepted message is what turns a warm process into a conversation (C7) — and its
    // preview until the transcript can supply one.
    if (sent.ok) r.markSent(t)
    return sent
  }

  // Answer a pending extension dialog (TB-Agent-Composer-Toolkit.md Piece 3). Dialogs ship only for
  // the viewed conversation (C4), so the answer targets its driver.
  async function composerUiRespond(id: string, resp: { value?: string; confirmed?: boolean; cancelled?: boolean }) {
    const rec = viewedRec()
    if (!rec) return { ok: false, error: 'no dialog pending' }
    return rec.d.respondUi(String(id ?? ''), resp ?? {})
  }

  // The allowlisted passthrough (TB-Agent-Composer-Toolkit.md Piece 4; the allowlist is the DRIVER's).
  // `spawn: true` (a palette execution — a user pick) may create the driver with send's guards;
  // `spawn: false` (a palette listing) never creates a process just to autocomplete.
  async function composerRpc(cmd: { type: string } & Record<string, unknown>, opts?: { spawn?: boolean }) {
    if (!adapter.createDriver) return { ok: false, error: 'not supported' }
    if (!cmd || typeof cmd.type !== 'string') return { ok: false, error: 'bad command' }
    if (opts?.spawn) {
      const r = await ensureDriver()
      if (!r.ok) return r
      return r.d.rpc(cmd)
    }
    const rec = viewedRec()
    if (!rec || rec.d.error) return { ok: false, error: 'not running' }
    return rec.d.rpc(cmd)
  }

  // Stop is view-scoped (C6): it aborts the VIEWED conversation's turn — deliberately aimed at what
  // the user is looking at; a background turn is stopped by flipping to it first.
  async function composerStop() {
    const rec = viewedRec()
    if (rec) { try { await rec.d.stop() } catch (err: unknown) { console.error('[composer] stop:', errorMessage(err)) } }
    return { ok: true }
  }

  // New conversation — always available, never destructive (C6): blank the view and eagerly spawn
  // its own sessionless newborn. No agent turn — but the boot get_state resolves the configured
  // model, so the pill never blanks between + and the first send (which reuses the newborn, held
  // by identity — C5). Whatever was running keeps running: a streaming driver becomes a background
  // conversation (busy badge; reaped at agent_end — C2), an idle one is reaped by the flip-away
  // sweep. Idempotent on an already-blank view with a live idle newborn (reuse, don't stack
  // spawns); a streaming newborn is abandoned to the background and a fresh one minted.
  async function composerNew() {
    if (!adapter.createDriver) return { ok: false, error: 'not supported' }
    resolveBindings()
    // Reuse an untouched newborn; one that has been sent to is a conversation of its own and must be
    // left running in the background instead — the whole point of C6, and re-pointing `blank` at a
    // fresh rec is what used to strand it (unlisted, because pi hadn't written its file yet).
    if (!state.file && blank && blank.prompt === undefined && !blank.d.streaming && !blank.d.error) return { ok: true }
    if (blank?.d.error) await disposeRec(blank)   // dead newborn: replace, don't reuse
    blank = undefined                             // a streaming one drops to background
    detachToBlank()                               // clears a file attachment or a pending identity alike
    mintRec(undefined)
    sweepIdle()                          // the flip-away reap of the old view's idle driver
    return { ok: true }
  }

  // The project's files. Fast path: git ls-files, tracked + untracked (--others, so files the
  // agent just created appear), gitignore respected (--exclude-standard). A non-git cwd falls back
  // to the adapter's own walker (pi: fd — the same binary its picker spawns); [] when that's absent.
  async function projectFiles(): Promise<string[]> {
    const gitOut = await git(['ls-files', '--cached', '--others', '--exclude-standard'], state.cwd).catch(() => null)
    return gitOut !== null ? gitOut.split('\n').filter(Boolean) : (await adapter.walkFiles?.(state.cwd)) ?? []
  }

  // Mtime-descending, so the files just touched float to the top.
  async function newestFirst(files: string[]): Promise<string[]> {
    const withMtime = await Promise.all(files.map(async f => {
      try { return { f, m: (await stat(join(state.cwd, f))).mtimeMs } } catch { return { f, m: 0 } }
    }))
    return withMtime.sort((a, b) => b.m - a.m).map(x => x.f)
  }

  // Project file list for the composer's @-mention picker.
  async function composerFiles(): Promise<string[]> {
    if (!adapter.createDriver) return []
    return newestFirst(await projectFiles())
  }

  // A name that is itself a relative path to a file: reaches the gitignored files the list leaves out.
  function isFileHere(name: string): boolean {
    if (!name || isAbsolute(name)) return false
    try { return statSync(join(state.cwd, name)).isFile() } catch { return false }
  }

  // The files a name in a reply can mean (TB-Agent-Mirror.md, the named-file link), newest first.
  // `search` is the link menu's filter: a ranked substring match over the whole project instead.
  async function findFiles(name: string, search = false): Promise<string[]> {
    const q = String(name ?? '').trim()
    const files = await projectFiles()
    if (search) return rankFilter(files, pathRank(q), 20)
    const here = isFileHere(q)
    if (here && /[\\/]/.test(q)) return [q.replace(/\\/g, '/')]
    const hits = namedFiles(files, q)
    if (here && !hits.length) hits.push(q)
    return (await newestFirst(hits)).slice(0, 20)
  }

  // Which of these names findFiles resolves: the ones the client draws as links.
  async function knownFiles(names: string[]): Promise<string[]> {
    if (!Array.isArray(names)) return []
    const known = nameIndex(await projectFiles())
    return names.slice(0, 2000).filter(n => typeof n === 'string' && (known(n) || isFileHere(n)))
  }

  // The serve.ts shutdown reap (same shape as the Claude switcher's shutdownSwitcher): every owned
  // process, streaming or not. Fire-and-forget safe; the driver's process-exit hook backstops.
  function shutdownComposer() { for (const rec of [...drivers]) void disposeRec(rec) }

  // Clipboard capture (TB-Agent-Composer-Toolkit.md Piece 6): the pasted payload becomes a file under
  // .typebulb/paste/ and the composer inserts its @-mention — never a wire-attached image.
  async function composerPaste(req: PasteRequest) {
    if (!adapter.createDriver) return { ok: false, error: 'not supported' }
    return savePaste(state.cwd, req)
  }

  // A pasted image read back for the transcript thumbnail. Deliberately NOT composer-gated: any
  // mirror can render a paste mention it encounters; readPaste refuses anything outside the dir.
  async function composerPasteRead(name: string) {
    return readPaste(state.cwd, String(name ?? ''))
  }

  // A prose turn's local Summary tab (TB-Agent-Mirror.md): one cheap-model call over its prose on the
  // reader's click. Like composerPasteRead, NOT composer-gated — every harness can expose the tab;
  // and render-only, so nothing here touches the transcript.
  async function summarizeTurn(text: string, userPrompt?: string) {
    return summarizeProse(String(text ?? ''), String(userPrompt ?? ''))
  }

  // The attached session's children, each with its state, as status and babysit read them.
  const attached = (kids = adapter.listChildren?.(state.cwd, state.sessionId) ?? []) => childrenWithState(adapter, state.cwd, state.sessionId, sessionFile, kids)

  // A child's Status view: its report, counted from the session's transcripts with no model call
  // (TB-Agent-Children.md), so the open view simply asks again as the child writes.
  async function childStatus(id: string) {
    const { reports: [report] } = await sessionStatus(adapter, state.cwd, attached(), id)
    return report ? { ok: true, report } : { ok: false, error: 'child not found' }
  }

  // ── the board (TB-Agent-Board.md) ──

  // The attached session's threads; with `full`, also its moving agents' Status reports and the rest
  // of its agents, for the board view. The pill's lazy tick asks without, which costs a stat per
  // file until one grows. Read from the session's own file whichever thread the view is on.
  async function board(full = false) {
    if (!state.sessionId || !sessionFile) return { threads: [], agents: [], others: [] }
    const kids = adapter.listChildren?.(state.cwd, state.sessionId) ?? []
    const { threads, briefs } = sessionThreads(adapter, state.cwd, state.sessionId, sessionFile, kids)
    // Only the board's cards show an ask's context, so the pill's tick goes without it.
    const bare = <T extends { context?: string } | undefined>(g: T): T => g?.context ? { ...g, context: undefined } : g
    if (!full) return { threads: threads.map(t => ({ ...t, ask: bare(t.ask), latest: bare(t.latest) })), agents: [], others: [] }
    const s = attached(kids)
    const moving = new Set(s.children.filter(c => c.state === 'running' || c.failing && c.state !== 'stopped').map(c => c.id))
    const { reports } = moving.size ? await sessionStatus(adapter, state.cwd, s, moving) : { reports: [] }
    const others = s.children.filter(c => !moving.has(c.id)).map(c => ({ id: c.id, name: childName(c), state: c.state, at: c.mtime, brief: briefs.get(c.id) ?? '' }))
    return { threads, agents: reports, others, ...adapter.startSession ? { handoff: handoffView(state.cwd, state.sessionId) } : {} }
  }

  // The user's stop on a chain of handoffs (TB-Agent-Handoff.md): the attached session starts no successor.
  async function stopHandoffs(on: boolean) {
    if (!state.sessionId) return { ok: false, error: 'no session attached' }
    setStopped(state.sessionId, !!on)
    return { ok: true }
  }

  // The owner's click on an ask: recorded for babysit and status, and logged as `[answer …]` for an
  // orchestrator's `wait agent`. It never writes into the session (Mirror Invariant 1a). Refused when
  // the ask has been closed or asked again since the page last read it.
  async function answerAsk(id: string, version: number, choice: AnswerChoice, note?: string) {
    if (!state.sessionId || !sessionFile) return { ok: false, error: 'no session attached' }
    const kids = adapter.listChildren?.(state.cwd, state.sessionId) ?? []
    const t = sessionThreads(adapter, state.cwd, state.sessionId, sessionFile, kids).threads.find(x => x.id === id)
    if (!t?.ask) return { ok: false, error: 'no such ask' }
    if (t.latest.kind !== 'Ask') return { ok: false, error: `already ${t.state}` }
    if (t.version !== version) return { ok: false, error: 'this ask has been asked again since; read it again' }
    const text = String(note ?? '').replace(/\s+/g, ' ').trim()
    if (!['accept', 'todo', 'discuss', 'note'].includes(choice)) return { ok: false, error: 'bad choice' }
    if (choice === 'accept' && !t.ask.recommend) return { ok: false, error: 'this ask has no recommendation' }
    if (choice === 'note' && !text) return { ok: false, error: 'empty note' }
    const a: Answer = { version, choice, at: Date.now(), ...choice === 'accept' ? { recommend: t.ask.recommend } : {}, ...text ? { note: text } : {} }
    saveAnswer(state.sessionId, id, a)
    console.log(answerLine(id, a))
    return { ok: true, answer: a }
  }

  // ── the schedule (TB-Agent-Schedule.md) ──

  // The attached session's plans, agents, context and checks lane; the client projects them at its own now.
  async function schedule(): Promise<ScheduleFacts> {
    if (!state.sessionId || !sessionFile) return { plans: [], agents: [], context: { points: [], tasks: 0 }, lanes: [], activity: [] }
    const machines = remoteFacts(Date.now())
    return { ...sessionSchedule(adapter, state.cwd, attached(), Date.now()), machine: machineFacts(), held: heldProcesses(state.cwd), memory: memoryFacts(state.cwd), cpu: cpuFacts(state.cwd),
      ...machines.length ? { machines } : {} }
  }

  // ── session picker ──

  // A session file's picker fields, re-read only when its mtime moves: every open re-read every
  // transcript, seconds in a project with hundreds. `at` is the row's time (lastEntryAt).
  const rowCache = new Map<string, { mtime: number; preview: string; at: number }>()
  function rowInfo(file: string, mtime: number): { preview: string; at: number } {
    const hit = rowCache.get(file)
    if (hit?.mtime === mtime) return hit
    const info = { mtime, preview: adapter.readPreview(file), at: lastEntryAt<E>(file, e => adapter.timestampOf(e)) ?? mtime }
    rowCache.set(file, info)
    return info
  }

  async function listSessions(): Promise<SessionRow[]> {
    // Asked ONCE for the whole list, not per row (adapter contract). undefined ⇒ this harness can't
    // say which sessions are mid-turn, and every row then shows no working cue.
    const working = adapter.sessionsWorking?.(state.cwd)
    const names = adapter.sessionNames?.()
    const onDisk = adapter.listSessionFiles(state.cwd)
      .map(({ sessionId, file, mtime }) => {
        const { preview, at } = rowInfo(file, mtime)
        return { sessionId, mtime: at, preview, working: working?.has(sessionId), name: names?.get(sessionId) }
      })
    // Union, not just the adapter's listing: an owned conversation is pickable from its first send,
    // so a turn started here and left to run is never unreachable while pi holds its file back (C7).
    const pending = pendingRecs().map(c => ({ sessionId: c.sessionId, mtime: c.rec.startedAt, preview: c.rec.prompt ?? '', pending: true }))
    return orderByDescending([...onDisk, ...pending], s => s.mtime)
  }

  // ── full-text session search ──

  // The searchable text of one transcript, display-cleaned through the adapter's searchText (the same
  // cleaning the chat renders through). Lazy in-memory cache keyed by mtime: the first query pays the
  // scan, repeats are instant, a changed file re-extracts alone. Pure parse, no inference (Invariant 1).
  const searchCache = new Map<string, { mtime: number; turns: SearchTurn[] }>()

  function searchTurns(file: string, mtime: number): SearchTurn[] {
    const hit = searchCache.get(file)
    if (hit && hit.mtime === mtime) return hit.turns
    const turns: SearchTurn[] = []
    let raw = ''
    try { raw = readFileSync(file, 'utf8') } catch { return [] }
    for (const line of raw.split('\n')) {
      if (!line.trim()) continue
      const e = adapter.parseEntry(line)
      if (!e) continue
      const text = adapter.searchText(e)
      if (text) turns.push({ text, lower: text.toLowerCase() })
    }
    searchCache.set(file, { mtime, turns })
    return turns
  }

  // Newest-first, so the cap keeps the most recent matching sessions.
  async function searchSessions(query: string): Promise<SessionRow[]> {
    const q = query.toLowerCase()
    const out: SessionRow[] = []
    let sessions = 0
    const working = adapter.sessionsWorking?.(state.cwd)
    const names = adapter.sessionNames?.()
    const files = adapter.listSessionFiles(state.cwd).map(f => ({ ...f, ...rowInfo(f.file, f.mtime) }))
    for (const { sessionId, file, mtime, preview, at } of orderByDescending(files, f => f.at)) {
      const own = searchHits(searchTurns(file, mtime), q)
      // Full-text IS the include-children gesture (TB-Agent-Children.md): what a session's agents did
      // is part of what the session did, and a child only appears when it matched, so the browse list
      // never grows. Pushed BEFORE their session row because the picker reverses for display, which
      // lands the parent above its own children.
      const kids = (adapter.listChildren?.(state.cwd, sessionId) ?? [])
        .map(c => ({ c, hit: searchHits(searchTurns(c.file, c.mtime), q) }))
        .filter(x => x.hit.hitCount)
      if (!own.hitCount && !kids.length) continue
      for (const { c, hit } of orderByDescending(kids, x => x.c.mtime))
        out.push({ sessionId, mtime: c.mtime, preview: childName(c), ...hit, child: { id: c.id, kind: c.kind, depth: c.depth } })
      // Same working cue as the browse list. Child rows above carry none: that dot would be their
      // parent's turn, not theirs.
      out.push({ sessionId, mtime: at, preview, working: working?.has(sessionId), name: names?.get(sessionId), ...own })
      // The cap counts SESSIONS, not rows: a session's matching children ride along with it, so
      // counting rows would let one heavily-delegated session spend the whole budget.
      if (++sessions >= SEARCH_MAX_SESSIONS) break
    }
    return out
  }

  async function attach(sessionId: string) {
    const s = state
    // A child's identity includes its parent, so a session switch leaves the child view
    // (TB-Agent-Children.md) — through the binding paths below, never before one is certain.
    const sf = adapter.listSessionFiles(s.cwd).find(f => f.sessionId === sessionId)
    if (!sf) {
      // One of ours that pi hasn't written yet: the view names it by the rec's own identity (C5)
      // until resolveBindings promotes it to a real attach on the flush. Flipping back to a pending
      // conversation is exactly what the picker union exists to make possible.
      const rec = pendingRecs().find(c => c.sessionId === sessionId)?.rec
      if (!rec) return { ok: false, error: 'session not found' }
      if (blank !== rec || s.sessionId !== rec.id) {
        blank = rec
        leaveChild()
        sessionFile = undefined
        resetTail(undefined, rec.id)
        s.everAttached = true
        sweepIdle()
      }
      return { ok: true }
    }
    if (sf.file === s.file) return { ok: true }
    attachTo(sf)
    // Rebind before the sweep: a driver that just moved itself (fork/clone) must be keyed by its
    // new file, or attaching TO that file would reap it as "idle, bound elsewhere".
    resolveBindings()
    // Navigation is never destructive (C6): a streaming driver keeps running as a background
    // conversation — flipping to it shows its live draft, and the composer there steers. Idle
    // drivers the flip leaves behind are reaped (C2); the next send there respawns, a cheap
    // spawn + get_state probe.
    sweepIdle()
    return { ok: true }
  }

  // ── child transcripts (TB-Agent-Children.md) ──

  // The session's children, each with its state; the pill orders them. The session id is the
  // parent's on both threads (Children Invariant 2), so the list reads the same whichever is on
  // screen — which is what lets the pill move between children without returning first.
  async function listChildren(): Promise<ChildRow[]> {
    if (!adapter.listChildren || !state.sessionId) return []
    return attached().children
  }

  // Swap the tail onto a child, keeping the session's identity: its id, its lock, its pid-store
  // liveness (Children Invariant 2). The child takes no lock of its own — refreshActive goes on
  // heartbeating `state.sessionId`, which the swap never touches.
  async function openChild(id: string) {
    const s = state
    if (!adapter.listChildren) return { ok: false, error: 'this harness has no child transcripts' }
    const c = adapter.listChildren(s.cwd, s.sessionId).find(x => x.id === id)
    if (!c) return { ok: false, error: 'child not found' }
    s.thread = 'child'
    s.child = c
    resetTail(c.file, s.sessionId)
    drainAndWatch(c.file)
    return { ok: true }
  }

  // Back to the session's own transcript. The parent re-emits in full, the cost an attach already
  // pays; a second tail state to make the return free would double the engine's tail machinery for
  // one keystroke.
  async function closeChild() {
    const file = sessionFile
    if (!leaveChild() || !file) return { ok: true }
    resetTail(file, state.sessionId)
    drainAndWatch(file)
    return { ok: true }
  }

  // Drop the child view without binding anything, for the paths about to bind a transcript of their
  // own (an attach, a detach to blank). Reports whether one was open.
  function leaveChild(): boolean {
    const s = state
    if (s.thread === 'main') return false
    s.thread = 'main'
    s.child = undefined
    return true
  }

  // ── boot housekeeping (after the closure is built so the attach drain reaches every helper) ──
  removeLegacyRuntimeDir(state.cwd)
  sweepStaleLocks(state.cwd)
  refreshActive()

  return { info, poll, logInlineStatus, listSessions, searchSessions, attach, listChildren, openChild, closeChild, composerSend, composerStop, composerNew, composerFiles, findFiles, knownFiles, composerUiRespond, composerRpc, composerPaste, composerPasteRead, summarizeTurn, childStatus, board, answerAsk, stopHandoffs, schedule, shutdownComposer }
}

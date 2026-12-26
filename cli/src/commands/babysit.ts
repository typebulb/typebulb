import { existsSync, mkdirSync, readFileSync, writeFileSync, rmSync } from 'fs'
import { join } from 'path'
import { loadEnv } from '../env.js'
import { typebulbHome } from '../serve/paths.js'
import { isAlive } from '../serve/serverRegistry.js'
import { callerScope, sessionToWatch, sessionChildren, sessionStatus, sessionSlowMs } from '../../agents/core/server/childReport.js'
import { sessionThreads } from '../../agents/core/server/board.js'
import { sessionBackground } from '../../agents/core/server/tagIndex.js'
import { sessionSchedule } from '../../agents/core/server/schedule.js'
import { babysitEvents, standingStreaks } from '../../agents/core/childStatus.js'
import { latestProjection, scheduleEvents } from '../../agents/core/plan.js'
import { heavyProcesses, heavyText } from '../../agents/core/server/processes.js'
import { machineAlarm, type LoadKind } from '../../agents/core/server/machine.js'
import { remoteEvents } from '../../agents/core/server/machines.js'
import { handoffEvents, inCharge } from '../../agents/core/server/handoff.js'
import { childAdapters } from './status.js'

const POLL_MS = 10_000
// Housekeeping, as `wait`'s cap is: an orphan whose parent is gone should not watch for ever.
const GIVE_UP_MS = 12 * 60 * 60_000
const TOOL = 'typebulb_babysit'

// A session's fired state, which is also its switch.
const stateFileOf = (sessionId: string) => join(typebulbHome(), 'babysit', `${sessionId}.json`)
/** Turn babysit on for a session a handoff started, before it has run a command of its own. */
export function babysitOn(sessionId: string) {
  const file = stateFileOf(sessionId)
  mkdirSync(join(file, '..'), { recursive: true })
  if (!existsSync(file)) writeFileSync(file, '[]')
}

/**
 * `typebulb babysit` — watch the calling session and stay silent until it needs the parent: a
 * sub-agent's idle stall, a call past the slow limit, a background call outliving its agent, a
 * failure streak, an agent past its time box (all in TB-Agent-Babysit.md), the user's answer to an ask
 * (TB-Agent-Board.md), or the plan parting from what runs (TB-Agent-Schedule.md). Then print what, one line each, and exit 0, which run in
 * the background is the parent's wake-up; it handles that and runs it again. A `slowMs` set is kept for
 * the session, and each poll reads it afresh, so a later `status --slow` applies. A condition fires once
 * while it lasts and again if it clears and comes back: what has fired is kept per session, so a
 * re-armed babysit resumes rather than repeating itself.
 *
 * Under a harness that starts it itself (Claude Code's Stop hook runs `babysit --hook` after each turn),
 * the command only turns it on for the session, and the hook's copy wakes with exit 2 and the lines on
 * stderr, so nothing is armed again.
 *
 * A harness whose agents a process exit cannot wake (Codex) wakes through its own host instead
 * (`adapter.wake`, TB-Agent-Codex.md § Waking through the app server): only for the caller's own
 * session, checked reachable before arming, and an event counts as fired only once the host accepts
 * the turn, so a failed delivery fires again on the next run.
 *
 * Exit 0: delivered. 1: cannot babysit here. 2: gave up after the cap. 3: the session has ended, so
 * nobody is left to wake. 4: an event was found but its wake was refused. 5: a newer babysit took
 * this session over (0 under the hook, where Claude Code shows any exit but 0 and 2 as a failed Stop hook).
 */
export async function runBabysit(mode: string | undefined, slowMs?: number, hook = false): Promise<void> {
  loadEnv(mode)
  const { caller, adapters } = childAdapters()
  // A harness that starts turns must know whose: never the newest session as a stand-in.
  const target = adapters.map(adapter => ({ adapter, ...(adapter.wake || hook ? callerScope : sessionToWatch)(adapter, process.cwd()) })).find(t => t.sessionId)
  if (!target?.sessionId) return fail(!adapters.length ? `Babysit isn't supported for ${caller} sessions.`
    : adapters.some(a => a.wake) ? "Can't babysit: your own session couldn't be identified in this project, and a wake goes to no other."
    : 'No session to babysit in this project.')
  const { adapter, sessionId, cwd } = target
  sessionSlowMs(sessionId, slowMs)
  if (adapter.wake) {
    const route = await adapter.wakeRoute!(sessionId)
    if (route.error) return fail(`Can't babysit: ${route.error}.`)
  }

  const dir = join(typebulbHome(), 'babysit')
  const stateFile = stateFileOf(sessionId)
  const lockFile = join(dir, `${sessionId}.lock`)
  const save = (keys: string[]) => { try { writeFileSync(stateFile, JSON.stringify(keys)) } catch {} }
  try { mkdirSync(dir, { recursive: true }) } catch {}
  // The session's fired state is also its switch: the hook's copy stands down for a session that never
  // ran the command, since a wake is a turn its user did not prompt.
  if (hook && !existsSync(stateFile)) return
  if (!hook && adapter.callerSessionId?.(cwd) === sessionId && adapter.startsBabysit?.(cwd)) {
    if (!existsSync(stateFile)) save([])
    console.log("Babysit is on for this session until it ends: Claude Code starts it after each of your turns, and a line from it wakes you when a sub-agent, the user's answer or the machine needs you. Nothing to arm again.")
    return
  }
  const replaced = takeLock(lockFile)
  let fired: string[] = []
  try { fired = JSON.parse(readFileSync(stateFile, 'utf8')) as string[] } catch {}
  if (replaced && !hook) console.error(`Took over from the babysit already watching this session (pid ${replaced}), which stops at its next check.`)
  if (!hook) console.error(`Babysitting session ${sessionId}: this exits with a line when a sub-agent or the user's answer needs you; run it again after handling that.`)

  const deadline = Date.now() + GIVE_UP_MS
  const alarm = machineAlarm()
  while (Date.now() < deadline) {
    // Checked before any event, so a babysit nobody waits on never consumes one. Only another pid
    // counts: a missing lock is one the filesystem refused, and this one watches unlocked.
    const holder = lockHolder(lockFile)
    if (holder !== undefined && holder !== process.pid) {
      if (hook) end(0)
      end(5, 'A newer babysit took over this session.')
    }
    if (adapter.sessionEnded?.(sessionId, cwd)) end(3, 'The session this babysits has ended.')
    // Read afresh: the copy this one replaced may have fired while both ran, and what it said isn't said twice.
    try { fired = JSON.parse(readFileSync(stateFile, 'utf8')) as string[] } catch {}
    const s = sessionChildren(adapter, cwd, sessionId)
    const { reports } = await sessionStatus(adapter, cwd, s)
    // The session's tags, read incrementally across polls: an owner's answer on the board wakes it.
    const { threads } = sessionThreads(adapter, cwd, sessionId, s.file, s.children)
    // A parent waiting on a background call of its own is woken when it ends, so it is not stalled
    // either. A call from before the live process started is dead (every child carries the session's start).
    const since = s.children[0]?.liveSince
    const midTurn = !!adapter.sessionsWorking?.(cwd)?.has(sessionId)
    const parentBusy = midTurn || s.live && sessionBackground(adapter, s.file).some(at => since === undefined || (at ?? 0) >= since)
    const events = babysitEvents(reports, Date.now(), parentBusy, sessionSlowMs(sessionId), threads)
    // The schedule is for the session in charge: a successor reading in, or one that has passed control, is
    // woken about its own agents but never for want of a plan or of agents.
    if (inCharge(sessionId) !== sessionId) events.delete('idle')
    else {
      const plan = latestProjection(sessionSchedule(adapter, cwd, s, Date.now()), Date.now())
      if (plan) for (const [k, t] of scheduleEvents(plan, threads.some(t => t.state === 'open'))) events.set(k, t)
    }
    for (const [k, t] of handoffEvents(adapter, cwd, sessionId, Date.now())) events.set(k, t)

    // The project's heavy processes, read only when a wake needs them: idle isn't idle while they run.
    let heavy: Awaited<ReturnType<typeof heavyProcesses>> | undefined
    const heaviest = async () => heavy ??= await heavyProcesses(cwd)
    if (events.has('idle') && !fired.includes('idle') && (await heaviest()).length) events.delete('idle')
    // The machine's load: a global fact, so it fires whatever the parent is doing, naming what's behind it.
    const machine = alarm(Date.now())
    for (const k of machine.firing) events.set(`machine:${k}`, fired.includes(`machine:${k}`) ? ''
      : machine.line(k, (hs => hs.length ? `Heaviest in ${cwd}: ${heavyText(hs, 3)}.` : "None of it is this project's processes.")(await heaviest())))
    // The machines a project names (TB-Agent-Machines.md): one down a full minute, and its return once that has woken.
    // Read before the cleared keys leave the fired list, so the return is still seen as one.
    const remote = remoteEvents(Date.now(), fired)
    for (const [k, t] of remote.events) events.set(k, fired.includes(k) ? '' : t)
    const streaks = standingStreaks(reports)
    const held = (key: string) => key.startsWith('machine:') && machine.held(key.slice(8) as LoadKind) || remote.held(key) || streaks.has(key)
    // What stays fired besides what still stands: an alarm not yet cleared.
    const kept = (keys: string[]) => [...new Set([...keys, ...fired.filter(held)])]
    // Answers lead: the highest-value event shouldn't sit among the others.
    const fresh = [...events].filter(([key]) => !fired.includes(key)).sort(([a], [b]) => Number(b.startsWith('answer:')) - Number(a.startsWith('answer:')))
    // A condition that has cleared leaves the list, so its return fires again. A fired stall stays
    // while the parent is busy: its turn handling the wake hides the stall without ending it, and
    // dropping it there made every re-arm fire the same notice again.
    if (!fresh.length) { fired = fired.filter(k => events.has(k) || k === 'idle' && parentBusy || held(k)); save(fired) }
    else {
      // Replaced while it looked: the newer copy finds the same event and says it.
      if (![undefined, process.pid].includes(lockHolder(lockFile))) continue
      const text = fresh.map(([, t]) => t).join('\n')
      if (adapter.wake) {
        // When it was seen and when the host took it, apart: a slow wake is then placeable.
        console.error(`detected ${new Date().toISOString()}`)
        try { await adapter.wake(sessionId, TOOL, text) } catch (e) {
          // Undelivered: left unfired, so the next run tries it again.
          save(kept([...events.keys()].filter(k => !fresh.some(([f]) => f === k))))
          console.log(text)
          end(4, `Not delivered: ${e instanceof Error ? e.message : e}`)
        }
        console.error(`accepted ${new Date().toISOString()}`)
      }
      save(kept([...events.keys()]))
      // The hook's exit 2 is the wake, and its stderr is what the session is shown.
      if (hook) end(2, `typebulb babysit, your session's watcher, reports:\n${text}`)
      console.log(text)
      end(0)
    }
    await new Promise(r => setTimeout(r, POLL_MS))
  }
  // Quietly under the hook, where exit 2 would wake the session to say nothing happened.
  if (hook) end(0)
  // A harness woken through its host would otherwise just go quiet: say so, so it can re-arm.
  if (adapter.wake) await adapter.wake(sessionId, TOOL, 'typebulb babysit stopped after 12 hours with nothing to report; run it again to keep watching.').catch(() => {})
  end(2, 'Nothing needed attention; gave up.')
}

function fail(message: string) {
  console.error(message)
  process.exitCode = 1
}

function end(code: number, message?: string): never {
  if (message) console.error(message)
  process.exit(code)
}

// One babysit per session, so two cannot consume each other's events, and the newest wins: it is the
// one its parent is waiting on, where an older one may be an orphan whose exit wakes nobody (CC's
// TaskStop can kill the shell and leave node running). No process ancestry tells an orphan apart:
// under CC's background Bash the shells above node exit or re-parent while the command runs. The
// holder it replaces sees the lock is no longer its own at its next check and exits. The lock goes
// when its holder exits, however it exits. Returns the pid it took over from, if one was alive. A
// filesystem that refuses the lock leaves babysit watching unlocked, as before.
function takeLock(file: string): number | undefined {
  try { mkdirSync(join(file, '..'), { recursive: true }) } catch {}
  const held = lockHolder(file)
  try { writeFileSync(file, String(process.pid)) } catch {}
  process.on('exit', () => { try { if (lockHolder(file) === process.pid) rmSync(file) } catch {} })
  return held && held !== process.pid && isAlive(held) ? held : undefined
}

// The pid a lock names; undefined for a missing or unreadable lock.
function lockHolder(file: string): number | undefined {
  try { return Number(readFileSync(file, 'utf8')) || undefined } catch { return undefined }
}

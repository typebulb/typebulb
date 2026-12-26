import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'fs'
import { basename, join } from 'path'
import { typebulbHome } from '../serve/paths.js'
import { isAlive } from '../serve/serverRegistry.js'
import { callerScope } from '../../agents/core/server/childReport.js'
import { handoffFrom, handoffLimit, handoffsUsed, handoffState, handoffTo, isStopped, saveHandoff, successorPrompt, type Handoff } from '../../agents/core/server/handoff.js'
import type { AgentAdapter } from '../../agents/core/server/adapter.js'
import { babysitOn } from './babysit.js'
import { childAdapters } from './status.js'

/**
 * `typebulb handoff "<opening prompt>"` starts the calling orchestrator's successor, `--pass` gives it
 * control, and bare it prints who is in charge as JSON (TB-Agent-Handoff.md).
 *
 * Never `loadEnv` here: the successor inherits this environment, and an API key from the project's `.env`
 * would move it off the user's subscription.
 */
export async function runHandoff(prompt: string | undefined, pass = false): Promise<void> {
  const { caller, adapters } = childAdapters()
  const target = adapters.map(adapter => ({ adapter, ...callerScope(adapter, process.cwd()) })).find(t => t.sessionId)
  if (prompt === undefined && !pass) {
    console.log(JSON.stringify(handoffState(target?.cwd ?? process.cwd(), target?.sessionId)))
    return
  }
  if (!target?.sessionId) return fail(caller ? `Handoff isn't supported for ${caller} sessions.` : 'Run handoff from inside the session that hands off.')
  const { adapter, sessionId, cwd } = target
  if (!adapter.startSession) return fail(`Handoff isn't supported for ${caller} sessions.`)
  if (pass) return passControl(adapter, sessionId, cwd)

  const text = (prompt === '-' ? readFileSync(0, 'utf8') : prompt!).trim()
  if (!text) return fail('Give the successor its opening prompt: typebulb handoff "<prompt>"')
  const release = lock(sessionId)
  if (!release) return fail('A handoff from this session is already under way.')
  try { await start(adapter, sessionId, cwd, text) } finally { release() }
}

async function start(adapter: AgentAdapter, from: string, cwd: string, prompt: string): Promise<void> {
  const file = (id: string) => adapter.listSessionFiles(cwd).find(f => f.sessionId === id)?.file
  const before = handoffFrom(from)
  if (before?.to) {
    const f = file(before.to)
    const dead = adapter.sessionEnded?.(before.to, cwd) && !(f && adapter.handoffFacts!(f).replied)
    if (!dead || before.passedAt) return started(before, 'Already started')
  }
  const limit = handoffLimit(cwd)
  const into = handoffTo(from)
  if (into && !into.passedAt) return fail(`"${into.fromName}" is still in charge, so this session has nothing to hand off yet.`)
  if (!limit) return fail('Handoffs are off: the user sets how many may run without them, as TB_HANDOFFS=<n> in .env.local. Ask them; never set it yourself.')
  if (isStopped(from)) return fail('The user stopped handoffs after this session, on the board. Finish, and leave the next session to them.')
  const used = handoffsUsed(adapter, cwd, from)
  if (used >= limit) return fail(`${used} of ${limit} handoffs have run since the user last wrote. Post an ask on the board; once they answer, run this again.`)
  const own = file(from)
  const mode = own && adapter.handoffFacts!(own).mode
  if (!mode) return fail("Can't read this session's permission mode, so no successor was started: it must never run with a looser one.")

  // Recorded before it starts: a rerun after a crash looks for this name first.
  const retry = before && !before.to
  const fromName = adapter.sessionNames?.().get(from) ?? from
  const now = new Date()
  const h: Handoff = retry ? before : { from, fromName, cwd, startedAt: now.getTime(),
    name: `${basename(cwd)}-${String(now.getHours()).padStart(2, '0')}${String(now.getMinutes()).padStart(2, '0')}-${from.slice(0, 4)}` }
  try {
    let to = retry ? await adapter.sessionNamed!(h.name) : undefined, note: string | undefined
    if (!to) {
      saveHandoff(h)
      note = await adapter.startSession!({ cwd, name: h.name, mode, prompt: successorPrompt(prompt, fromName, from, used + 1, limit) })
      for (let i = 0; i < 15 && !(to = await adapter.sessionNamed!(h.name)); i++) await new Promise(r => setTimeout(r, 1000))
    }
    if (!to) return fail(`Started "${h.name}", but it isn't listed yet. Run this again to finish; it won't start a second.`)
    babysitOn(to)
    saveHandoff({ ...h, to })
    started({ ...h, to }, 'Started', ` (handoff ${used + 1} of ${limit})`)
    if (note) console.log(note)
  } catch (e) {
    fail(`Couldn't start the successor: ${e instanceof Error ? e.message : e}. Running this again is safe.`)
  }
}

function started(h: Handoff, verb: string, count = '') {
  console.log(`${verb} "${h.name}"${count}. The user opens it with: claude attach ${h.to!.slice(0, 8)}`)
  console.log(h.passedAt ? 'It is in charge.' : 'You are still in charge. It will send you its plan: correct it, then run `typebulb handoff --pass`.')
}

function passControl(adapter: AgentAdapter, from: string, cwd: string) {
  const h = handoffFrom(from)
  if (!h?.to) return fail('No successor to pass control to: start one with typebulb handoff "<opening prompt>".')
  if (h.passedAt) { console.log(`"${h.name}" is already in charge.`); return }
  const f = adapter.listSessionFiles(cwd).find(x => x.sessionId === h.to)?.file
  if (!f || !adapter.handoffFacts!(f).replied) return fail(`"${h.name}" has not replied yet, so you are still in charge.`)
  if (adapter.sessionEnded?.(h.to, cwd)) return fail(`"${h.name}" is not running, so you are still in charge. The user can open it with: claude attach ${h.to.slice(0, 8)}`)
  saveHandoff({ ...h, passedAt: Date.now() })
  console.log(`"${h.name}" is in charge. Start nothing new: finish what you have running, send it the results, and answer its questions.`)
}

// One handoff command per session at a time. A lock whose process is gone is taken over.
function lock(sessionId: string): (() => void) | undefined {
  const file = join(typebulbHome(), 'handoffs', `${sessionId}.lock`)
  mkdirSync(join(file, '..'), { recursive: true })
  for (let i = 0; i < 2; i++) {
    try { writeFileSync(file, String(process.pid), { flag: 'wx' }); return () => rmSync(file, { force: true }) } catch {}
    let holder = 0
    try { holder = Number(readFileSync(file, 'utf8')) } catch {}
    if (holder && isAlive(holder)) return undefined
    rmSync(file, { force: true })
  }
  return undefined
}

function fail(message: string) {
  console.error(message)
  process.exitCode = 1
}

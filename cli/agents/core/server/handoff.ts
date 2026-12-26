import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'fs'
import { join } from 'path'
import type { AgentAdapter } from './adapter.js'
import { readAnswers } from './board.js'
import { clock, formatDuration as mins } from '../format.js'
import { readEnvVar, typebulbHome } from '../../../src/servers.js'

// An orchestrator's handoff to the successor it started (TB-Agent-Handoff.md): one record per outgoing
// session, kept beside `babysit/` and `answers/`. No process holds it, so a restart loses nothing.

export interface Handoff {
  from: string
  fromName: string
  cwd: string
  /** The successor's name, recorded before it starts, so a rerun finds it instead of starting another. */
  name: string
  startedAt: number
  to?: string
  passedAt?: number
  /** Control moved because the outgoing session ended without passing it. */
  lapsed?: boolean
}

const QUIET_MS = 5 * 60_000
const dir = () => join(typebulbHome(), 'handoffs')
const recordFile = (from: string) => join(dir(), `${from}.json`)
const stopFile = (sessionId: string) => join(dir(), `${sessionId}.stop`)
const read = (file: string): Handoff | undefined => { try { return JSON.parse(readFileSync(file, 'utf8')) as Handoff } catch { return undefined } }

function records(): Handoff[] {
  let names: string[]
  try { names = readdirSync(dir()) } catch { return [] }
  return names.filter(n => n.endsWith('.json')).flatMap(n => read(join(dir(), n)) ?? [])
}

export const handoffFrom = (sessionId: string) => read(recordFile(sessionId))
export const handoffTo = (sessionId: string) => records().find(h => h.to === sessionId)

export function saveHandoff(h: Handoff) {
  mkdirSync(dir(), { recursive: true })
  writeFileSync(recordFile(h.from), JSON.stringify(h, null, 2) + '\n')
}

/** The user's stop on the board: this session starts no successor. */
export const isStopped = (sessionId: string) => existsSync(stopFile(sessionId))
export function setStopped(sessionId: string, on: boolean) {
  mkdirSync(dir(), { recursive: true })
  if (on) writeFileSync(stopFile(sessionId), '')
  else rmSync(stopFile(sessionId), { force: true })
}

/** How many handoffs may run with no word from the user: `TB_HANDOFFS`, 0 when unset or no whole number. */
export function handoffLimit(cwd: string): number {
  const n = Number(readEnvVar('TB_HANDOFFS', cwd))
  return Number.isInteger(n) && n > 0 ? n : 0
}

const factsOf = <E>(adapter: AgentAdapter<E>, cwd: string, sessionId: string) => {
  const f = adapter.listSessionFiles(cwd).find(x => x.sessionId === sessionId)
  return f && adapter.handoffFacts ? { ...adapter.handoffFacts(f.file), mtime: f.mtime } : undefined
}

/** The chain's handoffs since the user's last word in any of its sessions: a prompt they typed or an answer
 *  on the board. A successor's opening prompt is recorded as typed, and is not one. */
export function handoffsUsed<E>(adapter: AgentAdapter<E>, cwd: string, sessionId: string): number {
  const starts: number[] = [], seen = new Set<string>()
  let word = 0
  for (let id: string | undefined = sessionId; id && !seen.has(id);) {
    seen.add(id)
    const h = handoffTo(id)
    const spoke = (factsOf(adapter, cwd, id)?.spoke ?? []).slice(h ? 1 : 0)
    word = Math.max(word, ...spoke, ...Object.values(readAnswers(id)).map(a => a.at))
    if (h) starts.push(h.startedAt)
    id = h?.from
  }
  return starts.filter(t => t > word).length
}

/** The project's prompt whole, then what only typebulb knows. */
export const successorPrompt = (prompt: string, fromName: string, from: string, n: number, limit: number) => `${prompt}

---
From typebulb, which started this session: you are the successor of the session "${fromName}", id ${from} (handoff ${n} of ${limit} since the user last wrote). It is still in charge. Read in, send it your plan as a message, and correct the plan by its answer. Start no work and change no files until control is yours: a line from \`typebulb babysit\`, already on for this session, tells you when.`

/** What babysit wakes either end of a handoff with. A successor whose outgoing session ended without passing
 *  control takes it here, once that session has been quiet for QUIET_MS. */
export function handoffEvents<E>(adapter: AgentAdapter<E>, cwd: string, sessionId: string, now: number): Map<string, string> {
  const out = new Map<string, string>()
  const mine = handoffFrom(sessionId)
  if (mine?.lapsed) out.set('handoff-lapsed', `Handoff: this session had ended, so control went to "${mine.name}". Start no new work.`)
  else if (mine?.to) {
    const f = factsOf(adapter, cwd, mine.to)
    if (!f?.replied) {
      const why = f?.error ? ` Its last line is an error: ${f.error}` : ''
      if (now - mine.startedAt >= QUIET_MS) out.set('handoff-silent', `Handoff: "${mine.name}" has not replied ${mins(now - mine.startedAt)} after it started.${why}`)
    }
  }
  let into = handoffTo(sessionId)
  if (into && !into.passedAt && adapter.sessionEnded?.(into.from, cwd) && now - (factsOf(adapter, cwd, into.from)?.mtime ?? 0) >= QUIET_MS) {
    into = { ...into, passedAt: now, lapsed: true }
    saveHandoff(into)
  }
  if (into?.passedAt) out.set('handoff-passed', into.lapsed
    ? `Handoff: "${into.fromName}" ended without passing control, so you are in charge. Check what it left unfinished before starting new work.`
    : `Handoff: "${into.fromName}" passed you control. You are in charge.`)
  return out
}

/** The session in charge of the chain `sessionId` belongs to. */
export function inCharge(sessionId: string): string {
  const seen = new Set<string>()
  let id = sessionId
  for (let h = handoffFrom(id); h?.passedAt && h.to && !seen.has(id); h = handoffFrom(id)) { seen.add(id); id = h.to }
  const into = handoffTo(id)
  return into && !into.passedAt ? into.from : id
}

const samePath = (a: string, b: string) => process.platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b
/** Who is in charge, for a project's own scripts: of the caller's chain, or outside a session the project's latest. */
export function handoffState(cwd: string, own?: string): { inCharge: { session: string; name?: string } | null; readingIn: { session: string; name: string } | null; limit: number } {
  const latest = own ?? records().filter(h => samePath(h.cwd, cwd)).sort((a, b) => b.startedAt - a.startedAt)[0]?.from
  const id = latest && inCharge(latest)
  const next = id ? handoffFrom(id) : undefined
  return {
    inCharge: id ? { session: id, name: handoffTo(id)?.name ?? next?.fromName } : null,
    readingIn: next?.to ? { session: next.to, name: next.name } : null,
    limit: handoffLimit(cwd),
  }
}

/** Status's line for a session in a chain. */
export function handoffLine(sessionId: string): string | undefined {
  const mine = handoffFrom(sessionId), into = handoffTo(sessionId)
  if (mine?.passedAt) return `Handoff: control passed to "${mine.name}" at ${clock(mine.passedAt)}.`
  if (mine?.to) return `Handoff: "${mine.name}" is reading in; you are in charge until \`typebulb handoff --pass\`.`
  if (into) return into.passedAt ? `Handoff: in charge since ${clock(into.passedAt)}, after "${into.fromName}".` : `Handoff: "${into.fromName}" is still in charge.`
  return undefined
}

export interface HandoffView { next?: { id: string; name: string; passed: boolean }; previous?: { id: string; name: string; passed: boolean }; stopped?: boolean }
/** The board's part: the sessions either side, and the stop control where this session may still hand off. */
export function handoffView(cwd: string, sessionId: string): HandoffView | undefined {
  const mine = handoffFrom(sessionId), into = handoffTo(sessionId)
  const view: HandoffView = {
    ...mine?.to ? { next: { id: mine.to, name: mine.name, passed: !!mine.passedAt } } : {},
    ...into ? { previous: { id: into.from, name: into.fromName, passed: !!into.passedAt } } : {},
    ...!mine && handoffLimit(cwd) ? { stopped: isStopped(sessionId) } : {},
  }
  return Object.keys(view).length ? view : undefined
}

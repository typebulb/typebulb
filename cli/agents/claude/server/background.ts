import { spawn } from 'child_process'
import { randomUUID } from 'crypto'
import { readFileSync } from 'fs'
import { basename } from 'path'

// Claude Code's half of a handoff (TB-Agent-Handoff.md): its background sessions, and what a transcript
// says of who spoke and in which permission mode.

// CC names its own binary to the shells it runs; anything else there (a node running a script) is not it.
const claudeBin = () => {
  const own = process.env.CLAUDE_CODE_EXECPATH
  return own && /^claude(\.exe)?$/i.test(basename(own)) ? own : 'claude'
}

// Settles on exit, not on the pipes closing: a background service CC starts may keep them open.
function claude(args: string[], cwd?: string, timeout = 60_000): Promise<string> {
  return new Promise((resolve, reject) => {
    const p = spawn(claudeBin(), args, { cwd, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'], timeout })
    let out = '', err = ''
    p.stdout.on('data', d => { out += d })
    p.stderr.on('data', d => { err += d })
    p.on('error', reject)
    p.on('exit', code => setTimeout(() => code === 0 ? resolve(out) : reject(new Error((err || out).trim() || `claude exited ${code}`)), 50))
  })
}

// Edits land in the project folder, where the outgoing session worked, not in a worktree of its own.
const IN_PLACE = JSON.stringify({ worktree: { bgIsolation: 'none' } })

const CODE_MODE = 'CLAUDE_CODE_EXPERIMENTAL_CODE_MODE'

// CC gives a new background job no Code Mode, but a session that has it keeps it when resumed as one. So
// where the outgoing session's settings turn it on, a one-line print turn creates the session first.
async function codeModeSession(o: { cwd: string; mode: string }): Promise<string> {
  const id = randomUUID()
  await claude(['-p', '--session-id', id, '--permission-mode', o.mode, '--settings', JSON.stringify({ env: { [CODE_MODE]: '1' } }),
    '--', 'typebulb is creating this session. Reply with OK and nothing else; your opening prompt comes next.'], o.cwd, 120_000)
  return id
}

/** Resolves to what the outgoing session should be told, if anything. */
export async function startBackground(o: { cwd: string; name: string; mode: string; prompt: string }): Promise<string | undefined> {
  let id: string | undefined, note: string | undefined
  if (process.env[CODE_MODE] === '1') try { id = await codeModeSession(o) } catch (e) {
    note = `It has no Code Mode, only the ordinary tools: ${(e instanceof Error ? e.message : String(e)).slice(-200)}`
  }
  await claude([...id ? ['--resume', id] : [], '--bg', '--name', o.name, '--permission-mode', o.mode, '--settings', IN_PLACE, '--', o.prompt], o.cwd)
  return note
}

export async function backgroundNamed(name: string): Promise<string | undefined> {
  const all = JSON.parse(await claude(['agents', '--json', '--all'])) as { name?: string; sessionId?: string }[]
  return all.find(a => a.name === name)?.sessionId
}

// The transcript's word for each mode, as `--permission-mode` takes it.
const MODES: Record<string, string> = { default: 'manual', manual: 'manual', plan: 'plan', dontAsk: 'dontAsk', acceptEdits: 'acceptEdits', auto: 'auto', bypassPermissions: 'bypassPermissions' }

interface Line { type?: string; entrypoint?: string; timestamp?: string; permissionMode?: string; isApiErrorMessage?: boolean; origin?: { kind?: string }; attachment?: { type?: string; origin?: { kind?: string } }; message?: { content?: string | { type?: string; text?: string }[] } }

export function transcriptFacts(file: string): { mode?: string; spoke: number[]; replied: boolean; error?: string } {
  let mode: string | undefined, error: string | undefined, replied = false
  const spoke: number[] = []
  let text = ''
  try { text = readFileSync(file, 'utf8') } catch {}
  for (const raw of text.split('\n')) {
    // Most of a long transcript is tool results, which say none of this.
    if (!/"permissionMode"|"origin"|"type":"assistant"/.test(raw)) continue
    let e: Line
    try { e = JSON.parse(raw) as Line } catch { continue }
    if (e.permissionMode) mode = MODES[e.permissionMode]
    // A message typed mid-turn is an attachment; the rest are user entries.
    const typed = e.type === 'user' ? e.origin : e.type === 'attachment' && e.attachment?.type === 'queued_command' ? e.attachment.origin : undefined
    if (typed?.kind === 'human' && e.timestamp) spoke.push(Date.parse(e.timestamp))
    // The print turn that created a Code Mode session is no reply to its opening prompt.
    if (e.type !== 'assistant' || e.entrypoint === 'sdk-cli') continue
    if (!e.isApiErrorMessage) { replied = true; error = undefined; continue }
    const c = e.message?.content
    error = (typeof c === 'string' ? c : c?.map(b => b.text ?? '').join(' ') ?? '').trim().slice(0, 200) || 'an API error'
  }
  return { mode, spoke, replied, error }
}

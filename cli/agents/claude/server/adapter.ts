import { openSync, readSync, closeSync, statSync, readdirSync, readFileSync, existsSync, type Stats } from 'fs'
import { join } from 'path'
import { homedir } from 'os'
import { capText, dataUriImage, firstLineDigest, plural } from '../../core/server/text.js'
import { listJsonlFiles, readHead, readTail } from '../../core/server/sessions.js'
import { AgentAdapter, type Linker } from '../../core/server/adapter.js'
import { ensureBabysitHook, hasBabysitHook } from './babysitHook.js'
import { backgroundNamed, startBackground, transcriptFacts } from './background.js'
import type { ChildTranscript, Event, Thread, TokenCounts } from '../../core/events.js'
import { asStr } from '../../core/format.js'

// The Claude Code realization of the AgentAdapter contract (TB-Agent-Harness.md, TB-Agent-Mirror.md): everything
// schema-specific about CC's on-disk transcript — the `uuid`/`parentUuid` tree, the `isSidechain`/
// `isMeta`/`isApiErrorMessage` flags, the content-block shapes, `~/.claude/projects/…` layout, the
// harness-envelope cleaning, the `~/.claude/sessions` liveness store. The neutral engine (mirror.ts)
// drives all of it. Native only: it mirrors the real ~/.claude transcripts your terminal CC writes.

// Only the fields we read; real lines carry many more.
interface JsonlEntry {
  uuid: string
  type: string
  isSidechain?: boolean
  agentId?: string           // set only on a child transcript's entries: the child's own id
  isMeta?: boolean
  isApiErrorMessage?: boolean
  isVirtual?: boolean        // on an assistant entry: a call a Code Mode REPL script made, not the model
  effort?: string            // on an assistant entry: the reasoning effort it ran at
  parentUuid?: string
  logicalParentUuid?: string // on a compact_boundary: the pre-compaction leaf it continues
  timestamp?: string
  sessionId?: string
  aiTitle?: string
  customTitle?: string
  message?: { id?: string; model?: string; content?: string | ContentBlock[]; usage?: TokenUsage; stop_reason?: string | null }
  usage?: TokenUsage
  attachment?: { type?: string; prompt?: unknown; commandMode?: string; identity?: { modelId?: string }; envelopes?: string[] }
  // CC's structured per-tool result (numLines, numFiles, structuredPatch, stdout, …) — the object its
  // own condensed UI renders from. Shape varies per tool; toolResultDigest matches on it.
  toolUseResult?: unknown
}

interface ContentBlock {
  type: string
  text?: string
  thinking?: string
  id?: string
  name?: string
  input?: Record<string, unknown>
  tool_use_id?: string
  content?: unknown
  is_error?: boolean
  source?: { type?: string; media_type?: string; data?: string }
}

interface TokenUsage {
  input_tokens?: number
  output_tokens?: number
  cache_read_input_tokens?: number
  cache_creation_input_tokens?: number
}

const isToolResult = (e: JsonlEntry) =>
  e.type === 'user' && Array.isArray(e.message?.content) && e.message.content.some(b => b?.type === 'tool_result')

// Mirror sessionStoragePortable.sanitizePath: non-alphanumeric → '-'.
function sanitizePath(p: string): string {
  return p.replace(/[^a-zA-Z0-9]/g, '-')
}

// `root` is CC's config dir, ~/.claude unless a test points the adapter at fixtures.
const projectDir = (root: string, cwd: string) => join(root, 'projects', sanitizePath(cwd))

// CC writes each sub-agent to its own transcript beside the session that spawned it:
// `<projectDir>/<sessionId>/subagents/agent-<agentId>.jsonl` plus an `.meta.json` label
// (TB-Agent-Children.md). The folder is flat at every depth — a depth-2 child sits beside its own
// parent — so the tree comes from `parentAgentId`, never from the layout.
const CHILD_DIR = 'subagents'

// Only the meta fields we read; CC writes a few more (requestShape, requestNonInteractive).
interface ChildMeta {
  agentType?: string
  description?: string
  toolUseId?: string
  spawnDepth?: number
  parentAgentId?: string
  model?: string
  stoppedByUser?: boolean
}

function listChildren(root: string, cwd: string, sessionId: string): ChildTranscript[] {
  const dir = join(projectDir(root, cwd), sessionId, CHILD_DIR)
  let names: string[]
  try { names = readdirSync(dir) } catch { return [] }        // no children, or no session dir yet
  const since = liveSince(root, sessionId)
  const out: ChildTranscript[] = []
  for (const name of names) {
    if (!name.endsWith('.jsonl')) continue
    const file = join(dir, name)
    let st: Stats
    try { st = statSync(file) } catch { continue }             // races / permissions — skip
    const stem = name.slice(0, -'.jsonl'.length)
    let meta: ChildMeta = {}
    try { meta = JSON.parse(readFileSync(join(dir, `${stem}.meta.json`), 'utf8')) as ChildMeta } catch {}
    // The id is the bare agentId, so a child's `parentAgentId` names its parent's id directly.
    const tail = childTail(file, st.size, st.mtimeMs)
    out.push({
      id: stem.startsWith('agent-') ? stem.slice('agent-'.length) : stem,
      file, mtime: st.mtimeMs,
      started: st.birthtimeMs || undefined,
      tokens: tail.tokens,
      failing: tail.failing,
      // Mid-turn in a process that is still alive: a child last written before the oldest live
      // process for its session started ran in an earlier one, now dead — a resume revives the
      // session, not the child. That catches a crash, and the CC versions through 2.1.272 whose
      // finished children end with no stop_reason (41 of 574 on disk) and so read as mid-turn.
      running: !!tail.running && (since === undefined || st.mtimeMs >= since),
      liveSince: since,
      label: meta.description ?? '',
      kind: meta.agentType === DEFAULT_AGENT_TYPE ? undefined : meta.agentType,
      // The id the child's own file records, so every row names its model alike; the caller's alias
      // ("opus") only where the file has none.
      model: tail.model?.replace(/^claude-/, '').replace(/-\d{8}$/, '') ?? meta.model,
      effort: tail.effort,
      spawnId: meta.toolUseId,
      parentId: meta.parentAgentId,
      depth: meta.spawnDepth ?? 1,
      stopped: !!meta.stoppedByUser || !!tail.stopped,
    })
  }
  return out
}

// The type every plain Agent call gets, so it says nothing a row should spend width on; Explore,
// Plan and custom agents name themselves (ChildTranscript.kind).
const DEFAULT_AGENT_TYPE = 'general-purpose'

// What a child's own tail says (TB-Agent-Children.md): whether it is mid-turn, its model and its
// context window as of its last response (the token chip's sum), and whether that response was an
// API error. Every way CC wakes an agent — a resume, a queued message, its own background task —
// writes to this file, so the tail needs to know none of them. Cached per file until it grows, so
// listing an idle child costs its stat and nothing more. The window widens when one line fills it,
// which would otherwise hide the leaf, or when it holds no response to read the figure from.
const CHILD_TAIL_WINDOWS = [256 * 1024, 4 * 1024 * 1024, 64 * 1024 * 1024]
interface TailFacts { tokens?: number; model?: string; effort?: string; running?: boolean; failing?: boolean; stopped?: boolean }
const childTails = new Map<string, TailFacts & { size: number; mtime: number }>()
// A response the model wrote. CC's own entries (an API error, Code Mode's REPL-inner tool calls) are
// model '<synthetic>' with zeroed usage, which would blank the token chip and name a fake model.
function isModelReply(e: JsonlEntry): boolean {
  return !e.isApiErrorMessage && e.message?.model !== '<synthetic>' && !!(e.message?.usage ?? e.usage)
}
function childTail(file: string, size: number, mtime: number): TailFacts {
  const hit = childTails.get(file)
  if (hit && hit.size === size && hit.mtime === mtime) return hit
  let facts: TailFacts = {}
  for (const cap of CHILD_TAIL_WINDOWS) {
    const tail = readTail(file, cap)
    if (!tail) break                                             // unreadable: no facts, reads as finished
    const lines = tail.text.split('\n')
    if (tail.partial) lines.shift()                              // cut mid-line: a fragment, not an entry
    const entries: JsonlEntry[] = []
    for (const l of lines) { if (l.trim()) try { entries.push(JSON.parse(l)) } catch {} }   // a torn last line is mid-write
    // Nothing to judge a turn by: one result can fill the window (an image read runs to 600KB) and
    // leave only the bookkeeping entry CC writes after it.
    if (tail.partial && !entries.some(e => e.type === 'user' || e.type === 'assistant')) continue
    // The newest reply, and the newest the model wrote: CC records a failed request as a reply of
    // its own, with no model and no usage.
    let last: JsonlEntry | undefined, reply: JsonlEntry | undefined
    for (let i = entries.length - 1; i >= 0 && !reply; i--) {
      const e = entries[i]
      if (e?.type !== 'assistant') continue
      last ??= e
      if (isModelReply(e)) reply = e
    }
    const usage = reply?.message?.usage
    // A window of tool results alone has no response in it (one image result runs to 600KB). The
    // file only grows, so the figures last read still stand.
    facts = {
      tokens: usage ? (usage.input_tokens ?? 0) + (usage.output_tokens ?? 0) + (usage.cache_read_input_tokens ?? 0) + (usage.cache_creation_input_tokens ?? 0) : hit?.tokens,
      model: reply?.message?.model ?? hit?.model,
      effort: reply?.effort ?? hit?.effort,
      running: chainWorking(entries),
      failing: !!last?.isApiErrorMessage,
      stopped: interruptedLeaf(entries),
    }
    if (facts.tokens === undefined && tail.partial) continue
    break
  }
  facts.model ??= headModel(file)
  childTails.set(file, { size, mtime, ...facts })
  return facts
}

// The model CC tells a fresh agent it runs on, in an attachment near the head of its file: what a
// child that has no reply yet can still say.
function headModel(file: string): string | undefined {
  for (const line of (readHead(file, 256 * 1024)?.text ?? '').split('\n')) {
    if (!line.includes('"modelId"')) continue
    try {
      const id = (JSON.parse(line) as JsonlEntry).attachment?.identity?.modelId
      if (id) return id
    } catch {}
  }
  return undefined
}

// "CC is mid-turn" judged from the last conversational entry: a user leaf is pending unless it's a
// synthetic interrupt marker (cleans to '' with no tool_result — an ended turn) or the result of a
// sub-agent's SubagentHandback, its last act from 2.1.289 (9 of 9; through 2.1.284 a closing end_turn
// reply followed it, 550 of 550). An assistant leaf
// stays working while a tool_use has no matching tool_result, or while its message is unfinished.
// CC writes each block as its own entry, and a sub-agent's while still streaming, with no
// stop_reason yet (6236 of 6290 mid-message entries, against 3 of 1805 on the main thread): read
// as ended, every thinking block flipped the live turn to settled for seconds. `tool_use` means
// the call is on its way. Fully guarded — runs inside poll().
function chainWorking(entries: JsonlEntry[]): boolean {
  let leaf: JsonlEntry | undefined           // entries is a re-iterable array, file-ordered
  for (const e of entries) if (e.type === 'user' || e.type === 'assistant') leaf = e
  if (!leaf) return false
  if (leaf.type === 'user') {
    try {
      if (isHandbackResult(leaf, entries)) return false
      const c = leaf.message?.content
      const text = typeof c === 'string' ? c
        : Array.isArray(c) ? c.filter(b => b && b.type === 'text').map(b => b.text ?? '').join('') : ''
      if (!isToolResult(leaf) && text.trim() && cleanUserText(text) === '') return false
    } catch { /* malformed leaf — fall through to the safe default (working) */ }
    return true
  }
  const blocks = Array.isArray(leaf.message?.content) ? leaf.message!.content as ContentBlock[] : []
  const toolUseIds = blocks.filter(b => b.type === 'tool_use').map(b => b.id)
  if (toolUseIds.length === 0) return !leaf.message?.stop_reason || leaf.message.stop_reason === 'tool_use'
  const resolved = new Set<string>()
  for (const e of entries) {
    const c = e.message?.content
    if (Array.isArray(c)) for (const b of c) if (b.type === 'tool_result' && b.tool_use_id) resolved.add(b.tool_use_id)
  }
  return toolUseIds.some(id => id && !resolved.has(id))
}

// CC ends a stopped agent's file on its interrupt marker, whoever stopped it; `stoppedByUser` marks
// only the user's stop, not the parent's TaskStop. A wake lands after the marker.
function interruptedLeaf(entries: JsonlEntry[]): boolean {
  let leaf: JsonlEntry | undefined
  for (const e of entries) if (e.type === 'user' || e.type === 'assistant') leaf = e
  const c = leaf?.type === 'user' && !isToolResult(leaf) ? leaf.message?.content : undefined
  const text = typeof c === 'string' ? c : Array.isArray(c) ? c.filter(b => b?.type === 'text').map(b => b.text ?? '').join('') : ''
  return /^\[Request interrupted by user\b/.test(text.trim())
}

// The leaf answers the child's own SubagentHandback call: the report is delivered and the turn over.
function isHandbackResult(leaf: JsonlEntry, entries: JsonlEntry[]): boolean {
  const c = leaf.message?.content
  const ids = Array.isArray(c) ? c.filter(b => b?.type === 'tool_result').map(b => b.tool_use_id) : []
  if (ids.length === 0) return false
  const handbacks = new Set<string | undefined>()
  for (const e of entries) {
    const m = e.type === 'assistant' ? e.message?.content : undefined
    if (Array.isArray(m)) for (const b of m) if (b?.type === 'tool_use' && b.name === 'SubagentHandback') handbacks.add(b.id)
  }
  return ids.every(id => handbacks.has(id))
}

// A base64 image block → an inline markdown image, so it renders instead of dumping its raw base64.

// '' for any non-image block. Exported for the imageBlock test.
export function blockToMarkdown(b: ContentBlock | undefined): string {
  const src = b?.type === 'image' ? b.source : undefined
  if (src?.type === 'base64' && src.data) return dataUriImage(src.data, src.media_type)
  return ''
}

function toText(content: unknown): string {
  if (typeof content === 'string') return capText(content)
  if (Array.isArray(content)) {
    return content.map(b => {
      if (typeof b === 'string') return capText(b)
      const cb = b as ContentBlock
      if (typeof cb?.text === 'string') return capText(cb.text)
      if (cb?.content != null) return toText(cb.content)
      return blockToMarkdown(cb)
    }).join('\n')
  }
  return content == null ? '' : capText(JSON.stringify(content))
}

// Harness noise to hide from the chat. Status-line markers stay unanchored; the structural envelope
// tags anchor to the block start so a reply that merely quotes one mid-prose isn't dropped whole.
const INTERNAL_PATTERNS = [
  /\[Request interrupted by user\b/i,
  /\[Tool use was interrupted\]/i,
  /Claude Code returned an error/i,
  /\[ede_diagnostic\]/i,
  /^No response requested\.?$/i,
  /^<task-notification\b/i,
  /^<system-reminder\b/i,
  /^<local-command-stdout\b/i,
  /^<local-command-stderr\b/i,
]
// A turn *is* a synthetic envelope only when it BEGINS with a marker: a brief or report that quotes
// one mid-text is real prose (532 of 534 user-turn markers on disk open the text, 2026-10-07).
function isInternal(text: string): boolean {
  const t = text.trim()
  return !!t && INTERNAL_PATTERNS.some(p => p.exec(t)?.index === 0)
}

// For an assistant TEXT block; '' counts as synthetic.
function isSyntheticAssistantText(text: string): boolean {
  return !text.trim() || isInternal(text)
}

// IDE-injected context the editor integration splices into the user's text block — strip the tag spans
// wherever they sit; what the user actually typed survives. A wholly-IDE block strips to ''.
const IDE_CONTEXT = /<ide_[a-z_]+>[\s\S]*?<\/ide_[a-z_]+>/gi
function stripIdeContext(text: string): string {
  return text.replace(IDE_CONTEXT, '')
}

// A slash command is recorded as a user turn of XML-ish tags; surface the command line the user typed.
function commandLine(text: string): string | undefined {
  const name = /^<command-name>([\s\S]*?)<\/command-name>/.exec(text)?.[1]?.trim()
  if (!name) return undefined
  const args = /<command-args>([\s\S]*?)<\/command-args>/.exec(text)?.[1]?.trim()
  return args ? `${name} ${args}` : name
}

// The display-ready text of a user message: IDE context stripped, internal/synthetic noise reduced to
// '', a slash-command record reduced to its command line. Empty ⇒ nothing human-authored to show.
// Exported for the userTextNoise test.
export function cleanUserText(text: string): string {
  const t = stripIdeContext(text).trim()
  if (!t) return ''
  return commandLine(t) ?? (isInternal(t) ? '' : t)
}

// CC hands a finished sub-agent's report back as a user turn wrapped in an `<agent-message>`
// envelope: a security preamble addressed to the model, then the report with every line indented.
// Both are transport, so the turn reduces to the report and carries the agent it came from — the
// same move as commandLine, where the envelope is noise but the content is the turn. `from` is the
// child's agentId, which is what lets the frame link to its transcript (TB-Agent-Children.md).
// Anchored at the block start like INTERNAL_PATTERNS, so prose quoting the tag is never eaten. The
// carrier that delivers 16 of the 20 hand-backs on disk wraps the envelope in prose on BOTH sides:
// a lead-in line ("Another Claude session sent a message:") and a trailing security note. Both are
// addressed to the model, so the body ends at the closing tag and the note is dropped with it. The
// lead-in can't start with `<`, so it can never swallow a second tag.
// The CLOSING tag is nonetheless OPTIONAL, for the reason the task-notification scan is unbounded: a
// report past the 50k text cap arrives truncated, and requiring the tag would drop the frame on
// exactly the longest reports — so the body runs to the end when there is none. Measured: 20 of 20
// on-disk hand-backs parse, max 11k.
// Exported for the userTextNoise test.
const AGENT_MESSAGE = /^(?:[^\n<][^\n]*\n)?<agent-message from="([^"]+)">\n([\s\S]*?)(?:\n?<\/agent-message>[\s\S]*)?$/
const HANDBACK_PREAMBLE = /^\[[^\]\n]+\][\s\S]*?The report follows:\n/
export function agentMessage(text: string): { from: string; body: string } | undefined {
  const m = AGENT_MESSAGE.exec(text.trim())
  if (!m) return undefined
  return { from: m[1], body: dedent(m[2].replace(HANDBACK_PREAMBLE, '')) }
}

// The report arrives uniformly indented (CC's own anti-forgery frame), which markdown would read as
// a code block. Strip the shallowest indent any line carries, never more — the report's own nesting
// is relative to that.
function dedent(text: string): string {
  const widths = text.split('\n').filter(l => l.trim()).map(l => l.length - l.trimStart().length)
  const n = widths.length ? Math.min(...widths) : 0
  return n ? text.split('\n').map(l => l.slice(n)).join('\n') : text
}

// One user-turn event from an already-cleaned text block, framed when it is an agent's hand-back.
function userEvent(text: string): Event {
  const m = agentMessage(text)
  return m ? { type: 'user', text: m.body, agent: { from: m.from } } : { type: 'user', text }
}

// CC flags a hand-back `isMeta`, because the harness injected it rather than the user typing it. But
// unlike the skill bodies and resume nudges that flag exists to hide, this injection CARRIES the
// content the reader came for, so it still renders — the same exception the queued_command
// attachment already earns (TB-Agent-Children.md). The two carriers are disjoint (no agent id was
// ever written as both, 20 of 20), so surfacing this one can't double-render.
function isHandback(e: JsonlEntry): boolean {
  const c = e.message?.content
  return typeof c === 'string' && !!agentMessage(c)
}

// The same exception for the parent's message to a sub-agent that had stopped: CC delivers it as an
// isMeta turn behind a lead-in addressed to the model, and hiding it dropped the parent's follow-ups
// from the child's view (and billed the wait before them to the next step's time). The lead-in is
// transport, so the turn is the message alone. Disjoint from queued_command, the other carrier of
// these messages: 0 of 152 on disk were written as both.
const COORDINATOR_LEAD_IN = 'The coordinator sent a message while you were working:\n'
function coordinatorMessage(e: JsonlEntry): string | undefined {
  const c = e.message?.content
  return typeof c === 'string' && c.startsWith(COORDINATOR_LEAD_IN) ? c.slice(COORDINATOR_LEAD_IN.length).trim() : undefined
}
function userTextBlock(b: ContentBlock | undefined): string {
  return b?.type === 'text' && typeof b.text === 'string' ? cleanUserText(b.text) : ''
}

// A background call's end (TB-Agent-Children.md): CC notes it in a `<task-notification>` naming the
// call, carried twice (a queued_command and an isMeta turn), so a reader dedupes by id. A Monitor's
// events name no call and close nothing. The exit code is phrased `(exit code N`, `failed with exit
// code N`, or `script failed (exit N)`. Only those two carriers hold notices: a tool result quoting
// one (an agent grepping transcripts) is output, and reading it as a notice dropped the result.
const TASK_NOTICE = /<task-notification>([\s\S]*?)<\/task-notification>/g
function taskNotices(e: JsonlEntry): Event[] {
  const c = e.message?.content
  const text = e.type === 'attachment' && e.attachment?.type === 'queued_command' ? toText(e.attachment.prompt)
    : e.type === 'user' && !(Array.isArray(c) && c.some(b => b?.type === 'tool_result'))
      && (e.isMeta || toText(c).trimStart().startsWith('<task-notification>')) ? toText(c) : ''
  if (!text.includes('<task-notification>')) return []
  const out: Event[] = []
  for (const [, body] of text.matchAll(TASK_NOTICE)) {
    const id = /<tool-use-id>([^<]+)<\/tool-use-id>/.exec(body!)?.[1]
    const outcome = /<status>([^<]+)<\/status>/.exec(body!)?.[1]
    if (!id || !outcome || outcome === 'running') continue
    const exit = /\bexit(?: code)? (\d+)/.exec(/<summary>([\s\S]*?)<\/summary>/.exec(body!)?.[1] ?? '')?.[1]
    const output = /<output-file>([^<]+)<\/output-file>/.exec(body!)?.[1]
    out.push({ type: 'task_done', id, outcome, exit: exit === undefined ? undefined : Number(exit), output })
    // An agent's notice carries its report: the only copy when it ended without a hand-back.
    const agent = /<task-id>([^<]+)<\/task-id>/.exec(body!)?.[1]
    const report = /<result>([\s\S]*?)(?:<\/result>|$)/.exec(body!)?.[1]?.trim()
    if (agent && report && /<summary>Agent "/.test(body!)) out.push({ type: 'user', text: report, agent: { from: agent } })
  }
  return out
}

// A result that only says the call went on running: started in the background, moved there at its
// timeout, or an async agent. Its end comes later, as a task notification, or as the agent's own
// TaskStop, which writes none. A Monitor is a watch, not work waited on, and expires silently.
const BACKGROUNDED = /^(Command running in background with ID|Command did not complete within its \d+s timeout and was moved to the background|Async agent launched)/
const TASK_ID = /\bID: ([A-Za-z0-9]+)/
const STOP_TOOLS = new Set(['TaskStop', 'KillShell'])

const fmtSize = (n: unknown): string =>
  typeof n !== 'number' ? ''
    : n < 1024 ? `${n}B`
    : n < 1048576 ? `${Math.round(n / 1024)}KB`
    : `${(n / 1048576).toFixed(1)}MB`

// One-line OUT digest of a tool result, from CC's structured `toolUseResult` — the same object CC's
// own condensed renderers consume (tools/*/UI.tsx), so the mirror speaks CC's vocabulary: "463 lines",
// "2 files", "+12 −3". The entry doesn't name the tool, so this matches on shape; unknown shapes
// (MCP tools, agents) fall back to the first line of the raw result text. Exported for the test.
export function toolResultDigest(r: unknown, content: string): string {
  if (typeof r === 'string') return firstLineDigest(r)                       // error text, mostly
  if (!r || typeof r !== 'object') return firstLineDigest(content)
  const o = r as Record<string, any>
  // Read: { type: 'text'|'image'|'pdf'|'parts'|'file_unchanged', file: {…} }
  if (o.type === 'text' && typeof o.file?.numLines === 'number') return plural(o.file.numLines, 'line')
  if (o.type === 'image') { const s = fmtSize(o.file?.originalSize); return s ? `image (${s})` : 'image' }
  if (o.type === 'pdf') { const s = fmtSize(o.file?.originalSize); return s ? `PDF (${s})` : 'PDF' }
  if (o.type === 'parts' && typeof o.file?.count === 'number') return plural(o.file.count, 'page')
  if (o.type === 'file_unchanged') return 'unchanged since last read'
  // Write (create) before the structuredPatch check — its patch is all additions, the line count says more.
  if (o.type === 'create' && typeof o.content === 'string') return `created, ${plural(o.content.split('\n').length, 'line')}`
  // Grep: mode discriminates content / count / files_with_matches
  if (o.mode === 'content') return plural(o.numLines ?? 0, 'line')
  if (o.mode === 'count') return `${plural(o.numMatches ?? 0, 'match', 'matches')} (${plural(o.numFiles ?? 0, 'file')})`
  if (o.mode === 'files_with_matches') return plural(o.numFiles ?? 0, 'file')
  // Edit / MultiEdit: structuredPatch hunks → +added −removed
  if (Array.isArray(o.structuredPatch)) {
    let add = 0, del = 0
    for (const h of o.structuredPatch) for (const l of (h?.lines ?? [])) {
      if (typeof l !== 'string') continue
      if (l.startsWith('+')) add++
      else if (l.startsWith('-')) del++
    }
    return `+${add} −${del}`
  }
  // Bash: show output, not a count — the first stdout line usually is the answer
  if (typeof o.stdout === 'string' || typeof o.stderr === 'string') {
    if (o.backgroundTaskId) return 'running in background'
    if (o.interrupted) return 'interrupted'
    return firstLineDigest(o.stdout || o.stderr || '') || 'no output'
  }
  if (typeof o.code === 'number' && typeof o.codeText === 'string') return `${o.code} ${o.codeText}`   // WebFetch
  if (typeof o.searchCount === 'number') return plural(o.searchCount, 'search', 'searches')            // WebSearch
  if (Array.isArray(o.matches) && typeof o.total_deferred_tools === 'number') return plural(o.matches.length, 'tool')  // ToolSearch
  if (Array.isArray(o.newTodos)) return plural(o.newTodos.length, 'todo')                              // TodoWrite
  if (typeof o.code === 'string' && typeof o.evalId === 'number') return replDigest(content)            // REPL, run inline
  if (typeof o.numFiles === 'number') return plural(o.numFiles, 'file')                                // Glob (no mode)
  return firstLineDigest(content)
}

// A turn the mirror never shows: one of CC's isMeta injections (a launched skill's full body, command
// Code Mode's Poll result: each script's settled output as <event kind="repl-eval" eval="N">, with
// the output's own <, > and & escaped. Only events carrying a nonce the first line lists are real.
const REPL_EVENT = /<event nonce="([^"]*)" kind="repl-eval"[^>]*\beval="(\d+)"[^>]*>([\s\S]*?)<\/event>/g
function replEvals(content: string): { evalId: number; text: string; isError: boolean; at: number }[] {
  const listed = /^<system>authentic event nonces for this delivery: ([^<—]*)/.exec(content)?.[1]
  const nonces = listed === undefined ? undefined : new Set(listed.trim().split(/\s+/))
  return [...content.matchAll(REPL_EVENT)].filter(m => !nonces || nonces.has(m[1]!)).map(m => ({
    evalId: Number(m[2]),
    isError: /<error>/.test(m[3]!),
    at: Date.parse(/^<event[^>]*\bat="([^"]*)"/.exec(m[0])?.[1] ?? ''),
    text: m[3]!.replace(/<\/?(?:log|result|error)>/g, '').trim()
      .replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&'),
  }))
}

// A script's output, by its first line of substance: a returned object prints each key alone on a
// line ("r:") above its value, and the key, a lone bracket or an empty string says nothing.
function replDigest(text: string): string {
  return firstLineDigest(text.split('\n').filter(l => !/^\s*(?:[\w$]+:|[[{]|''|""|undefined)\s*$/.test(l)).join('\n')) || 'done'
}

// caveats, /loop resume nudges). Display-only: the entry stays in the chain. Which THREAD an entry
// belongs to is not a display question and isn't asked here — a transcript file never mixes threads,
// so `isSidechain` answers it against the view (TB-Agent-Children.md). Exported for the hiddenTurn test.
export function isHiddenTurn(entry: { isMeta?: boolean }): boolean {
  return !!entry.isMeta
}

// The session's display title for the dropdown / tab. Mirrors CC's own precedence: a user rename
// (`custom-title`) beats the Haiku-generated `ai-title`, which beats the kickoff user prompt.
function readPreview(file: string): string {
  let fd: number
  try { fd = openSync(file, 'r') } catch { return '' }
  try {
    const CAP = 64 * 1024
    let size = CAP
    try { size = statSync(file).size } catch {}
    const readChunk = (pos: number, len: number): string => {
      if (len <= 0) return ''
      const buf = Buffer.alloc(len)
      const n = readSync(fd, buf, 0, len, pos)
      return buf.subarray(0, n).toString('utf8')
    }
    const lastTitle = (text: string, type: string, field: 'aiTitle' | 'customTitle'): string => {
      let found = ''
      for (const line of text.split('\n')) {
        if (!line.includes(`"${type}"`)) continue
        let e: JsonlEntry
        try { e = JSON.parse(line) } catch { continue }
        const v = e?.[field]
        if (e?.type === type && typeof v === 'string' && v) found = v
      }
      return found
    }
    const head = readChunk(0, Math.min(CAP, size))
    const tail = size > CAP ? readChunk(size - CAP, CAP) : ''
    const title =
      lastTitle(tail, 'custom-title', 'customTitle') || lastTitle(head, 'custom-title', 'customTitle') ||
      lastTitle(tail, 'ai-title', 'aiTitle') || lastTitle(head, 'ai-title', 'aiTitle')
    if (title) return title.replace(/\s+/g, ' ').trim().slice(0, 200)
    for (const line of head.split('\n')) {
      if (!line.trim()) continue
      let e: JsonlEntry
      try { e = JSON.parse(line) } catch { continue }
      if (!e || isHiddenTurn(e) || e.type !== 'user') continue
      const content = e.message?.content
      let extracted = ''
      if (typeof content === 'string') {
        extracted = cleanUserText(content)
      } else if (Array.isArray(content)) {
        extracted = content.map(userTextBlock).filter(Boolean).join(' ')
      }
      const cleaned = extracted.replace(/\s+/g, ' ').trim()
      if (cleaned) {
        const stripped = cleaned.replace(/^Continuing from a prior session\. Here is the summary of our work so far:\s*/i, '').trim()
        return (stripped || cleaned).slice(0, 200)
      }
    }
    return ''
  } finally { closeSync(fd) }
}

// CC's own pid-session store — one record per *running* CC process, removed on clean exit. A session
// is live iff a record names it and that pid is alive.
interface SessionRecord { sessionId?: string; pid?: number; startedAt?: number; status?: string; cwd?: string; name?: string }
function liveRecords(root: string): SessionRecord[] {
  const dir = join(root, 'sessions')
  let names: string[]
  try { names = readdirSync(dir) } catch { return [] }
  const out: SessionRecord[] = []
  for (const n of names) {
    if (!n.endsWith('.json')) continue
    try {
      const rec = JSON.parse(readFileSync(join(dir, n), 'utf8')) as SessionRecord
      if (!rec?.sessionId) continue
      process.kill(rec.pid!, 0)              // throws if the pid is gone
      out.push(rec)
    } catch { /* unreadable record or dead pid — keep scanning */ }
  }
  return out
}
function sessionAlive(root: string, sessionId: string): boolean {
  return liveRecords(root).some(r => r.sessionId === sessionId)
}

// When the oldest live process for this session started; undefined when none is live or a record
// carries no `startedAt`, which leaves the liveness gate to say alone.
function liveSince(root: string, sessionId: string): number | undefined {
  const starts = liveRecords(root).filter(r => r.sessionId === sessionId).map(r => r.startedAt)
  return starts.length && starts.every(t => typeof t === 'number') ? Math.min(...(starts as number[])) : undefined
}

// The sessions CC reports as mid-turn: a record whose pid is alive AND whose `status` reads busy.
// One directory read for the whole picker, so no per-row cost and no cache to go stale.
//
// `status` is CC's own turn state, written on transition rather than heartbeated. Measured against
// `chainWorking` across ten live sessions on 2026-09-16: `idle` agreed 8 of 8, `busy` agreed once and
// disagreed once on a session whose status was 62 minutes old — so a stale-busy dot is the failure
// mode to watch, and the reason this is gated on busy rather than on liveness, which was tried first
// and showed green on seven idle sessions (TB-Agent-Mirror-Ready.md).
  function workingSessionIds(root: string): Set<string> {
    return new Set(liveRecords(root).filter(r => r.status === 'busy').map(r => r.sessionId!))
}

export class ClaudeAdapter extends AgentAdapter<JsonlEntry> {
  readonly displayName = 'Claude Mirror'
  // Code Mode: an eval number → its REPL call and output so far, so a Poll's delivery lands on that row.
  #evals = new Map<number, { id: string; text: string; isError: boolean }>()
  // A sub-agent's last report: whether it came as a hand-back, and its text (see #freshReport).
  #reports = new Map<string, { handedBack: boolean; text: string }>()
  // Each background call's end notice, by call: Code Mode writes a script's shell calls when the script
  // settles, after the notices of those that ended meanwhile, and a reader drops an end it has no call for.
  #ends = new Map<string, Event>()

  constructor(private root = join(homedir(), '.claude')) { super() }
  override forRead() { return new ClaudeAdapter(this.root) }

  // CC sets CLAUDECODE=1 in every shell it spawns (also CLAUDE_CODE_ENTRYPOINT, and the cross-tool
  // AI_AGENT=claude-code_<ver>); CLAUDECODE is the narrowest, most stable signal.
  detectsSelf() { return process.env.CLAUDECODE === '1' }

  // CC creates ~/.claude on first run (settings, projects, sessions all live under it).
  detectsInstalled() { return existsSync(this.root) }

  // Babysit rides CC's Stop hook, kept in the project of the session a typebulb command runs in.
  override ensureHarnessSupport() {
    if (!this.detectsSelf()) return
    const id = this.callerSessionId()
    const project = process.env.CLAUDE_PROJECT_DIR || (id && this.sessionCwd(id))
    if (project) ensureBabysitHook(project)
  }
  startsBabysit(cwd: string) { return hasBabysitHook(cwd) }

  sessionsDir(cwd: string) { return projectDir(this.root, cwd) }
  listSessionFiles(cwd: string) { return listJsonlFiles(projectDir(this.root, cwd)) }
  listChildren(cwd: string, sessionId: string) { return listChildren(this.root, cwd, sessionId) }
  // CC exports its session id to every shell it runs.
  callerSessionId() { return process.env.CLAUDE_CODE_SESSION_ID || undefined }
  sessionCwd(sessionId: string) { return liveRecords(this.root).find(r => r.sessionId === sessionId)?.cwd }

  parseEntry(line: string): JsonlEntry | null {
    try { return JSON.parse(line) as JsonlEntry } catch { return null }
  }
  idOf(raw: JsonlEntry) { return raw.uuid }
  parentOf(raw: JsonlEntry) { return raw.parentUuid }
  logicalParentOf(raw: JsonlEntry) { return raw.logicalParentUuid }
  // CC parents each parallel call's result on its own call, so a walk from the leaf keeps one branch
  // and drops the other results (TB-LostMessage.md). Chaining a message's blocks and results in the
  // order written gives the engine the list it walks.
  linker(): Linker<JsonlEntry> {
    // A fresh index is a drain from the top, so what apply remembers across entries starts over.
    this.#evals.clear()
    this.#reports.clear()
    this.#ends.clear()
    const messageOf = new Map<string, string>()   // entry → the assistant message it belongs to
    const tip = new Map<string, string>()         // message → its newest entry
    return { link(e) {
      // A uuid written twice keeps the parent it has: the tip could by then be the entry itself.
      if (!e.uuid || messageOf.has(e.uuid)) return
      const from = e.parentUuid === undefined ? undefined : messageOf.get(e.parentUuid)
      const message = e.type === 'assistant' ? e.message?.id : isToolResult(e) ? from : undefined
      if (!message) return
      // Only an entry parented inside its own message moves; the message's first keeps its parent.
      if (from === message) e.parentUuid = tip.get(message)
      messageOf.set(e.uuid, message)
      tip.set(message, e.uuid)
    } }
  }
  timestampOf(raw: JsonlEntry) { return raw.timestamp }
  // Every entry in a child transcript carries isSidechain, so the flag means "off this view's
  // thread" only against the thread being rendered (TB-Agent-Children.md).
  isSidechain(raw: JsonlEntry, thread: Thread) { return !!raw.isSidechain !== (thread === 'child') }
  // The live-chain leaf is a non-sidechain user/assistant entry. An isMeta entry stays leaf-eligible
  // (it keeps its place in the chain); the display filter (isHiddenTurn) drops it in apply().
  isLeafType(raw: JsonlEntry) { return raw.type === 'user' || raw.type === 'assistant' }
  isRecoveryNoise(raw: JsonlEntry) { return !!raw.isApiErrorMessage }

  apply(entry: JsonlEntry, sessionStartMs: number): { events: Event[]; usage?: TokenCounts; model?: string } {
    const notices = coordinatorMessage(entry) ? [] : taskNotices(entry)
    if (notices.length) {
      for (const ev of notices) if (ev.type === 'task_done' && ev.id) this.#ends.set(ev.id, { ...ev })
      return { events: notices.filter(ev => ev.type !== 'user' || this.#freshReport(ev.agent!.from, ev.text)) }
    }
    const r = this.#applyEntry(entry, sessionStartMs)
    for (const ev of r.events) if (ev.type === 'user' && ev.agent) this.#reports.set(ev.agent.from, { handedBack: true, text: ev.text })
    // A call written after its end notice ended by the time it was written: the notice follows it again.
    const ended = r.events.flatMap(ev => ev.type === 'tool_result' && ev.background ? this.#ends.get(ev.id) ?? [] : [])
    if (ended.length) r.events.push(...ended.map(ev => ({ ...ev })))
    return r
  }

  // One stop can report twice, a hand-back then its notice's <result>, and a notice is carried twice.
  #freshReport(from: string, text: string): boolean {
    const prev = this.#reports.get(from)
    this.#reports.set(from, { handedBack: false, text })
    return !prev?.handedBack && prev?.text !== text
  }

  #applyEntry(entry: JsonlEntry, sessionStartMs: number): { events: Event[]; usage?: TokenCounts; model?: string } {
    const delivered = coordinatorMessage(entry)
    if (delivered) return { events: [userEvent(delivered)] }
    if (isHiddenTurn(entry) && !isHandback(entry)) return { events: [] }   // CC's isMeta injections
    const events: Event[] = []
    if (entry.type === 'user') {
      const content = entry.message?.content
      if (typeof content === 'string') {
        const text = cleanUserText(content)
        if (text) events.push(userEvent(text))
      } else if (Array.isArray(content)) {
        for (const b of content) {
          if (b?.type === 'tool_result') {
            const content = toText(b.content)
            const tr = entry.toolUseResult as { asyncDispatched?: unknown; evalId?: unknown; eventCount?: unknown } | undefined
            if (tr?.asyncDispatched === true && typeof tr.evalId === 'number') {
              this.#evals.set(tr.evalId, { id: b.tool_use_id ?? '', text: '', isError: false })
              continue
            }
            if (typeof tr?.eventCount === 'number') {
              // Uncapped: a cap through a big output cuts its closing tag, and the script never settles.
              events.push(...this.#deliver(typeof b.content === 'string' ? b.content : content))
              continue
            }
            const exit = b.is_error ? /^Exit code (\d+)/.exec(content)?.[1] : undefined
            const r = entry.toolUseResult as { backgroundTaskId?: unknown } | undefined
            const background = BACKGROUNDED.test(content) || (!!r && typeof r === 'object' && !!r.backgroundTaskId)
            events.push({
              type: 'tool_result', id: b.tool_use_id ?? '', content, isError: !!b.is_error, digest: toolResultDigest(entry.toolUseResult, content),
              exit: exit === undefined ? undefined : Number(exit),
              background: background || undefined,
              task: background ? TASK_ID.exec(content)?.[1] ?? asStr(r?.backgroundTaskId) : undefined,
              output: background ? /Output is being written to: (\S.*?)\.?\s*$/m.exec(content)?.[1] : undefined,
              // Every shell call that ran states its exit, so an error without one never ran: blocked,
              // denied, or unable to spawn (measured over 995 child files, 2026-10-06).
              refused: (!!b.is_error && exit === undefined) || undefined,
            })
          } else {
            const text = userTextBlock(b) || blockToMarkdown(b)
            if (text) events.push(userEvent(text))
          }
        }
      }
      return { events }
    }
    if (entry.type === 'attachment' && entry.attachment?.type === 'queued_command') {
      // A message the user queued while CC was mid-turn; CC never re-emits it as a user turn.
      const text = cleanUserText(toText(entry.attachment.prompt))
      if (text) events.push(userEvent(text))
      return { events }
    }
    // A wake turn carries what settled in the background the same way a Poll result does.
    if (entry.type === 'attachment' && entry.attachment?.type === 'poll_events') {
      return { events: (entry.attachment.envelopes ?? []).flatMap(env => this.#deliver(env)) }
    }
    if (entry.type === 'assistant') {
      const content = entry.message?.content
      const blocks: ContentBlock[] = Array.isArray(content) ? content : []
      const text = blocks
        .filter(b => b.type === 'text')
        .map(b => b.text ?? '')
        .filter(t => !isSyntheticAssistantText(t))
        .join('')
      const thinking = blocks.filter(b => b.type === 'thinking').map(b => b.thinking ?? '').join('\n')
      const tools = blocks
        .filter(b => b.type === 'tool_use' && b.name !== 'Poll')   // Code Mode's wait: its deliveries go to their REPL rows
        .map(b => ({ id: b.id ?? '', name: b.name ?? '', input: b.input ?? {} }))
      if (text || thinking || tools.length) {
        const ts = Date.parse(entry.timestamp ?? '')
        const live = !isNaN(ts) && ts >= sessionStartMs
        events.push({ type: 'assistant', text, thinking, tools, live, error: entry.isApiErrorMessage || undefined, virtual: entry.isVirtual || undefined })
      }
      // The turn ends on a finished reply, or from 2.1.289 on the agent's own SubagentHandback call
      // (the rule chainWorking reads). Through 2.1.284 a handback was followed by a closing reply, so a
      // reader counts one per turn.
      if (entry.message?.stop_reason === 'end_turn' || tools.some(t => t.name === 'SubagentHandback')) events.push({ type: 'turn_end' })
      for (const t of tools) if (STOP_TOOLS.has(t.name)) {
        const task = asStr(t.input.task_id) ?? asStr(t.input.shell_id)
        if (task) events.push({ type: 'task_done', task, outcome: 'stopped' })
      }
      const modelReply = isModelReply(entry)
      const usageRaw = modelReply ? entry.message?.usage ?? entry.usage : undefined
      const usage: TokenCounts | undefined = usageRaw && {
        in: usageRaw.input_tokens ?? 0,
        out: usageRaw.output_tokens ?? 0,
        cached: usageRaw.cache_read_input_tokens ?? 0,
        cacheCreate: usageRaw.cache_creation_input_tokens ?? 0,
      }
      return { events, usage, model: modelReply ? entry.message?.model : undefined }
    }
    return { events }   // mode, permission-mode, file-history-snapshot, system, summary, etc.
  }

  chainWorking(entries: JsonlEntry[]): boolean { return chainWorking(entries) }

  // Each settled script's output onto the REPL row that dispatched it, appended for late output, at the
  // time it settled: a delivery can trail the script's end by minutes.
  #deliver(content: string): Event[] {
    return replEvals(content).flatMap(ev => {
      const call = this.#evals.get(ev.evalId)
      if (!call) return []
      call.text = capText(call.text ? call.text + '\n' + ev.text : ev.text)
      call.isError ||= ev.isError
      return [{ type: 'tool_result' as const, id: call.id, content: call.text, isError: call.isError, digest: replDigest(call.text), ...(isNaN(ev.at) ? {} : { at: ev.at }) }]
    })
  }

  sessionAlive(sessionId: string) { return sessionAlive(this.root, sessionId) }
  // CC writes a record for every running process and removes it on exit, so no live record is final.
  sessionEnded(sessionId: string) { return !sessionAlive(this.root, sessionId) }

  sessionsWorking(_cwd: string) { return workingSessionIds(this.root) }
  sessionNames() {
    return new Map(liveRecords(this.root).filter(r => r.name).map(r => [r.sessionId!, r.name!]))
  }

  startSession(o: { cwd: string; name: string; mode: string; prompt: string }) { return startBackground(o) }
  sessionNamed(name: string) { return backgroundNamed(name) }
  handoffFacts(file: string) { return transcriptFacts(file) }

  readPreview(file: string) { return readPreview(file) }

  // The display-cleaned searchable text of one user/assistant entry, '' to skip.
  searchText(e: JsonlEntry): string {
    if (!e || isHiddenTurn(e) || (e.type !== 'user' && e.type !== 'assistant')) return ''
    const c = e.message?.content
    let text = ''
    if (typeof c === 'string') text = cleanUserText(c)
    else if (Array.isArray(c)) {
      const blocks = c as ContentBlock[]
      text = e.type === 'user'
        ? blocks.map(userTextBlock).filter(Boolean).join(' ')
        : blocks.filter(b => b.type === 'text' && typeof b.text === 'string').map(b => b.text!).join(' ')
    }
    return text.replace(/\s+/g, ' ').trim()
  }
}

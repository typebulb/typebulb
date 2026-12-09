import { Component, div, span, a, img, pre, details, summary, type HValues } from 'domeleon'
import { icon, caret } from './icons.js'
import type { ServerEvent, Tool, Msg, IRoot } from './types.js'
import { renderMarkdown, userMarkdown, splitBulbSegments, mdPlain, type PlanFolds } from './markdown.js'
import { CopyButton } from './copyButton.js'
import { TurnView } from './turnView.js'
import { InlineBulb } from './inlineBulb.js'
import { stripFrontmatter, bulbName } from '../../../src/render.js'
import { supersededFlags, chainPositions } from './chains.js'
import { turnClassFor } from './util.js'
import { asStr, clock, displayPath, toolSummary, toolDisplayName } from '../format.js'
import { stuckToBottom } from './ui.js'
import { PASTE_DIR, PASTE_IMAGE_MIME, childName, childOpenTip } from '../events.js'
import { tagsIn, splitAtAsks, type AskPart } from '../tags.js'
import { chosenView } from './askActions.js'
import { ganttFences, planVersions } from '../plan.js'

const PASTE_MENTION_RE = new RegExp(
  `@${PASTE_DIR.replace(/\./g, '\\.')}/([\\w-]+(?:\\.[\\w-]+)*\\.(?:${Object.keys(PASTE_IMAGE_MIME).join('|')}))`, 'gi')

// The wordmark assets, copied beside the client bundle (dist/agents/). Resolved off import.meta.url
// so the mount path falls out with none hardcoded. Both are rendered; CSS picks one by the host
// theme (light → black wordmark, dark → outline).
const LOGO_LIGHT = new URL('typebulb.png', import.meta.url).href
const LOGO_DARK = new URL('typebulb-inv.png', import.meta.url).href

// A multi-line summary (a heredoc Bash command) must not break the one-line row: first line + '…'.
function oneLine(s: string): string {
  const nl = s.indexOf('\n')
  return nl === -1 ? s : s.slice(0, nl).trimEnd() + ' …'
}

// The one disclosure triangle every collapsible renders (a custom icons.ts glyph — SVG, not a font
// glyph: glyphs centre unpredictably); open is the same shape rotated by CSS.
// The abandoned-branch mark — icons.ts's custom ⊘ (the stub is still a fork; its mark says dropped).
const forkIcon = () => icon('abandoned', 'fork-icon')

// A unified diff riding in a string input (patcher's `diff`, a pasted git patch). Content-sniffed —
// an @@ hunk header plus a +/- line — so any tool qualifies, no tool-name coupling; prose can't
// trip it (no line-anchored @@).
function looksLikeUnifiedDiff(s: string): boolean {
  return /^@@/m.test(s) && /^[+-]/m.test(s)
}

// Only the ± lines, banded like the Edit diff view — file headers, @@ markers, and context lines
// are patch protocol, not what changed. A ⋯ row separates hunks. The ± marker itself is stripped
// here and re-drawn as a CSS ::before gutter glyph, so drag-select copies clean code.
function udiffView(s: string) {
  const rows: ReturnType<typeof div>[] = []
  let pastFirstHunk = false
  for (const line of s.split('\n')) {
    if (line.startsWith('@@')) {
      if (pastFirstHunk) rows.push(div({ class: 'udiff-gap' }, '⋯'))
      pastFirstHunk = true
    } else if (/^[+-]/.test(line) && !line.startsWith('+++') && !line.startsWith('---')) {
      rows.push(div({ class: ['udiff-line', line.startsWith('+') ? 'udiff-add' : 'udiff-del'] }, line.slice(1)))
    }
  }
  return div({ class: 'udiff' }, rows)
}

// Edit tools whose diff is interesting enough to auto-expand in the live session.
const EDIT_TOOLS = new Set(['Edit', 'Write', 'MultiEdit', 'NotebookEdit'])

// The path an input names, sniffed by FIELD name rather than tool name (the decoupling
// looksLikeUnifiedDiff uses) — so an MCP editor's path links without joining a hardcoded list.
// A junk path costs nothing: openFile refuses anything that isn't a real file.
function filePathOf(input: Record<string, unknown>): string | undefined {
  if (!input || typeof input !== 'object') return undefined
  return (asStr(input.file_path) ?? asStr(input.filePath) ?? asStr(input.path)) || undefined
}

// Normalize each edit tool's input to (old → new) hunks. undefined = no diff view.
type Hunk = { old?: string; new?: string }
function diffHunks(t: Tool): Hunk[] | undefined {
  const i = t.input ?? {}
  switch (t.name) {
    case 'Edit':         return [{ old: asStr(i.old_string), new: asStr(i.new_string) }]
    case 'Write':        return [{ new: asStr(i.content) }]
    case 'NotebookEdit': return [{ new: asStr(i.new_source) }]
    case 'MultiEdit':    return Array.isArray(i.edits)
      ? i.edits.map((e: { old_string?: string; new_string?: string }) => ({ old: e?.old_string, new: e?.new_string }))
      : undefined
    default:             return undefined
  }
}

// Unified-diff string inputs, if the tool carries any (patcher's patch/diff fields).
function patchesOf(t: Tool): string[] {
  return Object.values(t.input ?? {}).filter((v): v is string => typeof v === 'string' && looksLikeUnifiedDiff(v))
}


// TodoWrite's checklist input, or undefined for every other tool.
type TodoItem = { content?: string; status?: string; activeForm?: string }
function todosOf(t: Tool): TodoItem[] | undefined {
  return t.name === 'TodoWrite' && Array.isArray(t.input?.todos) ? t.input.todos as TodoItem[] : undefined
}

// "3/8 done · ◼ Verifying already-fixed findings" — counts plus the in-progress item's activeForm,
// replacing the boilerplate "Todos have been modified successfully…" result digest.
function todoDigest(todos: TodoItem[]): string {
  const done = todos.filter(td => td.status === 'completed').length
  const active = todos.find(td => td.status === 'in_progress')
  return `${done}/${todos.length} done${active ? ` · ◼ ${active.activeForm ?? active.content ?? ''}` : ''}`
}

// Flip membership of a key in an expand/open Set. The mirror's collapsibles (tools, turns, inline bulbs,
// forks) all toggle this way; callers add their own follow-up (update / recomputeChains).
function toggleInSet<T>(set: Set<T>, key: T): void {
  if (set.has(key)) set.delete(key); else set.add(key)
}

// What a turn did when it said nothing: step count + tool tally, e.g.
// "no reply text · 14 steps · Read, Grep ×3, Bash ×8". Pure data, never an inference call.
function noProseDigest(msgs: Msg[]): string {
  const counts = new Map<string, number>()
  for (const m of msgs) for (const t of m.tools) counts.set(toolDisplayName(t.name), (counts.get(toolDisplayName(t.name)) ?? 0) + 1)
  const steps = [...counts.values()].reduce((a, b) => a + b, 0)
  if (!steps) return 'no reply text'
  return `no reply text · ${steps} step${steps === 1 ? '' : 's'} · ${toolTally(msgs)}`
}

// "Read ×300, Bash ×12": a run of messages' tool calls by name, in first-seen order.
function toolTally(msgs: Msg[]): string {
  const counts = new Map<string, number>()
  for (const m of msgs) for (const t of m.tools) counts.set(toolDisplayName(t.name), (counts.get(toolDisplayName(t.name)) ?? 0) + 1)
  return [...counts].map(([n, c]) => (c > 1 ? `${n} ×${c}` : n)).join(', ')
}

// Thinking short enough to read as a note (CC's summaries run to a few hundred characters) shows
// inline and counts as the turn's prose; a long chain of thought (pi's runs to pages) stays folded.
const BRIEF_THINKING = 600
function briefThinking(m: Msg): boolean {
  const t = m.thinking.trim()
  return m.role === 'assistant' && !!t && t.length <= BRIEF_THINKING
}
// What Reply and Summary show of an assistant row.
function readable(m: Msg): boolean {
  return m.role === 'assistant' && (!!m.text || !!m.body || briefThinking(m))
}

// Messages panel: scrolling area, bubbles, expanded-tool set, sticky-bottom.
// No optimistic render — the bulb drives nothing; turns appear only once CC
// writes them to the JSONL.
export class MessageList extends Component {
  messages: Msg[] = []
  // Each message's plan fences (TB-Agent-Schedule.md), re-read only when its text changes, and their
  // versions; the latest keys the messages holding one, so an older plan folds as a new one lands.
  #plans = new WeakMap<Msg, { text: string; fences: string[] }>()
  #planFolds: PlanFolds = { versions: new Map(), latest: 0, at: new Map() }
  openTools = new Set<string>()                    // tool ids whose body is expanded
  expandedForks = new Set<number>()                // fork-stub msg ids whose abandoned branch the user expanded
  expandedAgents = new Set<number>()               // sub-agent hand-back msg ids the user opened; they start folded
  expandedScriptCalls = new Set<number>()          // first msg id of each run of script calls the user opened
  expandedInlineBulbs = new Set<string>()               // inline bulb keys whose folded (superseded) version the user re-expanded
  copyButtons: CopyButton[] = []                   // public so domeleon discovers these child components
  turnViews: TurnView[] = []                       // ditto — one per turn, owning its Raw | Reply | Summary selector
  liveTurnView = new TurnView(() => this.update()) // the live tail's own, until a durable row of its turn lands
  inlineBulbs: InlineBulb[] = []                      // ditto — one per ````bulb```` inline bulb across the transcript
  scrollEl?: HTMLElement

  #idSeq = 0
  #inlineSeq = 0
  #superseded = new Set<InlineBulb>()               // recomputed per chain pass; drives fold-vs-live in #renderBody
  #stuckToBottom = true
  #draftScroll = new Map<number, { top: number; stuck: boolean }>()  // per-card scroll state across draft remounts (see #draftBulbCard; the thinking pre parks under -1)
  #draftLen = 0                                    // shrink detector: a new in-flight message resets the card scroll state
  #draftThinkingOpen?: boolean                     // the draft's <details> recreates on every growth tick; this carries an EXPLICIT toggle across (undefined ⇒ the live default)
  // Pasted-image thumbnails (TB-Agent-Composer-Toolkit.md Piece 6): data-URLs by filename, fetched
  // once via composerPasteRead; dropped on clear() so a long-lived tab doesn't hoard image payloads.
  #pasteThumbs = new Map<string, string | 'pending' | 'failed'>()

  get parent() { return this.ctx.parent as unknown as IRoot }

  // ===== Public mutators called by Root =====

  clear() {
    for (const e of this.inlineBulbs) e.dispose()
    this.messages = []
    this.expandedForks.clear()
    this.expandedAgents.clear()
    this.expandedScriptCalls.clear()
    this.expandedInlineBulbs.clear()
    this.#pasteThumbs.clear()
    this.#superseded = new Set()
    this.copyButtons = []
    this.turnViews = []
    this.liveTurnView.reset()
    this.inlineBulbs = []
  }

  // A copy button registered in copyButtons so domeleon discovers/manages it.
  #makeCopy(text: string): CopyButton {
    const copy = new CopyButton(text)
    this.copyButtons.push(copy)
    return copy
  }

  // Ditto for a turn's Raw | Reply | Summary selector. Its onChange is a plain update: the selector
  // sits at the start of the assistant portion, above every body it switches, so no scroll correction
  // is wanted (a shrink past the end clamps to the same place either way).
  #makeTurnView(): TurnView {
    const s = new TurnView(() => this.update())
    this.turnViews.push(s)
    return s
  }

  // Build a Msg with its own copy button (when there's text to copy).
  #addMessage(m: Omit<Msg, 'copy'>): Msg {
    const msg: Msg = { ...m, copy: m.text ? this.#makeCopy(m.text) : undefined }
    this.messages.push(msg)
    return msg
  }

  // The current turn's context in one backward pass to its last user message: the joined assistant
  // prose (feeds the shared turn-level copy in Reply view) and the user message itself (feeds the
  // Summary tab, which sends it as context with the prose, TB-Summarize-Eval.md; '' when the turn
  // has no user message, so the tab then degrades to the prose alone).
  #turnContext(): { prose: string; user: string } {
    const prose: string[] = []
    for (let i = this.messages.length - 1; i >= 0; i--) {
      const m = this.messages[i]!
      if (m.role === 'user') return { prose: prose.join('\n\n'), user: m.text }
      if (m.text) prose.unshift(m.text)
    }
    return { prose: prose.join('\n\n'), user: '' }
  }

  // Set right before navigating to a new chat (session-switch) so the
  // next render lands at the bottom of the new transcript rather than carrying
  // over the previous scroll position.
  stickToBottomNextRender() {
    this.#stuckToBottom = true
  }

  /** Land at the top on the next render: a child's page opens at its header, not its tail. */
  toTopNextRender() {
    this.#stuckToBottom = false
    this.#toTop = true
  }
  #toTop = false

  // ===== apply() dispatch =====

  // Consecutive user sends (no assistant turn between) are one intent split across messages — fold into a
  // single bubble (segments, divided by a rule in userMarkdown), not a stack of turns. Shared by applyUser
  // and the orphan-branch builder so both fold the same way.
  #mergeUserText(prev: Msg, text: string) {
    prev.segments = [...(prev.segments ?? [prev.text]), text]
    prev.text = prev.segments.join('\n\n')
  }

  applyUser(e: Extract<ServerEvent, { type: 'user' }>) {
    const prev = this.messages[this.messages.length - 1]
    // An agent's hand-back is its own framed turn, so it neither folds into an adjacent send nor
    // takes one into itself (TB-Agent-Children.md).
    if (prev && prev.role === 'user' && !e.agent && !prev.agent) {   // an assistant message between resets the run
      this.#mergeUserText(prev, e.text)
      if (prev.copy) prev.copy.setText(prev.text)
      else if (prev.text) prev.copy = this.#makeCopy(prev.text)
      return
    }
    this.#addMessage({ id: ++this.#idSeq, role: 'user', text: e.text, thinking: '', tools: [], agent: e.agent, authored: e.authored, at: e.at })
  }

  applyAssistant(e: Extract<ServerEvent, { type: 'assistant' }>) {
    const startsTurn = this.messages[this.messages.length - 1]?.role !== 'assistant'
    const msg = this.#addMessage({
      id: ++this.#idSeq,
      role: 'assistant',
      text: e.text,
      thinking: e.thinking,
      tools: e.tools.map(t => ({ ...t, isError: false, at: e.at })),
      error: e.error,
      virtual: e.virtual,
      at: e.at,
      asks: e.error ? undefined : tagsIn(e.text).filter(t => t.kind === 'Ask').map(t => ({ id: t.id, text: t.text })),
    })
    // Prose mode shows one copy per turn over the joined assistant prose — the per-message split is
    // tool-call timing, not authorship. Share one CopyButton across the turn's consecutive assistant
    // messages (reuse the previous one's when same-turn, else start fresh) and keep its text current
    // as the turn grows; bubble() renders it on the turn's last prose bubble.
    const prev = this.messages[this.messages.length - 2]
    const ctx = this.#turnContext()
    msg.turnCopy = (prev?.role === 'assistant' && prev.turnCopy) || this.#makeCopy('')
    msg.turnCopy.setText(ctx.prose)
    // The per-turn Raw | Reply | Summary selector shares the turn the same way. setText drops a
    // summary the turn has since outgrown — what's on screen must be what was summarized.
    msg.turnView = (prev?.role === 'assistant' && prev.turnView) || this.#makeTurnView()
    // The live tail's own row owns Raw/Reply until this turn's first durable assistant row lands; carry
    // an explicit click across that handoff, while an untouched live tail falls back to Raw by default.
    if (startsTurn) msg.turnView.adoptLiveOverride(this.liveTurnView.takeOverride())
    msg.turnView.setText(ctx.prose, ctx.user)
    this.#attachInlineBulbs(msg, e.text)
    this.#recomputeChains()
    // Auto-expand live edits; leave historical (replayed) ones collapsed.
    if (e.live) {
      for (const t of e.tools) {
        if (EDIT_TOOLS.has(t.name)) this.openTools.add(t.id)
      }
    }
  }

  // Live ````bulb```` inline bulbs: split the text into markdown chunks + bulb sources, turning each
  // source into a InlineBulb registered in inlineBulbs (so domeleon manages it) and stored on
  // msg.body for #renderBody. Only messages with a bulb fence get a body; the rest stay plain.
  #attachInlineBulbs(msg: Msg, text: string) {
    const segs = splitBulbSegments(text)
    if (!segs.some(s => s.kind === 'bulb')) return
    msg.body = segs.map(s => {
      if (s.kind === 'md') return s.text
      const bulb = new InlineBulb(s.source, `inline-${this.#inlineSeq++}`)
      this.inlineBulbs.push(bulb)
      return bulb
    })
  }

  // Recompute same-name chain state (TB-Agent-Mirror-Inline.md, Iteration): mark superseded
  // inline bulbs and set each inline bulb's mount state — only a run's live tail (or one the user re-expanded) stays
  // mounted; the rest unmount so they stop taking height and processing. Runs when inline bulbs are added or an
  // expansion toggles, never during render (setMounted has side effects).
  #recomputeChains() {
    const names = this.inlineBulbs.map(e => e.name)
    const flags = supersededFlags(names)
    const pos = chainPositions(names)
    this.#superseded = new Set(this.inlineBulbs.filter((_, i) => flags[i]))
    // Position before mount: the status forward tags lines `v<N>`, so an inline bulb must know its position
    // before anything it logs (setMounted can kick off the compile). Mount the live tail, plus any
    // folded version the user has expanded (so its render/error shows).
    this.inlineBulbs.forEach((e, i) => {
      e.setChainPosition(pos[i]!)
      e.setMounted(!flags[i] || this.expandedInlineBulbs.has(e.key))
    })
  }

  #toggleInline(key: string) {
    toggleInSet(this.expandedInlineBulbs, key)
    this.#recomputeChains()
    this.update()
  }

  applyToolResult(e: Extract<ServerEvent, { type: 'tool_result' }>) {
    const t = this.#findTool(e.id)
    if (t) { t.result = e.content; t.isError = e.isError; t.digest = e.digest; t.doneAt = e.at }
  }

  /** Show one tool call in the transcript: its turn switched to Raw, the row scrolled into view and
   *  briefly marked. The Tasks view's step citations land here. */
  revealTool(id: string) {
    const msg = this.messages.find(m => m.tools.some(t => t.id === id))
    if (!msg) return
    msg.turnView?.showRaw()
    this.#stuckToBottom = false
    // Two frames: the first lets the Raw re-render land, the second finds its row.
    requestAnimationFrame(() => requestAnimationFrame(() => {
      const el = document.getElementById(`tool-${id}`)
      if (!el) return
      el.scrollIntoView({ block: 'center' })
      el.classList.add('revealed')
      setTimeout(() => el.classList.remove('revealed'), 1600)
    }))
  }

  /** Show the assistant message written at `at` whose text holds `needle`: the board's way back to
   *  the reply a tag came from (TB-Agent-Board.md). Retried briefly, since a return from a child
   *  re-emits the session's transcript first. */
  revealAt(at: number, needle: string, tries = 15) {
    const msg = this.messages.find(m => m.role === 'assistant' && m.at === at && m.text.includes(needle))
      ?? this.messages.find(m => m.role === 'assistant' && m.at === at)
    if (!msg) { if (tries > 0) setTimeout(() => this.revealAt(at, needle, tries - 1), 200); return }
    this.#stuckToBottom = false
    requestAnimationFrame(() => requestAnimationFrame(() => {
      const el = document.getElementById(`msg-${msg.id}`)
      if (!el) return
      el.scrollIntoView({ block: 'center' })
      el.classList.add('revealed')
      setTimeout(() => el.classList.remove('revealed'), 1600)
    }))
  }

  // An abandoned branch the server surfaced at this point in the stream (TB-LostMessage.md). It rides in
  // as a `fork`-role pseudo-message whose position in `messages` IS the fork parent's slot (the event
  // arrives right after the parent's own events). Its orphan content is pre-built into `sub` Msgs now,
  // rendered read-only only when the stub is expanded — no live inline bulbs, no copy pills.
  applyFork(e: Extract<ServerEvent, { type: 'fork' }>) {
    const sub = this.#buildSubMessages(e.events)
    this.#addMessage({ id: ++this.#idSeq, role: 'fork', text: '', thinking: '', tools: [], fork: { count: e.count, sub } })
  }

  // Turn an orphan branch's server events into renderable Msgs — a trimmed twin of applyUser/
  // applyAssistant/applyToolResult (no inline bulbs, no copy buttons, no chain bookkeeping): orphan content
  // is historical and read-only, so it needs only text, thinking, and tool rows.
  #buildSubMessages(events: ServerEvent[]): Msg[] {
    const out: Msg[] = []
    for (const ev of events) {
      if (ev.type === 'user') {
        const prev = out[out.length - 1]
        if (prev && prev.role === 'user') this.#mergeUserText(prev, ev.text)
        else out.push({ id: ++this.#idSeq, role: 'user', text: ev.text, thinking: '', tools: [] })
      } else if (ev.type === 'assistant') {
        out.push({ id: ++this.#idSeq, role: 'assistant', text: ev.text, thinking: ev.thinking, tools: ev.tools.map(t => ({ ...t, isError: false })) })
      } else if (ev.type === 'tool_result') {
        const t = out.flatMap(m => m.tools).find(t => t.id === ev.id)
        if (t) { t.result = ev.content; t.isError = ev.isError; t.digest = ev.digest }
      }
    }
    return out
  }

  #findTool(id: string): Tool | undefined {
    return this.messages.flatMap(m => m.tools).find(t => t.id === id)
  }

  // ===== Scroll behavior =====

  scrollSoon() {
    requestAnimationFrame(() => {
      if (this.scrollEl && this.#toTop) { this.scrollEl.scrollTop = 0; this.#toTop = false }
      else if (this.scrollEl && this.#stuckToBottom) this.scrollEl.scrollTop = this.scrollEl.scrollHeight
    })
  }

  // Sticky-bottom: a scroll-up past 50px from the bottom disengages autoscroll
  // until the user scrolls back within it. Programmatic scrolls land at
  // scrollHeight, so they keep stuck=true.
  onScroll() {
    const el = this.scrollEl
    if (!el) return
    this.#stuckToBottom = stuckToBottom(el, 50)
  }

  // ===== Views =====

  view() {
    this.#numberPlans()
    return div({
      class: 'messages',
      // Keyed, so a return from a view that held this slot (the board, the diff doc, a Status view)
      // mounts it afresh, and the mount lands at the tail unless a reveal has aimed it elsewhere.
      key: 'messages',
      onScroll: () => this.onScroll(),
      onMounted: (el: Element) => { this.scrollEl = el as HTMLElement; this.scrollSoon() },
    },
      this.parent.ready ? this.renderMessages() : div({ class: 'note' }, 'Connecting…'),
    )
  }

  // Group the flat list into turns (a user message + the assistant bubbles that
  // follow it), then render each. The turn index cycles a palette CSS class for
  // the left-edge stripe.
  renderMessages() {
    const groups: { idx: number; msgs: Msg[] }[] = []
    let turn = -1
    for (const msg of this.messages) {
      if (msg.role === 'user' || groups.length === 0) {
        if (msg.role === 'user') turn++
        groups.push({ idx: Math.max(0, turn), msgs: [msg] })   // clamp orphan-assistant to slot 0
      } else {
        groups[groups.length - 1]!.msgs.push(msg)
      }
    }
    // The echo belongs to a new, not-yet-durable turn, so it makes the last durable group settled
    // even while the mirror is working. Without an echo, the durable tail itself is the live turn.
    const echo = this.parent.echo
    const draft = this.parent.draft
    const durableLive = this.parent.working && !echo
    const out = groups.flatMap((g, gi) => this.renderTurn(g.msgs, g.idx, durableLive && gi === groups.length - 1))
    // A little branding at the top of every conversation — synthetic content that scrolls with the
    // transcript (fills the emptiness of a fresh chat, sits above the history on a long one). Not a
    // Msg: it stays out of turn-grouping, search, and turn-representation selection.
    // A child open: its page leads, in the masthead's place, above its transcript.
    const child = this.parent.childPage()
    if (child) return [child.view(), ...out]
    out.unshift(this.#masthead())
    // The composer driver's in-flight assistant message (TB-Agent-Composer.md): one ephemeral bubble
    // after the transcript, continuing the current turn's stripe. NOT a Msg — it never joins
    // `messages`, search, or collapse (Invariant C1); the durable row replaces it when the entry lands.
    // The echo (the just-sent prompt awaiting its durable row) renders above the draft with the stripe
    // index its landed row will get, so the handoff never shifts colors.
    const tailTurn = echo ? turn + 1 : Math.max(0, turn)
    // The live turn's own selector, shared with the draft so a selection cannot jump as a row lands.
    // Only ever the live turn's: while an echo stands, the last durable group is the PREVIOUS turn,
    // whose selector says nothing about where this one's row goes.
    const tailMsgs = durableLive ? groups[groups.length - 1]?.msgs ?? [] : []
    const tailSelector = [...tailMsgs].reverse().find(m => m.role === 'assistant')?.turnView
    // The draft carries the row only while no durable bubble hosts it — #selectorHost, the same rule
    // renderTurn just used, so exactly one row exists and it is above everything it switches.
    const tailHosted = !!tailSelector && !!this.#selectorHost(tailMsgs, tailSelector, true)
    if (echo) out.push(this.#echoBubble(echo, tailTurn))
    if (draft) out.push(this.#draftBubble(draft, tailTurn, tailSelector, !tailHosted))
    else {
      this.#draftScroll.clear(); this.#draftThinkingOpen = undefined
      // A live turn with nothing streaming into a draft — between two messages, or any turn the
      // mirror only watches (a terminal session has no driver to stream from). The draft's own wait
      // line covers it, so the shimmer tracks the TURN rather than the draft's shorter lifetime.
      if (this.parent.working) out.push(this.#draftBubble({ text: '', thinking: '', tool: this.#activeVerb() }, tailTurn, tailSelector, !tailHosted))
      else this.liveTurnView.reset()
    }
    return out
  }

  // The verb a live turn is mid-way through, read from the transcript itself: the newest assistant
  // message's tool call with no result yet. Harness-neutral by construction — both adapters emit
  // tool calls and match results by id — so a watched Claude turn names its verb exactly like a
  // driven pi one, with nothing harness-specific to wire. Undefined ⇒ the bubble says 'working…'
  // (the model is composing, not calling).
  #activeVerb(): string | undefined {
    for (let i = this.messages.length - 1; i >= 0; i--) {
      const m = this.messages[i]!
      if (m.role !== 'assistant') continue
      return m.tools.find(t => t.result === undefined)?.name
    }
    return undefined
  }

  // Top-of-transcript wordmark + tagline. Both logos render; CSS shows the one matching the host
  // theme (no JS, so a live theme flip needs no re-render).
  #masthead() {
    return div({ class: 'masthead', key: 'masthead' },
      img({ class: 'masthead-logo light', src: LOGO_LIGHT, alt: 'typebulb' }),
      img({ class: 'masthead-logo dark', src: LOGO_DARK, alt: 'typebulb' }),
      // The mirror's two halves: the 💡 explorer (its glyph points at the real pill in the status
      // bar) and the live transcript. Not a list of renderable formats — those are on screen the
      // moment there are any, so naming them spends the line on what the page already shows.
      div({ class: 'masthead-tagline' }, 'run and publish bulbs 💡 your agent’s session live here, bulbs rendered inline'),
    )
  }

  // The ephemeral user bubble for a prompt the driver accepted but pi hasn't flushed to the session
  // file yet. Keyed by content so a rapid re-send remounts and re-renders the markdown.
  #echoBubble(text: string, turnIdx: number) {
    return div({ class: ['bubble', 'user', turnClassFor(turnIdx)], key: `echo-${text.length}` },
      this.#mdDiv(`md-echo-${text.length}`, userMarkdown({ id: -1, role: 'user', text, thinking: '', tools: [] })))
  }

  // Keyed by content length so growth remounts the node and re-renders the markdown — onMounted
  // fires only on mount, and a draft is the one place bubble text changes after creation. Its local
  // selector defaults to Raw: thinking/tool activity is the useful live representation; Reply hides
  // that chrome but keeps any emitted prose. A durable tail shares its own selector with the draft.
  #draftBubble(draft: { text: string; thinking: string; tool?: string }, turnIdx: number, turnView?: TurnView, showSelector = true) {
    const key = `draft-${draft.text.length}-${draft.thinking.length}`
    if (draft.text.length < this.#draftLen) this.#draftScroll.clear()
    this.#draftLen = draft.text.length
    const view = turnView ?? this.liveTurnView
    const raw = view.raw(true)
    const showThinking = raw && !!draft.thinking
    const tool = raw ? draft.tool : undefined
    const liveThinking = !draft.text.trim() && !tool          // thinking is still the streaming tail
    const wait = raw && (tool ? `${toolDisplayName(tool)}…`
      : draft.text.trim() || showThinking ? null : 'working…')
    return div({ class: ['bubble', 'assistant', 'draft', turnClassFor(turnIdx)], key },
      showSelector ? view.view(true) : null,
      showThinking
        ? details({
            class: 'thinking',
            // Live thinking is OPEN (this bubble IS the live turn; the durable row that replaces it
            // collapses it again). Unconditional, not keyed to `liveThinking`: the box must not slam
            // shut mid-message when prose starts. A default is not a choice, so a toggle overrides.
            open: this.#draftThinkingOpen ?? true,
            // Track state ONLY — never touch scroll from here. <details> queues a toggle task every
            // time the per-tick remount re-adds `open` (measured: one per remount, not per click), so
            // any scroll write in this handler yanks the reader to the bottom on every delta.
            onToggle: (e: Event) => { this.#draftThinkingOpen = (e.currentTarget as HTMLDetailsElement).open },
          }, summary(liveThinking
               ? span({ class: 'shimmer-text shimmer-slow' }, 'thinking…')
               : 'thinking'),
             this.#draftThinkingPre(draft.thinking)) : null,
      draft.text.trim() ? this.#draftBody(key, draft.text) : null,
      wait ? div({ class: 'draft-wait shimmer-text shimmer-slow' }, wait) : null,
    )
  }

  // Draft text with a bulb in it renders the bulb as a capped code card, not prose — an unclosed
  // trailing fence parses as a fence-to-end-of-input, so splitBulbSegments catches a bulb
  // mid-stream for free. The ephemeral draft never mounts a live inline bulb; the durable row's
  // InlineBulb takes the same slot when the entry lands (the card "flips from code to run").
  #draftBody(key: string, text: string) {
    const segs = splitBulbSegments(text)
    if (!segs.some(s => s.kind === 'bulb')) return this.#mdDiv(key, renderMarkdown(text))
    return segs.map((s, i) => s.kind === 'md'
      ? (s.text.trim() ? this.#mdDiv(`${key}-md-${i}`, renderMarkdown(s.text)) : null)
      : this.#draftBulbCard(s.source, i))
  }

  // Shared scroll wiring for a capped draft pane that remounts per growth tick: stick to the live
  // edge within 50px of the bottom, else restore the reader's place (#draftScroll survives the
  // remounts; `slot` is the bulb segment index, or -1 for the thinking pre). The element carrying
  // this MUST also carry a content-derived key — onMounted refires only on remount (the #mdDiv
  // rule; an unkeyed element's hook fires once and the pane stops following).
  #stickyScroll(slot: number, fill?: (el: HTMLElement) => void) {
    return {
      onScroll: (e: Event) => {
        const el = e.currentTarget as HTMLElement
        this.#draftScroll.set(slot, { top: el.scrollTop, stuck: stuckToBottom(el, 50) })
      },
      onMounted: (el: Element) => {
        fill?.(el as HTMLElement)
        const st = this.#draftScroll.get(slot)
        ;(el as HTMLElement).scrollTop = st && !st.stuck ? st.top : el.scrollHeight
      },
    }
  }

  // The streaming thinking pane — the bulb card's system via #stickyScroll, nothing bespoke.
  #draftThinkingPre(text: string) {
    return pre({ key: `think-${text.length}`, ...this.#stickyScroll(-1) }, text.trim())
  }

  // A streaming bulb's code card: shimmer header + ticking line count over the standard
  // .bulb-code listing, height-capped, stuck to the bottom as it grows. The draft bubble
  // remounts on every growth tick (the length key), so scroll state lives in #draftScroll
  // keyed by segment index — a user scrolled up to peek keeps their place.
  #draftBulbCard(source: string, i: number) {
    const name = bulbName(source)
    const lines = source.split('\n').length
    return div({ class: 'md', key: `draft-bulb-${i}` },
      div({ class: 'embed bulb-streaming' },
        div({ class: 'bulb-streaming-head' },
          span('💡 '),
          span({ class: 'shimmer-text shimmer-slow' }, `${name ? `${name} — ` : ''}writing…`),
          span({ class: 'bulb-streaming-count' }, `${lines} lines`)),
        div({
          class: ['bulb-code', 'md'],
          key: `bulb-code-${source.length}`,
          ...this.#stickyScroll(i, el => { el.innerHTML = mdPlain.render(stripFrontmatter(source)) }),
        })))
  }

  // Every turn is locally represented rather than globally mode-switched. Settled prose turns default
  // to Reply; the one live durable turn defaults to Raw. A selector's optional explicit override
  // survives the default changing at completion, while a never-touched tail naturally settles Reply.
  renderTurn(msgs: Msg[], turnIdx: number, live: boolean) {
    // Reply and Summary render from `visible`, which holds no fork stub: an abandoned branch is trace,
    // so it is Raw's alone (TB-LostMessage.md), and Raw renders from `msgs`.
    const visible = msgs.filter(m => m.role === 'user' || readable(m))
    const firstProse = visible.find(readable)
    const lastProse = [...visible].reverse().find(readable)
    // A turn selects off its newest assistant row rather than its newest PROSE row — every row of a
    // turn shares one selector — so a turn of pure tool work has tabs like any other, hosted on its
    // placeholder in Reply. Only a turn with no assistant row at all (a prompt awaiting its reply)
    // has nothing to switch.
    const lastAssistant = [...msgs].reverse().find(m => m.role === 'assistant')
    const turnView = (lastProse ?? lastAssistant)?.turnView
    if (!turnView) return this.#renderPromptOnlyTurn(msgs, turnIdx)
    // The selector's display mode determines how the turn is rendered. A non-empty summary is only
    // ever set from this turn's prose, so `firstProse` exists wherever it is read.
    const host = this.#selectorHost(msgs, turnView, live)
    if (turnView.raw(live)) return this.#renderRawTurn(msgs, turnIdx, host, turnView, live)
    if (turnView.summary) return this.#renderSummaryTurn(turnIdx, visible, firstProse!, turnView, live)
    return this.#renderReplyTurn(msgs, turnIdx, visible, host, lastProse, turnView, live)
  }

  // The one rule for which bubble carries a turn's selector, so the row is always above every body it
  // switches: Raw renders every assistant row AND the turn's fork stubs, so the turn's FIRST non-user
  // row hosts it — not its first prose, which would leave the row under the thinking, tool steps, and
  // abandoned branches that opened the turn. Reply and Summary render prose alone, so its first prose
  // bubble hosts. Undefined ⇒ nothing in the turn hosts it yet, and the draft beneath carries it,
  // which is that view's assistant portion start.
  #selectorHost(msgs: Msg[], turnView: TurnView, live: boolean): Msg | undefined {
    if (turnView.raw(live)) return msgs.find(m => m.role !== 'user')
    return msgs.find(readable)
  }

  // A turn with no assistant row at all — a prompt whose reply hasn't landed. Nothing to switch
  // between, so no selector; render every message as a plain bubble.
  #renderPromptOnlyTurn(msgs: Msg[], turnIdx: number) {
    return msgs.map(m => m.role === 'fork' ? this.forkStub(m, turnIdx) : this.bubble(m, turnIdx))
  }

  // Raw: the full chronological trace — every assistant row, thinking, tools, per-message copy, and
  // the turn's abandoned-branch stubs, which no other view renders. A run of calls a script made
  // folds into one row: the script's own row above already says what it returned.
  #renderRawTurn(msgs: Msg[], turnIdx: number, host: Msg | undefined, turnView: TurnView, live: boolean) {
    const out = []
    for (let i = 0; i < msgs.length; i++) {
      const m = msgs[i]!
      if (m.virtual) {
        let j = i
        while (msgs[j + 1]?.virtual) j++
        const run = msgs.slice(i, j + 1)
        out.push(this.#scriptCallsRow(run, turnIdx, host && run.includes(host) ? turnView.view(live) : undefined))
        i = j
      } else out.push(m.role === 'fork'
        ? this.forkStub(m, turnIdx, m === host ? turnView : undefined, live)
        : this.bubble(m, turnIdx, undefined, true, m === host ? turnView : undefined, true, live))
    }
    return out
  }

  #scriptCallsRow(run: Msg[], turnIdx: number, head?: ReturnType<typeof div>) {
    const id = run[0]!.id
    const n = run.reduce((k, m) => k + m.tools.length, 0)
    const body = this.expandedScriptCalls.has(id)
      ? div({ class: 'script-calls' }, run.flatMap(m => m.tools.map(t => this.tool(t))))
      : undefined
    // A command that failed inside a script is the script's outcome, said on its row.
    const failed = run.reduce((k, m) => k + m.tools.filter(t => t.isError).length, 0)
    const label = [`${n} call${n === 1 ? '' : 's'} from scripts: ${toolTally(run)}`, failed ? span({ class: 'cs-pill bad script-failed' }, `${failed} failed`) : null]
    return this.#collapsibleRow(`script-calls-${id}`, turnIdx, this.expandedScriptCalls, id, label, head, body, 'trace-only')
  }

  // Reply: exact authored prose — user messages and the last assistant bubble, no chrome, turn-level
  // copy. A settled turn that said nothing renders a placeholder in the prose's slot (what it did
  // instead), and that placeholder hosts the row: every view then has an assistant portion, so the
  // selector always has a home. A LIVE turn's reply is still arriving, so the draft carries the row
  // and a "no reply text" line would be contradicting the text streaming under it.
  #renderReplyTurn(msgs: Msg[], turnIdx: number, visible: Msg[], host: Msg | undefined, lastProse: Msg | undefined, turnView: TurnView, live: boolean) {
    const out = visible.map(m => {
      const copy = m.role === 'user' ? m.copy : m === lastProse ? m.turnCopy : undefined
      return this.bubble(m, turnIdx, copy ?? null, true, m === host ? turnView : undefined, false, live)
    })
    if (host || live) return out
    // The prose slot is right after the prompt: a turn's user messages merge into one bubble.
    out.splice(visible[0]?.role === 'user' ? 1 : 0, 0, this.#noProseBubble(msgs, turnIdx, turnView))
    return out
  }

  // Summary: one compressed bubble in place of all assistant prose — the turn's user messages stay
  // visible. It takes the FIRST prose slot, the same one Reply hosts the row in, so the row does not
  // move as the reader flips between them.
  #renderSummaryTurn(turnIdx: number, visible: Msg[], firstProse: Msg, turnView: TurnView, live: boolean) {
    return visible.flatMap(m => {
      if (m.role === 'assistant') return m === firstProse
        ? [this.#summaryBubble(m, turnIdx, turnView.summary, turnView)] : []
      return [this.bubble(m, turnIdx, m.copy ?? null, true, undefined, false, live)]
    })
  }

  // A turn that said nothing still shows what it did, in the collapsed-stub voice: the tally reads
  // without expanding, which is the point of Reply on ninety tool calls. Carries the turn's selector,
  // so the trace is one click away.
  #noProseBubble(msgs: Msg[], turnIdx: number, turnView: TurnView) {
    return div({ class: ['bubble', 'assistant', turnClassFor(turnIdx)], key: `no-prose-${turnIdx}` },
      turnView.view(false),
      div({ class: 'no-prose' }, noProseDigest(msgs)),
    )
  }

  // Shared shell for the mirror's collapsed fork rows: a .bubble carrying the turn stripe (color
  // continuous with the turn) and a clickable .turn-summary header (caret + label) that toggles its
  // open set; the fork additionally shows its orphan body beneath when open.
  // `head` is the turn's selector row when this stub opens the turn's trace, so the row stays above
  // everything it switches.
  #collapsibleRow(key: string, turnIdx: number, set: Set<number>, id: number, label: HValues, head?: ReturnType<typeof div>, body?: ReturnType<typeof div>, cls = '') {
    const expanded = set.has(id)
    return div({ class: ['bubble', 'assistant', cls, turnClassFor(turnIdx)], key },
      head ?? null,
      div({ class: 'turn-summary', onClick: () => { toggleInSet(set, id); this.update() } },
        caret(expanded),
        span({ class: 'turn-summary-text' }, label),
      ),
      body ?? null,
    )
  }

  // Collapsed stub for an abandoned branch (TB-LostMessage.md): a count label, expanding to the orphan's
  // read-only messages beneath. Additive, never replacing the live transcript. Raw-only (the branch is
  // trace, not this turn's reply), so it can be the row that hosts the turn's selector.
  forkStub(msg: Msg, turnIdx: number, turnView?: TurnView, live = false) {
    const f = msg.fork!
    const body = this.expandedForks.has(msg.id)
      ? div({ class: 'fork-body' }, f.sub.map(sub => this.bubble(sub, turnIdx, undefined, false)))
      : undefined
    const label = [forkIcon(), ` ${f.count} message${f.count === 1 ? '' : 's'} on an abandoned branch`]
    return this.#collapsibleRow(`fork-${msg.id}`, turnIdx, this.expandedForks, msg.id, label, turnView?.view(live), body)
  }

  // `copy` is the pill to render (defaults to the message's own). Reply passes the shared turn-level
  // copy on its last prose bubble; Raw keeps each individual trace message's ordinary copy. `stripe`
  // is the left turn-color bar; orphan-branch sub-bubbles pass false to avoid recursive nesting.
  // `raw` says whether this bubble renders trace chrome; `live` lets the selector omit Summary.
  bubble(msg: Msg, turnIdx: number, copy: CopyButton | null | undefined = msg.copy, stripe = true, turnView?: TurnView, raw = true, live = false) {
    // Trace-only bubbles (thinking and tool steps, no prose) sit tighter (CSS adjacent-sibling rule)
    // so a chain of steps doesn't waste vertical space.
    const traceOnly = msg.role === 'assistant' && !msg.text && (!!msg.thinking || msg.tools.length > 0)
    // A sub-agent's hand-back folds to its head: the report is the parent's to read, and a run of
    // them otherwise buries the conversation around it.
    const folded = !!msg.agent && !this.expandedAgents.has(msg.id)
    return div({ class: ['bubble', msg.role, msg.agent ? 'agent' : '', folded ? 'folded' : '', msg.error ? 'error' : '', traceOnly ? 'trace-only' : '', stripe ? turnClassFor(turnIdx) : ''], key: msg.id, id: `msg-${msg.id}` },
      turnView ? turnView.view(live) : null,
      msg.agent ? this.#agentHead(msg, folded) : null,
      folded ? null : [
      // Brief thinking reads inline, in Reply too; a long chain stays folded, and Raw's alone. Trimmed:
      // thinking ends in blank lines, which pre-wrap would render as dead space.
      briefThinking(msg) ? div({ class: 'thinking-brief' }, this.#mdDiv(`think-${msg.id}`, renderMarkdown(msg.thinking.trim())))
        : raw && msg.thinking ? details({ class: 'thinking' }, summary('thinking'), pre(msg.thinking.trim())) : null,
      this.#renderBody(msg),
      msg.role === 'user' ? this.#pasteThumbView(msg) : null,
      raw ? msg.tools.map(t => this.tool(t)) : null,
      this.#controls(copy),
      ],
    )
  }

  // The hand-back's frame: the agents pill's glyph, and — when the id resolves to a child of this
  // session — its kind and description, clicking through to that transcript (TB-Agent-Children.md).
  // An id that resolves to nothing still frames: the turn is the agent's either way, and saying so
  // is the point. The same list and the same gesture the `Agent` tool row uses, keyed by id not spawn.
  // The rest of the head toggles the fold; folded, it carries the report's first line.
  #agentHead(msg: Msg, folded: boolean) {
    const from = msg.agent!.from
    const child = this.parent.children.find(c => c.id === from)
    const first = folded ? msg.text.split('\n').map(l => l.replace(/^[#>*\-\s]+/, '').trim()).find(Boolean) ?? '' : ''
    return div({ class: 'agent-head', title: folded ? 'Show the report' : 'Fold the report',
        onClick: () => { toggleInSet(this.expandedAgents, msg.id); this.update() } },
      caret(!folded),
      span({ class: 'glyph-img' }, '🤖'),
      span({ class: 'agent-kind' }, child?.kind ?? 'agent'),
      child
        ? a({ class: 'agent-name', title: childOpenTip(child),
              onClick: (e: MouseEvent) => { e.preventDefault(); e.stopPropagation(); this.parent.openChild(child.id) } },
            childName(child))
        : span({ class: 'agent-name' }, from.slice(0, 8)),
      first ? span({ class: 'agent-preview' }, first) : null,
    )
  }

  // An ask's row, under the paragraph that asked it (TB-Agent-Board.md). One card for its whole life:
  // open, the board's own answer row; answered or closed, the answer drawn as the button clicked, then
  // what settled it. A version since reworded points below, with no buttons. Only the session's own
  // asks: one a sub-agent wrote is answered from the board.
  #askRow(ask: AskPart) {
    const t = this.parent.threads.find(x => x.id === ask.id)
    if (!t?.ask || t.ask.from) return null
    const head = (label: string) => this.#askHead(label, ask.id)
    if (t.ask.text !== ask.text) return this.#askAgain(ask.id)
    if (t.state === 'open') return div({ class: 'ask-row open' }, head('Waiting on you'), this.parent.askRow(t))
    const closed = t.state === 'answered' ? undefined : t.latest
    return div({ class: 'ask-row settled' },
      head(closed ? closed.kind : `Answered ${clock(t.answer!.at)}`),
      t.answer ? chosenView(t.answer, false) : null,
      div({ class: 'ask-row-closed' }, closed
        ? a({ class: 'cs-link', title: 'Show where it was settled', onClick: (e: MouseEvent) => { e.preventDefault(); if (closed.at) this.revealAt(closed.at, `[${ask.id}]`) } },
            closed.text.length > 140 ? closed.text.slice(0, 140) + '…' : closed.text)
        : 'Waiting for the orchestrator.'))
  }

  #askHead(label: string, id: string) {
    return div({ class: 'ask-row-head' }, `${label} · `, span({ class: 'cs-mono' }, id))
  }

  #askAgain(id: string, key?: string) {
    return div({ class: 'ask-row stale', key }, this.#askHead('Asked again below', id))
  }

  // Whether each ask copy in msg is written again word for word further down, in this reply or a later
  // one. Called in the reply's order, so the count of copies so far says which copy this is.
  #askedAgain(msg: Msg) {
    const seen = new Map<string, number>()
    return (ask: AskPart) => {
      const k = `${ask.id}\n${ask.text}`, n = (seen.get(k) ?? 0) + 1
      seen.set(k, n)
      const copies = (m: Msg) => m.asks?.filter(a => a.id === ask.id && a.text === ask.text).length ?? 0
      if (copies(msg) > n) return true
      for (let i = this.messages.length - 1; i >= 0 && this.messages[i] !== msg; i--) if (copies(this.messages[i]!)) return true
      return false
    }
  }

  // Assistant markdown, cut around each ask's paragraph so the ask stands apart with its row under it.
  // An orchestrator restating an open ask each reply drew a full card per copy: all but the last fold
  // to one line, as an inline bulb's earlier versions do.
  #prose(key: string, text: string, asks: boolean, again?: (ask: AskPart) => boolean) {
    if (!asks) return text.trim() ? [this.#mdDiv(key, renderMarkdown(text, this.#planFolds))] : []
    return splitAtAsks(text).flatMap((p, j) => [
      p.md.trim() ? this.#mdDiv(`${key}-${j}`, renderMarkdown(p.md, this.#planFolds)) : null,
      ...!p.ask ? [] : again?.(p.ask) ? [this.#askAgain(p.ask.id, `${key}-${j}-again`)] : this.#askBlock(`${key}-${j}`, p.ask),
    ])
  }

  // The question in the ask tone, as the board's card shows it; the recommendation plain beneath it.
  #askBlock(key: string, ask: AskPart) {
    return [
      div({ class: 'md ask-q', key: `${key}-q`, onMounted: renderMarkdown(`**Ask [${ask.id}]:** ${ask.question ?? ask.text}`) }),
      ask.recommend ? this.#mdDiv(`${key}-r`, renderMarkdown(`**Recommend:** ${ask.recommend}`)) : null,
      this.#askRow(ask),
    ]
  }

  // The bubble's hover-revealed copy pill. A row preserves the container geometry for the action;
  // the Raw | Reply | Summary selector is in normal flow at the assistant portion's start instead.
  #controls(copy: CopyButton | null | undefined) {
    return copy ? div({ class: 'bubble-controls' }, copy.view()) : null
  }

  // Summary is one assistant bubble in place of the turn's exact prose. Its selector is the heading:
  // selecting Reply or Raw returns to a non-inferred view; nothing is written to the transcript.
  #summaryBubble(msg: Msg, turnIdx: number, text: string, turnView: TurnView) {
    return div({ class: ['bubble', 'assistant', turnClassFor(turnIdx)], key: `summary-${msg.id}` },
      turnView.view(false),
      this.#mdDiv(`md-summary-${msg.id}-${text.length}`, renderMarkdown(text)),
      // The summary's own copy pill: copy follows the visible representation, never the hidden reply.
      this.#controls(turnView.copy),
    )
  }

  // A user message @-mentioning `.typebulb/paste/` images shows them beneath the text — the human's
  // half of the path-reference pattern (the file itself is what the agent reads). Fetch-once cache;
  // a mirror whose server lacks the RPC just caches the miss.
  #pasteThumbView(msg: Msg) {
    const names = [...msg.text.matchAll(PASTE_MENTION_RE)].map(m => m[1]!)
    const srcs = names.map(n => this.#thumbSrc(n)).filter((s): s is string => !!s)
    if (!srcs.length) return null
    return div({ class: 'paste-thumbs' }, srcs.map(s => img({ class: 'paste-thumb', src: s, alt: 'pasted image' })))
  }

  #thumbSrc(name: string): string | undefined {
    const hit = this.#pasteThumbs.get(name)
    if (hit === 'pending' || hit === 'failed') return undefined
    if (hit) return hit
    this.#pasteThumbs.set(name, 'pending')
    void (async () => {
      try {
        const r = await tb.server.composerPasteRead(name)
        this.#pasteThumbs.set(name, r?.ok ? `data:${r.mime};base64,${r.base64}` : 'failed')
        if (r?.ok) { this.update(); this.scrollSoon() }
      } catch { this.#pasteThumbs.set(name, 'failed') }
    })()
    return undefined
  }

  // The message body. With live ````bulb```` inline bulbs it's an ordered run of markdown chunks and
  // InlineBulb components (msg.body); otherwise the single markdown div — user prompts through
  // userMarkdown (clickable @mentions, merged sends), assistant text through renderMarkdown.
  #renderBody(msg: Msg) {
    const asks = !!msg.asks?.length
    const again = asks ? this.#askedAgain(msg) : undefined
    const key = this.#plansIn(msg).length ? `md-${msg.id}-p${this.#planFolds.latest}` : `md-${msg.id}`
    if (msg.body) {
      return msg.body.flatMap((seg, i) =>
        typeof seg === 'string' ? this.#prose(`${key}-${i}`, seg, asks, again) : this.#renderInline(seg))
    }
    if (!msg.text) return null
    // A hand-back, or any turn in a child view, sits in a user bubble but is authored markup, not
    // keystrokes, so it renders through the assistant pipeline: the allowlist parser exists because
    // misrendering what a person TYPED is worse than not rendering it, and that reason doesn't reach
    // markdown a model wrote (TB-Agent-Children.md). Headings, lists and tables there are meant.
    const user = msg.role === 'user' && !msg.agent && !msg.authored
    if (user) return this.#mdDiv(`md-${msg.id}`, userMarkdown(msg))
    return asks ? this.#prose(key, msg.text, true, again) : this.#mdDiv(key, renderMarkdown(msg.text, this.#planFolds))
  }

  #plansIn(m: Msg): string[] {
    if (m.role !== 'assistant' || !m.text) return []
    const hit = this.#plans.get(m)
    if (hit?.text === m.text) return hit.fences
    const fences = ganttFences(m.text).map(f => f.trim())
    this.#plans.set(m, { text: m.text, fences })
    return fences
  }

  #numberPlans() {
    const all = planVersions(this.messages.flatMap(m => this.#plansIn(m).map(text => ({ text, at: m.at }))))
    const at = new Map<string, number>()
    for (const p of all) if (p.at !== undefined && !at.has(p.text)) at.set(p.text, p.at)
    this.#planFolds = { versions: new Map(all.map((p, i) => [p.text, i + 1])), latest: all.length, at }
  }

  // A live or lone inline bulb renders its app. A superseded one folds to a "<Name> — Version N" stub whose
  // look never depends on outcome (TB-Agent-Mirror-Inline.md, Iteration): it's always the accent marker, so the title
  // never flips color on expand/collapse. Expanding mounts the old bulb and shows it beneath — its render,
  // or a "could not render" message, with any error in the inline bulb's own red strip; collapsing unmounts it,
  // so re-expanding runs it fresh. Whether that version errored shows only while it's open.
  #renderInline(bulb: InlineBulb) {
    if (!this.#superseded.has(bulb)) return [bulb.view()]
    const expanded = this.expandedInlineBulbs.has(bulb.key)
    const stub = div({ class: 'md', key: `fold-${bulb.key}` },
      div({ class: 'bulb-fold', onClick: () => this.#toggleInline(bulb.key) },
        caret(expanded),
        span({ class: 'bulb-fold-text' }, `${bulb.name ?? 'bulb'} — Version ${bulb.chainPosition}`),
        span({ class: 'bulb-fold-app' }, '💡')))
    return expanded ? [stub, bulb.view()] : [stub]
  }

  #mdDiv(key: string, mount: (el: Element) => void) {
    return div({ class: 'md', key, onMounted: mount })
  }

  tool(t: Tool) {
    const open = this.openTools.has(t.id)
    const filePath = filePathOf(t.input)
    const todos = todosOf(t)
    // The child transcript this call spawned, if any (TB-Agent-Children.md) — the way into a
    // sub-agent from the turn that started it, which is where you are when you want it.
    const child = this.parent.children.find(c => c.spawnId === t.id)
    // File paths display project-relative (full path in the title + the click); the rest one-lined.
    // A call with no input to summarize (a bare REPL, a todo list) says what came out instead.
    const out = todos ? todoDigest(todos) : t.digest
    const sum = filePath ? displayPath(filePath, this.parent.cwd) : oneLine(toolSummary(t.input)) || out || ''
    // One link treatment, two destinations: a file opens in the editor, an Agent row opens its
    // child's conversation. Both are the summary itself, so no row grows an extra control.
    const follow = child ? () => this.parent.openChild(child.id)
      : filePath ? () => { tb.server.openFile(filePath) }
      : undefined
    // One line per call: the name is the toggle, so the summary stays free to be a link.
    return div({ class: ['tool', t.isError ? 'err' : ''], id: `tool-${t.id}` },
      div({ class: 'tool-head' },
        // Verb + summary wrap together so inline flow baseline-aligns them across
        // their two fonts (see .tool-label).
        div({ class: 'tool-label' },
          span({ class: 'tool-name', title: t.name.startsWith('mcp__') ? t.name : open ? 'Collapse' : 'Expand',
            onClick: () => { toggleInSet(this.openTools, t.id); this.update() } }, toolDisplayName(t.name)),
          sum
            ? (follow
                ? a({
                    class: 'tool-sum link',
                    title: child ? childOpenTip(child) : filePath,
                    onClick: (e: MouseEvent) => {
                      e.preventDefault()
                      follow()
                    },
                  }, sum)
                : span({ class: 'tool-sum' }, sum))
            : null,
        ),
        t.result === undefined ? span({ class: 'tool-run' }, '…') : null,
      ),
      // open with no result = a live auto-expanded edit; its diff shows while the tool runs.
      // A patch result is suppressed only when the digest losslessly IS it (one line, uncapped):
      // the diff already says it. Anything more (a multi-line diagnostic, a capped line) shows:
      // patchers report failure as ordinary content, not is_error.
      open ? div({ class: 'tool-card' },
          this.toolBody(t),
          t.result !== undefined && (t.isError || !(todos || (patchesOf(t).length && t.result.trim() === t.digest)))
            ? pre({ class: 'tool-out' }, t.result.slice(0, 4000)) : null,
        ) : null,
    )
  }

  // Diff view for editing tools; labelled key/value fields for everything else (a raw JSON dump
  // reads badly — quoted, escaped, brace-wrapped).
  toolBody(t: Tool) {
    // CC's checklist treatment: tick / filled square / hollow square, per status.
    const todos = todosOf(t)
    if (todos) return div({ class: 'todo-list' },
      todos.map(td => div({ class: ['todo', td.status ?? ''] },
        span({ class: 'todo-icon' }, td.status === 'completed' ? '✔' : td.status === 'in_progress' ? '◼' : '◻'),
        span({ class: 'todo-text' }, td.content ?? ''),
      )))
    // A diff-carrying input (patcher tools) owns the card: its sibling fields (filePath, options)
    // are addressing the digest row already shows.
    const patches = patchesOf(t)
    if (patches.length) return div({ class: 'tool-in' }, patches.map(udiffView))
    const hunks = diffHunks(t)
    if (!hunks) {
      const fields = Object.entries(t.input ?? {})
      if (!fields.length) return null
      return div({ class: 'tool-in' },
        // The ':' is a real text node (not CSS ::after) so a copy drag yields "key: value".
        fields.map(([k, v]) => div({ class: 'tool-field' },
          span({ class: 'tool-key' }, `${k}:`),
          typeof v === 'string' && looksLikeUnifiedDiff(v)
            ? udiffView(v)
            : pre({ class: 'tool-val' }, typeof v === 'string' ? v : JSON.stringify(v, null, 2)),
        )))
    }
    return div({ class: 'diff' },
      ...hunks.flatMap((h, i) => [
        hunks.length > 1 ? div({ class: 'diff-step' }, `edit ${i + 1}/${hunks.length}`) : null,
        h.old ? pre({ class: 'diff-old' }, String(h.old)) : null,
        h.new ? pre({ class: 'diff-new' }, String(h.new)) : null,
      ]),
    )
  }
}

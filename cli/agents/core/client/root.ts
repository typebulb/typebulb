import { Component, div, span, type VElement } from 'domeleon'
import { SessionPicker } from './sessionPicker.js'
import { TokenPill } from './tokenPill.js'
import { BulbsPill } from './bulbsPill.js'
import { DiffPill } from './diffPill.js'
import { ChildrenPill } from './childrenPill.js'
import { BoardPill } from './boardPill.js'
import { SchedulePill } from './schedulePill.js'
import { MessageList } from './messageList.js'
import { truncate } from './util.js'
import { basename } from '../format.js'
import { armTooltipDismiss } from './ui.js'
import type { ChildRow, ServerEvent, IRoot, TokenCounts, ComposerStats, RootConfig, StatusPillLike, ComposerLike } from './types.js'
import type { TagThread } from '../tags.js'

// The neutral agent mirror shell (TB-Agent-Mirror.md, TB-Agent-Harness.md). It tails the host's transcript via the
// `tb.server.poll` RPC and renders the neutral message list + status bar; everything harness-specific
// arrives through `cfg` (the tab title, the injected pills, the overlay banners, the per-poll hook).
// Claude's client entry passes its ModelPill as a pill, the switcher watchdog as an overlay, and
// `modelPill.tickState` as onPollTick; Pi's passes none of these.
export class Root extends Component implements IRoot {
  ready = false
  cwd = ''
  sessionId: string | null = null           // null until the first session event; '' = the composer's blank state
  sessionPicker = new SessionPicker()
  tokenPill = new TokenPill()
  bulbsPill = new BulbsPill()
  diffPill = new DiffPill()
  childrenPill = new ChildrenPill()
  boardPill = new BoardPill()
  schedulePill = new SchedulePill()
  messageList = new MessageList()
  tokens: TokenCounts = { in: 0, out: 0, cached: 0, cacheCreate: 0 }
  cost = 0                                  // session spend: summed per-entry harness costs (IRoot.cost)
  stats: ComposerStats | null = null        // the driver's own totals (poll composer.stats); null when not driving
  working = false                           // the agent is mid-turn (live-chain leaf unresolved); from poll()
  latestModel: string | null = null         // model the last assistant turn resolved to; drives the switcher watchdog
  driverModel: string | null = null         // the driver's configured model (poll composer.model); null when not driving
  busy: string[] = []                       // sessionIds with a driven turn streaming (poll busy); picker badges
  ownPid = 0                                // this host server's pid; the bulbs pill excludes it
  // Injected agent-specific status pills (Claude's model switcher; none for Pi). MUST be a DIRECT
  // public array-of-Components field: domeleon discovers child components only through direct Component
  // or array-of-Component fields (components.md), so burying these in a plain config object orphans
  // them — no ctx.parent gets set, so their popovers never open. The non-Component config (title,
  // overlays, onPollTick) stays in private #fields, which domeleon ignores.
  pills: StatusPillLike[]
  // The prompt panel (TB-Agent-Composer.md) — same direct-field rule as `pills`, or its click
  // handlers would find no parent. Optional: only a drivable harness (pi) passes one.
  composer?: ComposerLike
  // The driver's in-flight assistant message (IRoot.draft) — MessageList renders it as one ephemeral
  // trailing bubble; replaced by the durable transcript row when the entry lands (Invariant C1).
  draft: { text: string; thinking: string; tool?: string } | null = null
  // The just-sent user prompt (IRoot.echo) — the draft's user-side twin, rendered above it.
  echo: string | null = null

  #cursor = 0
  #polling = false
  #started = false
  #title: string
  // The server's wrong-cwd diagnosis (info().elsewhere): this cwd has no sessions but an in-repo
  // ancestor does — rendered by #cwdHint over the empty transcript so a subfolder launch explains
  // itself instead of reading as broken.
  #elsewhere: { dir: string; count: number } | null = null
  #overlays: (() => VElement | null)[]
  #onPollTick?: () => void

  constructor(cfg: RootConfig) {
    super()
    this.pills = cfg.pills
    this.composer = cfg.composer
    this.#title = cfg.title
    this.#overlays = cfg.overlays ?? []
    this.#onPollTick = cfg.onPollTick
  }

  override onAttached() {
    if (this.#started) return
    this.#started = true
    armTooltipDismiss()     // one global listener set, so every harness's entry gets it
    this.childrenPill.status.bind({
      id: () => this.childrenPill.viewing?.id,
      onChange: () => this.update(),
      reveal: id => { this.messageList.revealTool(id); this.update() },
      toTail: () => this.messageList.stickToBottomNextRender(),
    })
    this.boardPill.board.bind({
      onChange: () => this.update(),
      // A tag in the session's own transcript is shown there; one a child wrote opens that child.
      reveal: tag => {
        this.boardPill.setViewing(false)
        if (tag.from) { this.openChild(tag.from); return }
        if (this.childrenPill.viewing) void this.childrenPill.closeChild()
        if (tag.at) this.messageList.revealAt(tag.at, `[${tag.id}]`)
        this.update()
      },
      openChild: id => { this.boardPill.setViewing(false); this.openChild(id) },
      asks: this.boardPill.asks,
    })
    this.schedulePill.schedule.bind({
      onChange: () => this.update(),
      openChild: id => { this.schedulePill.setViewing(false); this.openChild(id) },
    })
    // Esc leaves the board or an open child transcript, matching the diff doc's own key — global
    // because the child view IS the message list, which has no focused surface of its own to hang it on.
    document.addEventListener('keydown', e => {
      if (e.key === 'Escape' && this.boardPill.viewing) { this.boardPill.setViewing(false); this.update(); return }
      if (e.key === 'Escape' && this.schedulePill.viewing) { this.schedulePill.setViewing(false); this.update(); return }
      if (e.key !== 'Escape' || !this.childrenPill.viewing || this.childrenPill.open) return
      void this.childrenPill.closeChild()
    })
    // `?view=board` opens on the board, so it can live in a tab of its own; `?view=schedule` likewise.
    const view = new URLSearchParams(location.search).get('view')
    if (view === 'board') this.boardPill.setViewing(true)
    else if (view === 'schedule') this.schedulePill.setViewing(true)
    this.init()
  }

  // Only one status-bar popup open at a time: a pill calls this as it opens so any other
  // open popup is dismissed (each pill's onClick stops propagation, so the rivals' outside-
  // click closers never fire on their own). The injected pills (e.g. the model switcher) are
  // closed alongside the built-in two.
  closePopups(except?: unknown) {
    if (this.sessionPicker !== except) this.sessionPicker.close()
    if (this.bulbsPill !== except) this.bulbsPill.close()
    if (this.diffPill !== except) this.diffPill.close()
    if (this.childrenPill !== except) this.childrenPill.close()
    if (this.boardPill !== except) this.boardPill.close()
    if (this.schedulePill !== except) this.schedulePill.close()
    for (const p of this.pills) if (p !== except) p.close?.()
  }

  // The agents pill owns the child list and the swap; IRoot exposes both so the message list can
  // offer a way into the child a tool row spawned without importing the pill (TB-Agent-Children.md).
  get children(): ChildRow[] { return this.childrenPill.children }
  openChild(id: string) { void this.childrenPill.openChild(id) }
  get threads(): TagThread[] { return this.boardPill.threads }
  askRow(t: TagThread) { return this.boardPill.asks.view(t) }
  // One view over the transcript at a time: whatever opens (a view, a child) leaves the others.
  leaveViews(except?: unknown) {
    if (this.boardPill !== except && this.boardPill.viewing) this.boardPill.setViewing(false)
    if (this.schedulePill !== except && this.schedulePill.viewing) this.schedulePill.setViewing(false)
  }


  async init() {
    const i = await tb.server.info()
    this.cwd = i.cwd
    this.ownPid = i.pid ?? 0
    this.#elsewhere = i.elsewhere ?? null
    if (this.composer) this.composer.enabled = !!i.composer   // the capability gate (TB-Agent-Composer.md)
    this.childrenPill.enabled = !!i.children                  // same shape of gate (TB-Agent-Children.md)
    void this.childrenPill.refresh()
    this.ready = true
    // Take the page's boot overlay off (agents/core/client/index.html). Gated on ready, not on the
    // first poll: `info` is the call that decides whether the mirror works at all, and everything
    // after it is content. Gating any later hands a slow or failing poll the power to leave our own
    // chrome over a live app for good — the wedge the overlay exists to prevent, caused by it.
    // Removal is the client's own act, so it retires even an overlay whose script never ran.
    document.getElementById('boot')?.remove()
    this.updateTitle()
    this.update()
    this.pump()
  }

  // Tab title "<session preview> — <cwd basename>" so multiple mirrors are
  // distinguishable; falls back to the cwd basename, then the agent's title (cfg.title).
  updateTitle() {
    const base = basename(this.cwd)
    const preview = this.sessionPicker.currentPreview()
    const short = truncate(preview, 40)
    document.title = short && base ? `${short} — ${base}`
      : short ? short
      : base ? `${this.#title} — ${base}`
      : this.#title
  }

  // Re-fetch the session list (re-runs the adapter's readPreview) and re-render, so a rename lands on
  // the pill/tab title/picker rows immediately — the picker otherwise only reloads on boot or open.
  // loadSessions already refreshes the title; the update() paints the new preview everywhere.
  refreshSessions() {
    this.sessionPicker.loadSessions().then(() => this.update()).catch(() => {})
  }

  // Poll the buffer every 600ms; the terminal drives turns, so entries pop in
  // whenever the agent flushes a line (no live streaming signal to chase).
  pump() {
    if (this.#polling) return
    this.#polling = true
    const tick = async () => {
      try {
        const swaps = this.childrenPill.swaps
        const { events, cursor, working, latestModel, child, composer, busy } = await tb.server.poll(this.#cursor)
        this.#cursor = cursor
        for (const e of events) this.apply(e)
        const workingChanged = working !== this.working
        this.working = working
        // The busy set (background driven turns) — re-render on change so an open picker's badges
        // track the turns, and a clearing badge doubles as the completion signal.
        const nextBusy: string[] = Array.isArray(busy) ? busy : []
        const busyChanged = nextBusy.join('\n') !== this.busy.join('\n')
        this.busy = nextBusy
        // The watchdog (modelPill) reads latestModel through IRoot; re-render when it changes so the
        // pill turns red the turn a desynced model lands, not only when the menu is next opened.
        const modelChanged = latestModel !== this.latestModel
        this.latestModel = latestModel ?? null
        // Which child the server's tail is on — its answer, not ours, so a reload or a swap made in
        // another mirror page still names the transcript on screen (TB-Agent-Children.md).
        const childChanged = this.childrenPill.syncFromPoll(child ?? null, swaps)
        // The composer slice: the panel owns ALL of its change detection (syncFromPoll), including
        // the draft/stats it publishes onto IRoot for MessageList and the token pill. A growing
        // draft re-renders and keeps the sticky-bottom scroll pinned, exactly like a landed event.
        const composerChanged = this.composer && composer ? this.composer.syncFromPoll(composer) : false
        if (events.length || workingChanged || modelChanged || childChanged || composerChanged || busyChanged) this.update()
        if (events.length || composerChanged) this.messageList.scrollSoon()
        // An open Status view asks the server again; it throttles itself.
        if (this.childrenPill.viewing) void this.childrenPill.status.sync()
        if (this.boardPill.viewing) void this.boardPill.board.sync()
        if (this.schedulePill.viewing) void this.schedulePill.schedule.sync()
        // Per-poll hook for an injected pill (Claude's switcher refreshes its live model + caching cue
        // here, authoritatively from the proxy's own state, not the transcript — TB-Agent-Switcher.md).
        this.#onPollTick?.()
      } catch (err) {
        console.error('[mirror] poll failed', err)
      }
      setTimeout(tick, 600)
    }
    tick()
  }

  apply(e: ServerEvent) {
    switch (e.type) {
      case 'cleared':
        this.messageList.clear()
        this.tokens = { in: 0, out: 0, cached: 0, cacheCreate: 0 }
        this.cost = 0
        break
      case 'session':
        // The agents pill is scoped to the attached session (TB-Agent-Children.md), so a switch
        // clears its rows here. Keyed on the id changing, not on the event: a child swap re-emits
        // this under the same id, and that list is the one already on screen.
        if (e.sessionId !== this.sessionId) { this.childrenPill.reset(); this.boardPill.reset(); this.schedulePill.reset() }
        this.sessionId = e.sessionId
        // A conversation can be named before the picker has a row for it (the composer's own
        // sessions are listed from their first send, ahead of the agent writing the file), so pull
        // the list when the id is one we don't hold — the pill would otherwise read 'current'.
        if (e.sessionId && !this.sessionPicker.currentRow()) this.refreshSessions()
        else this.updateTitle()
        break
      case 'user': this.messageList.applyUser(e); break
      case 'assistant': this.messageList.applyAssistant(e); break
      case 'tool_result': this.messageList.applyToolResult(e); break
      case 'fork': this.messageList.applyFork(e); break
      case 'usage':
        this.tokens = { in: e.in, out: e.out, cached: e.cached, cacheCreate: e.cacheCreate }
        this.cost += e.cost ?? 0
        break
    }
  }

  view() {
    return div({ class: 'app' },
      // .chat is the statusbar/banner positioning context (they overlay the transcript's bottom), so
      // the composer below sits in flow under them — without it the absolute statusbar would anchor to
      // the app box and land on top of the panel. Identical geometry when there is no composer.
      div({ class: 'chat' },
        // An open git-diff doc takes the transcript's slot — render-only; the transcript keeps
        // draining underneath and returns intact on close.
        this.diffPill.viewing ? this.diffPill.docView()
          : this.boardPill.viewing ? this.boardPill.board.view()
          : this.schedulePill.viewing ? this.schedulePill.schedule.view()
          : this.childrenPill.viewing && this.childrenPill.status.open ? this.childrenPill.status.view()
          : this.messageList.view(),
        this.#cwdHint(),
        // Agent-supplied overlay banners (Claude's switcher watchdog: red/amber/null). Empty for Pi.
        ...this.#overlays.map(o => o()),
        this.statusbar(),
      ),
      this.composer?.enabled ? this.composer.view() : null,
    )
  }

  // The wrong-cwd empty state: shown only while nothing is attached (sessionId null) AND the server
  // diagnosed sessions living at an in-repo ancestor. Answers the confusion where it arises — on the
  // blank page itself — rather than a CLI line that scrolled away.
  #cwdHint(): VElement | null {
    const e = this.#elsewhere
    if (!this.ready || this.sessionId !== null || !e) return null
    return div({ class: 'cwd-hint' },
      div({ class: 'cwd-hint-head' }, `No sessions for ${this.cwd}`),
      div(`${e.count} session${e.count === 1 ? '' : 's'} exist for `,
        span({ class: 'cwd-hint-dir' }, e.dir),
        ' — this mirror was likely launched from a subfolder. Relaunch it from the project root.'),
    )
  }

  // Bottom strip: a right-aligned cluster. Left→right: the git-diff pill, then any injected pills
  // (Claude's model switcher — its default state is a compact glyph). Width-changers sit leftmost —
  // growth in a right-aligned cluster pushes left — so the diff pill's viewing form (its widest state,
  // and first so a doc toggle moves the least) shifts nothing, and the model switcher's glyph-vs-name
  // toggle only shifts the injected pill, leaving token/session/bulbs anchored to the right edge.
  // Then the agent info (token count — which carries the working shimmer while the agent is mid-turn
  // — the agents pill, and the session picker), then the bulbs pill set apart on the right — it's about
  // this project's bulbs. The agents pill sits WITH the session picker rather than out at the left with
  // the other width-changer: it lists the attached session's children, so it belongs beside the thing
  // naming that session. It pays for the spot by keeping its viewing form narrow (no kind chip — every
  // row of the menu behind it carries that), so opening a child barely pushes its left-hand neighbours.
  // While a diff doc is open, transcript-scoped pills (model switcher, session picker) hide via
  // `doc-open` — CSS display, never unmounting, so the model pill's superSelect keeps its mount
  // across doc open/close. Token pill stays: its working shimmer is the cue that the live diff may
  // still be growing.
  statusbar() {
    return div({ class: 'statusbar' },
      div({ class: ['statusbar-actions', this.diffPill.viewing ? 'doc-open' : ''] },
        this.diffPill.view(),
        ...this.pills.map(p => p.view()),
        this.tokenPill.view(),
        this.boardPill.view(),
        this.schedulePill.view(),
        this.childrenPill.view(),
        this.sessionPicker.view(),
        this.bulbsPill.view(),
      ),
    )
  }
}

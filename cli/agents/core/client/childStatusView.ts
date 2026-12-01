import { Component, div, span, a } from 'domeleon'
import { caret } from './icons.js'
import { clock, formatDuration as mins } from '../format.js'
import { copyText } from './copyButton.js'
import {
  statusText, stateParts, timeSplit, editedLine, commandsLine, filesLine, outcomeOf, readShown,
  type StatusReport, type Run,
} from '../childStatus.js'

// A child's page (TB-Agent-Children.md): where it is at, above its transcript, which is what happened. The
// header with its counts, what it is doing now or stuck on, and its files folded; the message list draws
// the transcript, its report last, under this in the same scroller. It is counted on the server with no
// model call, so the page simply asks again as the child writes. The report itself is ../childStatus.ts.

const REFRESH_MS = 2000

type Source = { id: () => string | undefined; onChange: () => void; reveal: (toolId: string) => void }

const openFile = (path: string) => (e: MouseEvent) => { e.preventDefault(); tb.server.openFile(path) }
// A path in a right-to-left box (so it truncates from the left) keeps its own order between LRM marks.
const ltr = (s: string) => `\u200E${s}\u200E`

export class ChildStatusView extends Component {
  #report: StatusReport | null = null
  // The file lists unfolded.
  #opened = new Set<string>()
  #error = ''
  #copied = ''
  #fetching = false
  #fetchedAt = 0
  #src?: Source

  /** Root's wiring: which child is open, the repaint, and how to show one call in the transcript. */
  bind(src: Source) { this.#src = src }

  /** A child opened: its page afresh. */
  reset() {
    this.#report = null
    this.#error = ''
    this.#fetchedAt = 0
    void this.sync()
  }

  /** Ask for the report again, at most every REFRESH_MS. Root calls it on a quiet poll tick. */
  async sync() {
    const id = this.#src?.id()
    if (!id || this.#fetching || Date.now() - this.#fetchedAt < REFRESH_MS) return
    this.#fetching = true
    try {
      const r = await tb.server.childStatus(id)
      if (id === this.#src?.id()) {
        if (r?.ok) { this.#report = r.report; this.#error = '' }
        else this.#error = r?.error ?? 'could not read its status'
      }
    } catch { this.#error = 'could not read its status' }
    this.#fetching = false
    this.#fetchedAt = Date.now()
    this.#src?.onChange()
  }

  /** The page above the transcript, which the message list draws after it. */
  view() {
    const r = this.#report
    if (!r) return div({ class: 'child-status', key: 'child-status' },
      div({ class: 'child-status-pending' }, this.#error || 'Loading…'))
    const now = Date.now()
    return div({ class: 'child-status', key: 'child-status' },
      this.#header(r, now),
      this.#now(r, now),
      this.#files(r),
      this.#read(r),
      this.#error ? div({ class: 'child-status-note err' }, this.#error) : null,
    )
  }

  // A folded section's heading: a caret, its name, and what it holds while folded.
  #fold(key: string, name: string, open: boolean, toggle: () => void, note = '') {
    return div({ class: 'cs-h cs-fold', key: `fold-${key}`, onClick: (e: MouseEvent) => { e.preventDefault(); toggle() } },
      caret(open), name,
      note ? span({ class: 'cs-count' }, note) : null)
  }
  #toggle(key: string) { if (!this.#opened.delete(key)) this.#opened.add(key); this.#src?.onChange() }

  // Started inside the click, which both copy routes need. A refused copy says so, never "Copied".
  async #copy(r: StatusReport) {
    this.#copied = await copyText(statusText(r, Date.now())) ? 'Copied' : 'Copy failed'
    setTimeout(() => { this.#copied = ''; this.#src?.onChange() }, 1500)
    this.#src?.onChange()
  }

  // A cited call, shown in the transcript under the page.
  #reveal(id: string) { this.#src?.reveal(id) }

  // A call cited by its text; a click returns to the transcript there.
  #cite(id: string, text: string) {
    return a({ class: 'cs-mono cs-link', title: 'Show in the transcript', onClick: (e: MouseEvent) => { e.preventDefault(); this.#reveal(id) } }, text)
  }

  // The agent, then its tiles: its state, its active time with tools over model beside it, any idle
  // time (outside active time, so never in its tile), and how long since its last entry.
  #header(r: StatusReport, now: number) {
    const t = timeSplit(r, now)
    const p = stateParts(r, now)
    return div({ class: 'cs-header' },
      div({ class: 'cs-title-row' }, div({ class: 'cs-title' }, r.name),
        // Plain text for pasting to the orchestrating agent.
        a({ class: 'cs-copy', onClick: (e: MouseEvent) => { e.preventDefault(); void this.#copy(r) } }, this.#copied || 'Copy Status')),
      div({ class: ['cs-subtitle', r.state === 'failing' ? 'cs-bad' : ''] },
        div({ class: 'cs-tile' }, span({ class: ['children-dot', r.state === 'finished' ? 'done' : r.state] }), p.state),
        div({ class: 'cs-tile' }, p.active,
          r.activeMs ? [span({ class: 'cs-tile-rule' }), span({ class: 'cs-time' }, span(`${mins(t.tools)} tools`), span(`${mins(t.model)} model`))] : null),
        p.idle ? div({ class: 'cs-tile', title: 'Time it sat finished, waiting for a message to wake it. Not counted in active time.' }, p.idle) : null,
        r.asOf ? div({ class: 'cs-tile' }, `last entry ${mins(now - r.asOf)} ago`) : null,
        // What it ran, counted: the runs themselves sit on the timeline under the scripts that made them.
        r.commands.runs || r.commands.lookups ? div({ class: 'cs-tile' }, commandsLine(r.commands)) : null))
  }

  // What it is waiting on, drawn as the Commands rows are: the facts a delegator acts on soonest. While
  // it runs, its latest call holds the row between calls, its pill turning from running to how it ended.
  // Without it a working agent and a stuck one read alike. With nothing to show it has no section: the
  // header already says how long since its last entry.
  #now(r: StatusReport, now: number) {
    const l = r.latest
    const rows = [...r.open.map(o => div({ class: 'cs-item' }, div({ class: 'cs-item-main' },
      this.#cite(o.id, o.label),
      div({ class: 'cs-item-meta' },
        o.interrupted ? span({ class: 'cs-pill bad' }, 'interrupted') : span({ class: 'cs-pill run' }, `running ${mins(now - (o.at ?? now))}`),
        o.background && !o.interrupted ? span({ class: 'cs-pill' }, 'background') : null)),
      o.said ? div({ class: 'cs-item-sub cs-mono' }, o.said) : null)),
      l ? div({ class: 'cs-item' }, div({ class: 'cs-item-main' },
        this.#cite(l.id, l.label),
        div({ class: 'cs-item-meta' },
          this.#endPill(l.run),
          l.run.ms !== undefined ? span({ class: 'cs-dim' }, mins(l.run.ms)) : null))) : null].filter(Boolean)
    // A command failing over and over is where a stuck agent shows; its runs are in the timeline.
    for (const g of r.commands.groups.filter(g => g.streak >= 2)) rows.push(div({ class: 'cs-item' }, div({ class: 'cs-item-main' },
      this.#cite(g.latest.id, g.cmd), div({ class: 'cs-item-meta' }, span({ class: 'cs-pill bad' }, `failed ${g.streak} in a row`)))))
    if (!rows.length) return null
    // A finished or stopped agent has no now: what stands is what it left, a call cut off and failures it ended on.
    const ended = r.state === 'finished' || r.state === 'stopped'
    return div({ class: 'cs-section' },
      div({ class: 'cs-h' }, ended ? 'Left unresolved' : 'Now'),
      div({ class: 'cs-list' }, rows))
  }

  // How a finished run ended, coloured: a failure red, an exit or a plain ok green, a notice's other
  // outcome (stopped, killed) or an exit a pipe hid neutral.
  #endPill(l: Run) {
    const text = outcomeOf(l)
    return span({ class: ['cs-pill', l.failed ? 'bad' : !l.hidden && (text === 'ok' || text.startsWith('exit')) ? 'ok' : ''] }, text)
  }


  // Both file tables draw alike: one compact line a file, a path that opens in the editor as the diff
  // pill's does (a deleted file has nothing to open), its facts at the line's end.
  #files(r: StatusReport) {
    if (!r.files.length) return null
    const open = this.#opened.has('files')
    return div({ class: 'cs-section' },
      this.#fold('files', 'Files written', open, () => this.#toggle('files'), filesLine(r)),
      !open ? null : div({ class: 'cs-list cs-files' }, r.files.map(f => div({ class: 'cs-item' },
        div({ class: 'cs-item-main' },
          f.deleted ? span({ class: 'cs-path', title: editedLine(f) }, ltr(editedLine(f)))
            : a({ class: 'cs-path cs-link', title: `Open ${f.path}`, onClick: openFile(f.path) }, ltr(f.path)),
          div({ class: 'cs-item-meta' },
            f.from ? span({ class: 'cs-dim' }, `moved from ${f.from}`) : null,
            span({ class: ['cs-pill', f.gone || f.committed || f.ignored ? '' : 'run'] }, f.gone ? 'gone' : f.ignored ? 'ignored' : f.committed ? 'committed' : 'uncommitted'))),
        f.also.length || f.blind.length ? div({ class: 'cs-item-sub' },
          f.also.length ? div({ class: 'cs-chips' }, span({ class: 'cs-dim' }, 'also '), f.also.map(w => span({ class: 'cs-chip' }, w.name, span({ class: 'cs-dim' }, ` ${clock(w.at)}`)))) : null,
          f.blind.map(b => div({ class: 'cs-blind' }, b))) : null))))
  }



  #read(r: StatusReport) {
    const { shown, earlier } = readShown(r)
    if (!r.read.length) return null
    const open = this.#opened.has('read')
    return div({ class: 'cs-section' },
      this.#fold('read', 'Files read', open, () => this.#toggle('read'), `${r.read.length}`),
      !open ? null : div({ class: 'cs-list cs-files' },
        earlier ? div({ class: 'cs-item cs-dim' }, `+${earlier} earlier`) : null,
        shown.map(f => div({ class: 'cs-item' },
        div({ class: 'cs-item-main' },
          a({ class: 'cs-path cs-link', title: `Open ${f.path}`, onClick: openFile(f.path) }, ltr(f.path)),
          f.times > 1 ? div({ class: 'cs-item-meta' }, span({ class: 'cs-dim' }, `×${f.times}`)) : null)))))
  }
}

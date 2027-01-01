import { describe, it, expect, vi } from 'vitest'
import { mkdirSync, mkdtempSync, writeFileSync, appendFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { byAncestry } from '../agents/core/order.js'
import { childDigest, editedFiles, commandsOf, notable, quietRuns, quietRunsLine, babysitEvents, standingStreaks, fileTouches, sharedFiles, agentReport, statusText, overviewText, laneRuns, NO_GIT } from '../agents/core/childStatus.js'
import { tagsIn, tagsOf, threadsOf, briefOf, splitAtAsks, type TagThread } from '../agents/core/tags.js'
import { sessionTags, sessionBackground, sessionPlanFacts } from '../agents/core/server/tagIndex.js'
import { handoffEvents, handoffFrom, handoffLimit, handoffsUsed, handoffState, handoffView, inCharge, saveHandoff, setStopped } from '../agents/core/server/handoff.js'
import { saveAnswer } from '../agents/core/server/board.js'
import { ClaudeAdapter } from '../agents/claude/server/adapter.js'
import { isRead, commandLabel } from '../agents/core/shell.js'
import { checkFiles, childFacts, childSchedule, repoMap } from '../agents/core/server/childReport.js'
import { parseGantt, projectPlan, scheduleEvents, planChecks, ganttFences, contextFacts, planLines, datedGantt, activityOf, type AgentFact } from '../agents/core/plan.js'
import { scheduleChart } from '../agents/core/client/gantt.js'
import { AskActions } from '../agents/core/client/askActions.js'
import { BoardView } from '../agents/core/client/boardView.js'
import { machineLine } from '../agents/core/server/machine.js'
import { cpuReading, loadLine, procsFromPsComm, remoteEvents } from '../agents/core/server/machines.js'
import { inProject, processLabel, groupProcesses } from '../agents/core/server/processes.js'
import type { Event } from '../agents/core/events.js'
import type { ChildRow } from '../agents/core/client/types.js'

/**
 * Agents-pill row order (TB-Agent-Children.md): indentation is the only thing on a row that says who
 * spawned it, so the row above a nested one has to BE its parent. mtime alone cannot express that —
 * a child is almost always newer than the agent that spawned it — and in the field a depth-2 agent
 * sorted between two unrelated siblings, where it read as the child of whichever happened to precede
 * it (TB-Agent-Children-Codex.md).
 */
const row = (id: string, parentId?: string): ChildRow => ({
  id, parentId, depth: parentId ? 2 : 1, label: id, kind: 'agent',
  file: `${id}.jsonl`, mtime: 0, stopped: false, state: 'done',
})

describe('byAncestry', () => {
  it('puts each agent directly above the agents it spawned, and keeps sibling order', () => {
    // 'kid' arrives mid-list by recency, as a live depth-2 agent did; it belongs under 'd'.
    const out = byAncestry([row('a'), row('b'), row('kid', 'd'), row('c'), row('d')])
    expect(out.map(r => r.id)).toEqual(['a', 'b', 'c', 'd', 'kid'])
  })

  it('treats a row whose parent is not in the list as top level', () => {
    // The parent's transcript is gone, so there is nothing to nest under; the row still belongs.
    expect(byAncestry([row('a'), row('orphan', 'gone')]).map(r => r.id)).toEqual(['a', 'orphan'])
  })

  it('keeps every row when parent links form a cycle', () => {
    // Malformed, so no row is reachable from the top; dropping them would hide live agents.
    expect(byAncestry([row('x', 'y'), row('y', 'x')]).map(r => r.id).sort()).toEqual(['x', 'y'])
  })
})

// A child's Status (TB-Agent-Children.md): facts counted from its events, no model call.
const min = 60_000

describe('answering an ask', () => {
  const flush = () => new Promise(r => setTimeout(r))

  it('stays busy until the threads show the answer, not just until it is recorded', async () => {
    vi.stubGlobal('tb', { server: { answerAsk: async () => ({ ok: true }) } })
    let shown = () => {}
    const asks = new AskActions(() => {}, () => new Promise<void>(r => { shown = r }))
    const done = asks.answer({ id: 'a', version: 1 } as TagThread, 'accept')
    await flush()
    expect(asks.busy('a')).toBe(true)
    shown(); await done
    expect(asks.busy('a')).toBe(false)
    vi.unstubAllGlobals()
  })

  it('reads the board again after a read already under way, once for several answers', async () => {
    const reads: (() => void)[] = []
    vi.stubGlobal('tb', { server: { board: () => new Promise<object>(r => reads.push(() => r({}))) } })
    const board = new BoardView()
    board.show(true)
    let settled = 0
    const answers = [board.sync(true), board.sync(true)].map(p => p.then(() => { settled++ }))
    reads[0]!(); await flush()
    expect([reads.length, settled]).toEqual([2, 0])
    reads[1]!(); await Promise.all(answers)
    expect(reads.length).toBe(2)
    vi.unstubAllGlobals()
  })
})

describe('the digest cache', () => {
  it('keeps only the session last read, by the board and the schedule too', () => {
    const dir = mkdtempSync(join(tmpdir(), 'tb-digests-'))
    let parsed = 0
    const adapter = new class extends ClaudeAdapter {
      override forRead() { return this }
      override parseEntry(line: string) { parsed++; return super.parseEntry(line) }
    }()
    const kid = (id: string): ChildRow => {
      const file = join(dir, `${id}.jsonl`)
      writeFileSync(file, JSON.stringify({ type: 'user', uuid: id, message: { role: 'user', content: 'x' } }) + '\n')
      return { ...row(id), file }
    }
    const a = [kid('a')], b = [kid('b')]
    const reads = (fn: () => unknown) => { parsed = 0; fn(); return parsed }
    const board = (kids: ChildRow[]) => reads(() => childFacts(adapter, dir, kids))
    const schedule = (kids: ChildRow[]) => reads(() => childSchedule(adapter, dir, kids, false, 0))
    expect([board(a), schedule(a)]).toEqual([1, 0])   // one digest serves both
    expect([schedule(b), board(a)]).toEqual([1, 1])   // the schedule moved on, so a's was dropped
    expect([board(b), board(a)]).toEqual([1, 1])
  })
})
const brief: Event = { type: 'user', text: 'brief', at: 0 }
const call = (id: string, name: string, input: Record<string, unknown>, at = 0): Event =>
  ({ type: 'assistant', text: '', thinking: '', tools: [{ id, name, input }], live: false, at })
const result = (id: string, content: string, at = 0, more: Partial<Extract<Event, { type: 'tool_result' }>> = {}): Event =>
  ({ type: 'tool_result', id, content, isError: false, at, ...more })
const nofiles = { edited: [], writes: [], reads: [], shellReads: [] }

describe('editedFiles', () => {
  it('lists edit-tool writes, patch headers and git moves inside the project, and skips failed calls', () => {
    const tools: [string, Record<string, unknown>, boolean?][] = [
      ['mcp__patcher__patch', { filePath: 'C:\\proj\\docs\\a.md', diff: '@@\n-x\n+y' }],
      ['Write', { file_path: 'C:/proj/src/new.ts', content: 'x' }],
      ['Edit', { file_path: 'C:/proj/src/failed.ts', old_string: 'a', new_string: 'b' }, true],
      ['Write', { file_path: 'C:/elsewhere/scratch.md', content: 'x' }],
      ['apply_patch', { patch: '--- /dev/null\n+++ b/C:/proj/src/added.ts\n@@\n+x\n--- a/src/gone.ts\n+++ /dev/null\n@@\n-x' }],
      ['Bash', { command: 'cd /c/proj && git rm -q src/old.ts && git mv src/new.ts src/renamed.ts' }],
      ['Read', { file_path: 'C:/proj/src/read.ts' }],
    ]
    const d = childDigest([brief, ...tools.flatMap(([name, input, isError], i) => [call(`t${i}`, name, input), result(`t${i}`, '', 0, { isError: !!isError })])])
    expect(editedFiles(d, 'C:\\proj')).toEqual([
      { path: 'docs/a.md' },
      { path: 'src/added.ts' },
      { path: 'src/gone.ts', deleted: true },
      { path: 'src/old.ts', deleted: true },
      { path: 'src/renamed.ts', from: 'src/new.ts' },
    ])
  })
})

describe('childDigest', () => {
  // A stop between the hand-back and the parent's next message is neither work nor tool time.
  it('counts a wait for the parent as idle, and splits the rest between tools and the model', () => {
    const d = childDigest([
      brief, call('t', 'Bash', { command: 'build' }, min), result('t', 'ok', 2 * min),
      { type: 'assistant', text: 'READY', thinking: '', tools: [], live: false, at: 3 * min }, { type: 'turn_end', at: 3 * min },
      { type: 'user', text: 'Phase 2', at: 63 * min },
      { type: 'assistant', text: 'Done', thinking: '', tools: [], live: false, at: 64 * min }, { type: 'turn_end', at: 64 * min },
    ])
    expect([d.span, d.idle, d.toolMs, d.turnEnds]).toEqual([4 * min, 60 * min, min, [3 * min, 64 * min]])
  })
})

describe('commandsOf', () => {
  it('groups by command, keeps a failure streak, and never counts a call that did not run', () => {
    const d = childDigest([
      brief,
      call('a', 'Bash', { command: 'cd /c/proj && npm test' }), result('a', 'Exit code 1\nFAIL one\n1 failed', min, { isError: true, exit: 1 }),
      call('b', 'Bash', { command: 'npm test' }), result('b', '<tool_use_error>Blocked</tool_use_error>', min, { isError: true, refused: true }),
      call('c', 'Bash', { command: 'npm test' }, 2 * min), result('c', 'Exit code 1\n#12 vitest: refused\nlog: x.log', 4 * min, { isError: true, exit: 1 }),
    ])
    const [g] = commandsOf(d).groups
    expect([g!.cmd, g!.runs, g!.failed, g!.streak]).toEqual(['npm test', 2, 2, 2])
    expect([g!.latest.exit, g!.latest.ms, g!.latest.first, g!.latest.last]).toEqual([1, 2 * min, '#12 vitest: refused', 'log: x.log'])
  })

  it('keeps a background call open until its notice, then takes the notice\'s exit', () => {
    const events: Event[] = [brief, call('a', 'Bash', { command: 'need -- vitest' }), result('a', 'Command running in background', 0, { background: true })]
    expect(commandsOf(childDigest(events)).groups[0]!.latest.open).toBe(true)
    const done = commandsOf(childDigest([...events, { type: 'task_done', id: 'a', outcome: 'completed', exit: 0, at: 9 * min }])).groups[0]!.latest
    expect([done.open, done.failed, done.ms]).toEqual([false, false, 9 * min])
  })
})

describe('sharedFiles', () => {
  const row = (id: string, label: string) => ({ id, label, file: '', mtime: 0, depth: 1, stopped: false, state: 'done' as const })
  // Builders in their own worktrees edit copies of one file: shared by the path it lands as, never blind.
  it('shares one file edited in two worktrees by the path it lands as, and finds no blind write across them', () => {
    const root = mkdtempSync(join(tmpdir(), 'tb-repo-'))
    mkdirSync(join(root, '.git', 'worktrees', 'b1'), { recursive: true })
    for (const b of ['b1', 'b2']) {
      mkdirSync(join(root, 'ws', b, 'src'), { recursive: true })
      writeFileSync(join(root, 'ws', b, '.git'), `gitdir: ${join(root, '.git', 'worktrees', b)}\n`)
    }
    const repos = repoMap(root, ['ws/b1/src/x.ts', 'ws/b2/src/x.ts', 'src/y.ts'])
    expect(['ws/b1/src/x.ts', 'ws/b2/src/x.ts', 'src/y.ts'].map(repos.lands)).toEqual(['src/x.ts', 'src/x.ts', 'src/y.ts'])
    expect(repos.at('ws/b1/src/x.ts')).toMatchObject({ rel: 'src/x.ts' })
    const write = (p: string, at: number) => ({ path: p, at, whole: true })
    const shared = sharedFiles([{ id: 'A', writes: [write('ws/b1/src/x.ts', min)], reads: [] }, { id: 'B', writes: [write('ws/b2/src/x.ts', 2 * min)], reads: [] }], repos.lands)
    expect(shared.writers.get('src/x.ts')!.map(w => [w.id, w.path])).toEqual([['A', 'ws/b1/src/x.ts'], ['B', 'ws/b2/src/x.ts']])
    expect(shared.blind).toEqual([])
  })
  // The overwritten audit: B replaced the file over A's rewrite without reading it after.
  it('marks a whole-file write over another agent\'s with no read between as blind, in both reports', () => {
    const a = childDigest([brief, call('w', 'Write', { file_path: 'C:/p/docs/T.md', content: 'A' }), result('w', '', 10 * min)])
    const b = childDigest([brief, call('r', 'Read', { file_path: 'C:/p/docs/T.md' }), result('r', '', 5 * min),
      call('w', 'Write', { file_path: 'C:/p/docs/T.md', content: 'B' }), result('w', '', 20 * min)])
    const ta = fileTouches(a, 'C:/p'), tb = fileTouches(b, 'C:/p')
    const shared = sharedFiles([{ id: 'A', ...ta }, { id: 'B', ...tb }])
    const names = new Map([['A', 'audit'], ['B', 'baseline']])
    expect(shared.blind.map(x => [x.by, x.over])).toEqual([['B', 'A']])
    const text = statusText(agentReport(row('A', 'audit'), a, ta, shared, names, true), 30 * min)
    expect(text).toMatch(/docs\/T\.md {2}also "baseline"/)
    expect(text).toMatch(/⚠ "baseline" wrote over this agent's/)
  })

  // babysit's first fire was a false alarm: a patcher edit applies only where its context still
  // stands, so it cannot overwrite another agent's change unseen. Shared, not blind.
  it('leaves a context-checked edit over another agent\'s write as shared', () => {
    const a = childDigest([brief, call('w', 'Write', { file_path: 'C:/p/docs/T.md', content: 'A' }), result('w', '', 10 * min)])
    const b = childDigest([brief, call('w', 'mcp__patcher__patch', { filePath: 'C:/p/docs/T.md', diff: '@@' }), result('w', '', 20 * min)])
    const shared = sharedFiles([{ id: 'A', ...fileTouches(a, 'C:/p') }, { id: 'B', ...fileTouches(b, 'C:/p') }])
    expect(shared.blind).toEqual([])
    expect(shared.writers.get('docs/T.md')!.map(w => w.id)).toEqual(['A', 'B'])
  })
})

describe('statusText', () => {
  // A running agent's wait since its last entry is active time, so it never reads as waiting longer
  // than it has existed ("running 4m · waiting 11m").
  it('counts a running agent\'s open wait as active and as tool time', () => {
    const d = childDigest([brief, call('a', 'Bash', { command: 'need -- vitest' }, min)])
    const row = { id: 'x', label: 'x', file: '', mtime: 0, depth: 1, stopped: false, state: 'running' as const }
    const text = statusText(agentReport(row, d, nofiles, { writers: new Map(), blind: [] }, new Map(), true), 11 * min)
    expect(text).toMatch(/running · 11m active/)
    expect(text).toMatch(/Time: 10m in tools, 1m in the model/)
  })

  // Shown only while open, a quick call's row blinked out between calls. While the agent runs, its
  // latest call holds the row until the next; once it finishes, the call leaves Now.
  it('keeps a running agent\'s latest call in Now between calls, and drops it once the agent finishes', () => {
    const d = childDigest([brief, call('a', 'mcp__smith__step', { description: 'close the doorway' }, min), result('a', 'ok', min + 1000)])
    const report = (state: 'running' | 'done') => agentReport({ id: 'x', label: 'x', file: '', mtime: 0, depth: 1, stopped: false, state }, d, nofiles,
      { writers: new Map(), blind: [] }, new Map(), true)
    expect(statusText(report('running'), 2 * min)).toMatch(/\nLatest: .*close the doorway · ok after 1s\n/)
    expect(statusText(report('done'), 2 * min)).not.toMatch(/Latest:/)
    // A failed edit ran, so it holds the row; only a shell call that errored without an exit never ran.
    const edit = childDigest([brief, call('e', 'Edit', { file_path: 'C:/p/a.ts', old_string: 'x', new_string: 'y' }, min),
      result('e', 'String to replace not found', min + 1000, { isError: true, refused: true })])
    const text = statusText(agentReport({ id: 'x', label: 'x', file: '', mtime: 0, depth: 1, stopped: false, state: 'running' }, edit, nofiles,
      { writers: new Map(), blind: [] }, new Map(), true), 2 * min)
    expect(text).toMatch(/\nLatest: Edit.* · error after 1s\n/)
  })

  // Files read lists every file it read, written ones too: CC reads before each edit, so leaving those
  // out showed one file for an agent that read sixteen. Repeats count, and the newest read is last.
  it('lists every file read, newest last, after everything else', () => {
    const d = childDigest([brief,
      call('a', 'Read', { file_path: 'C:/p/a.ts' }), result('a', '', min),
      call('b', 'Read', { file_path: 'C:/p/b.ts' }), result('b', '', 2 * min),
      call('c', 'Read', { file_path: 'C:/p/a.ts' }), result('c', '', 3 * min),
      call('e', 'Read', { file_path: 'C:/p/e.ts' }), result('e', '', 4 * min),
      call('w', 'Edit', { file_path: 'C:/p/e.ts', old_string: 'x', new_string: 'y' }), result('w', '', 5 * min)])
    const row = { id: 'x', label: 'x', file: '', mtime: 0, depth: 1, stopped: false, state: 'done' as const }
    const text = statusText(agentReport(row, d, fileTouches(d, 'C:/p'), { writers: new Map(), blind: [] }, new Map(), true), 6 * min)
    expect(text).toMatch(/Files written: 1 \(1 uncommitted\)\n {2}e\.ts\n/)
    expect(text.split('Files read: 3\n')[1]).toBe('  b.ts\n  a.ts ×2\n  e.ts')
    // Past 30 the earliest fold into a count; the newest, where its attention is now, stay.
    const many = childDigest([brief, ...Array.from({ length: 32 }, (_, i) => [call(`r${i}`, 'Read', { file_path: `C:/p/f${i}.ts` }), result(`r${i}`, '', min)]).flat()])
    const long = statusText(agentReport(row, many, fileTouches(many, 'C:/p'), { writers: new Map(), blind: [] }, new Map(), true), 6 * min)
    expect(long).toMatch(/Files read: 32\n {2}\+2 earlier\n {2}f2\.ts\n/)
  })

  // Codex has no read tool: it reads through its shell, often capturing a file to slice it, and a
  // read-only script arrives as a read row. Files read showed none for its largest agents, and none
  // for one that reviewed another project's files.
  it('counts files read through the shell and read rows, outside the project by full path', () => {
    const d = childDigest([brief,
      call('a', 'exec', { command: '$lines = Get-Content -LiteralPath docs/T.md -Encoding UTF8; $lines[0..74]; rg -n x src', workdir: 'C:\\p' }), result('a', '', min),
      call('b', 'read', { path: 'README.md', 'path (2)': 'src/a.ts' }), result('b', '', 2 * min),
      call('c', 'exec', { command: 'cat *.md', 'command (2)': 'sed -n 1,40p src/b.ts' }), result('c', '', 3 * min),
      call('d', 'exec', { command: "$p = 'C:\\other\\Spec.md'; $lines = Get-Content -LiteralPath $p; $lines[0..9]" }), result('d', '', 4 * min)])
    expect(agentReport({ id: 'x', label: 'x', file: '', mtime: 0, depth: 1, stopped: false, state: 'done' }, d, fileTouches(d, 'C:/p'),
      { writers: new Map(), blind: [] }, new Map(), true).read.map(f => f.path)).toEqual(['docs/T.md', 'README.md', 'src/a.ts', 'src/b.ts', 'C:/other/Spec.md'])
  })

  // `head -c 8 msu-paisley/plans.pdf` after a `cd` was listed as if the path were the project's.
  it('resolves a shell path against a leading cd, for reads and git writes alike', () => {
    const d = childDigest([brief,
      call('a', 'Bash', { command: 'cd "C:/p/tests/scratch"; head -c 8 msu/plans.pdf' }), result('a', '', min),
      call('b', 'PowerShell', { command: 'Set-Location C:\\other; Get-Content ..\\q\\a.md' }), result('b', '', 2 * min),
      call('c', 'Bash', { command: 'cd docs && git rm -q old.md' }), result('c', '', 3 * min)])
    const t = fileTouches(d, 'C:/p')
    expect([t.shellReads.map(r => r.path), t.edited]).toEqual([['tests/scratch/msu/plans.pdf', 'C:/q/a.md'], [{ path: 'docs/old.md', deleted: true }]])
  })

  // What it said, did (a call in its own words) and was told, in order. A finished agent's closing text is its report.
  it('keeps a timeline of what it said, did and was told, without a finished agent\'s report', () => {
    const say = (text: string, at: number): Event => ({ type: 'assistant', text, thinking: '', tools: [], live: false, at })
    const told = (text: string, at: number): Event => ({ type: 'user', text, at } as Event)
    const d = childDigest([brief, say('Reading the plans.\nThen the specs.', min), call('a', 'REPL', { code: 'let x = 1\nawait $`npm test`', description: 'Run the tests' }, min), result('a', 'ok', min),
      told('Also check the remote.', 1.5 * min), say('All done.\nDetails follow.', 2 * min)])
    const report = (state: 'running' | 'done') => agentReport({ id: 'x', label: 'x', file: '', mtime: 0, depth: 1, stopped: false, state }, d, nofiles,
      { writers: new Map(), blind: [] }, new Map(), true)
    const text = (state: 'running' | 'done') => statusText(report(state), 3 * min)
    expect(text('running')).toMatch(/\nTimeline:\n {2}Reading the plans\.\n {2}· Run the tests\n {2}parent: Also check the remote\.\n {2}All done\.\nFiles written/)
    expect(text('done')).toMatch(/\nTimeline:\n {2}Reading the plans\.\n {2}· Run the tests\n {2}parent: Also check the remote\.\nFiles written/)
    expect(report('done').timeline.map(e => e.kind)).toEqual(['said', 'did', 'told'])
  })
})

describe('overviewText', () => {
  // Fifteen rows, twelve of them finished with nothing to act on, buried the three that mattered.
  it('lists only agents that still ask something, and names a wait in the agent\'s own words', () => {
    const none = { writers: new Map(), blind: [] }
    const row = (id: string, state: 'running' | 'done') => ({ id, label: id, file: '', mtime: 0, depth: 1, stopped: false, state })
    const busyD = childDigest([brief, call('a', 'Bash', { command: 'date +%T; npm run need -- check 2>&1 | tail -30', description: 'Run the follow check' }, min)])
    const idleD = childDigest([brief])
    const agents = [
      { ...agentReport(row('runner', 'running'), busyD, nofiles, none, new Map(), true), depth: 1 },
      { ...agentReport(row('done1', 'done'), idleD, nofiles, none, new Map(), true), depth: 1 },
      { ...agentReport(row('done2', 'done'), idleD, nofiles, none, new Map(), true), depth: 1 },
    ]
    const text = overviewText('s', agents, [], 3 * min)
    expect(text).toMatch(/runner .* waiting 2m on Run the follow check/)
    expect(text).not.toMatch(/done1/)
    expect(text).toMatch(/\+2 finished, nothing to check/)
  })

  // Cut off mid-work, a stopped agent may have left an edit half done, like a running one. One that
  // left nothing folds into the count, named as a stop.
  it('lists a stopped agent with uncommitted writes, and folds one without', () => {
    const d = childDigest([brief, call('w', 'Edit', { file_path: 'C:/p/a.ts', old_string: 'x', new_string: 'y' }), result('w', '', min)])
    const t = fileTouches(d, 'C:/p'), shared = sharedFiles([{ id: 'cut', ...t }])
    const r = { ...agentReport({ id: 'cut', label: 'cut', file: '', mtime: 0, depth: 1, stopped: true, state: 'stopped' }, d, t, shared, new Map(), true), depth: 1 }
    const old = { ...agentReport({ id: 'old', label: 'old', file: '', mtime: 0, depth: 1, stopped: true, state: 'stopped' }, childDigest([brief]), nofiles, shared, new Map(), true), depth: 1 }
    // A call a stopped agent left open ended with it: it never wakes as slow.
    const open = childDigest([brief, { type: 'assistant', text: '', thinking: '', tools: [{ id: 'q', name: 'Bash', input: { command: 'npm test' } }], live: false, at: 0 }])
    const cut2 = agentReport({ id: 'k', label: 'k', file: '', mtime: 0, depth: 1, stopped: true, state: 'stopped' }, open, nofiles, shared, new Map(), true)
    expect([...babysitEvents([cut2], 60 * 60_000).keys()].filter(k => k.startsWith('slow'))).toEqual([])
    const text = overviewText('s', [r, old], checkFiles([r, old], shared, NO_GIT), 3 * min)
    expect(text).toMatch(/\n {2}a\.ts {2}"cut" \(stopped\)\n/)
    expect(text).toMatch(/\n {2}cut {2}stopped/)
    expect(text).toMatch(/\n {2}\+1 stopped, nothing to check/)
  })
})

describe('isRead', () => {
  // A delegator reads Commands for runs, changes and failures; an agent reading files is none of them.
  it('folds a line only when every part of it reads', () => {
    for (const cmd of ['grep -n "x" docs/T.md | head -40', 'git log -1 --format=%ct -- a.ts', 'sed -n 1,40p a.md',
      'for p in "a" "b"; do echo "== $p: $(grep -c "$p" a.md)"; done', 'Get-Content a.log -Tail 20 2>$null']) expect(isRead(cmd)).toBe(true)
    for (const cmd of ['date +%T; npm run need -- check 2>&1 | tail -30', 'sed -i s/a/b/ a.md', 'git commit -m x',
      'grep x a.md > hits.txt', 'until grep -q done a.out; do sleep 3; done', 'Stop-Process -Id 4', 'echo "$(rm a)"']) expect(isRead(cmd)).toBe(false)
  })
})

describe('isRead with quoted patterns', () => {
  // A grep's `\|` alternation sits inside quotes; split there, the line read as several broken commands.
  it('keeps quoted text whole and reads an assigned substitution', () => {
    expect(isRead('grep -n "action:\s*command\|{action" tests/cli.mjs | head')).toBe(true)
    expect(isRead('for f in $(ls -t logs/*.log | head -40); do l=$(grep -h "cpu probe" "$f" | head -1); echo "$l"; done')).toBe(true)
    expect(isRead('grep -h "a\|b" x.txt > out.txt')).toBe(false)
    // typebulb's own inspection, which an agent runs on itself, is a read.
    expect(isRead('npx typebulb status a6883ecb')).toBe(true)
    expect(isRead('npx typebulb push x.bulb.md')).toBe(false)
  })
})

describe('commandLabel', () => {
  // Clipped at its reads, `cat "C:/Users/…/throttleState.ps1"; …` hid the script it went on to run.
  it('names a mixed line from its first part that does more than read', () => {
    expect(commandLabel('cat "a b.ps1"; echo ----; powershell -File "a b.ps1"')).toBe('…powershell -File "a b.ps1"')
    expect(commandLabel('npm run need -- status 2>&1 | tail -5')).toBe('npm run need -- status 2>&1 | tail -5')
    expect(commandLabel('date; until grep -q ok a.out; do sleep 5; done')).toBe('…until grep -q ok a.out; do sleep 5; done')
    expect(commandLabel("cat > s.js <<'EOF'\nconst x = 1\nEOF\nnode s.js")).toBe("cat > s.js <<'EOF' … EOF\nnode s.js")
  })
})

describe('notable commands', () => {
  // From takeoff's day of decisions (TB-Agent-Children.md): what changed a parent's mind is listed,
  // a check that passed folds into a count.
  it('lists failures, repeats and process stops, and folds the rest', () => {
    const run = (id: string, command: string, more: Partial<Extract<Event, { type: 'tool_result' }>> = {}): Event[] =>
      [call(id, 'Bash', { command }), result(id, 'ok', 0, more)]
    const c = commandsOf(childDigest([brief,
      ...run('a', 'npm run need -- check'),
      ...run('b', 'npm run need -- vitest x', { isError: true, exit: 64 }),
      ...run('c', 'Stop-Process -Id 35072'),
      ...run('d', 'npm run live -- tabs | grep medley', { isError: true, exit: 1 }),
      ...run('e', 'node probe.js'), ...run('f', 'node probe.js'), ...run('g', 'node probe.js'),
    ]))
    expect(c.groups.filter(notable).map(g => g.cmd).sort()).toEqual(['Stop-Process -Id 35072', 'node probe.js', 'npm run need -- vitest x'])
    expect(quietRuns(c).runs).toBe(2)                     // the check, and the grep that matched nothing
    expect(c.failed).toBe(1)
    // Piped into a filter, a run exits with the filter, so it has not passed, nor broken a streak.
    const piped = commandsOf(childDigest([brief, ...run('p', 'need -- vitest x 2>&1 | tail -5'), ...run('q', 'set -o pipefail; need -- check | tail -5')]))
    expect(piped.groups.map(g => [g.cmd.includes('check'), !!g.latest.hidden]).sort()).toEqual([[false, true], [true, false]])
    expect(quietRunsLine(piped)).toBe('1 other run passed, 1 with its exit hidden by a pipe, 0s in all')
    expect(commandsOf(childDigest([brief, ...run('m', 'git merge-base --is-ancestor a b && echo yes')])).groups[0]!.tags).toEqual([])
  })

  // Listed for being open, a command showed in Now and Commands at once, then in neither when it
  // finished. Now alone shows what is open, with its latest output line, and an open run has not passed.
  it('leaves an open command to Now, with its output line, and out of the passed count', () => {
    const d = childDigest([brief, call('a', 'Bash', { command: 'need -- vitest' }), result('a', 'Command running in background', 0, { background: true, output: 'out.log' })])
    const c = commandsOf(d)
    expect([c.groups.filter(notable).length, quietRuns(c).runs]).toEqual([0, 0])
    const r = agentReport({ id: 'x', label: 'x', file: '', mtime: 0, depth: 1, stopped: false, state: 'running' }, d, nofiles,
      { writers: new Map(), blind: [] }, new Map(), true, () => 'start\n#39 still queued 220.1 s')
    expect(statusText(r, min)).toMatch(/Now: need -- vitest, 1m \(background\)\n {2}"#39 still queued 220\.1 s"/)
  })
})

describe('babysitEvents', () => {
  // `typebulb babysit` wakes the parent on these; a key carries no minutes, so a condition fires
  // once while it lasts, and its texts keep the overview's fixed phrases.
  const none = { writers: new Map(), blind: [] }
  const agent = (id: string, state: 'running' | 'done', events: Event[]) =>
    agentReport({ id, label: id, file: '', mtime: 0, depth: 1, stopped: false, state }, childDigest([brief, ...events]), nofiles, none, new Map(), true)

  it('names an idle stall, a slow call, and a background call left running', () => {
    const idle = babysitEvents([agent('a', 'done', [call('x', 'Bash', { command: 'npm test' }, min), result('x', 'ok', min)])], 7 * min)
    expect([...idle.keys()]).toEqual(['idle'])
    expect(idle.get('idle')).toMatch(/^No agent running for 6m/)
    // A parent mid-turn is working, not stalled.
    expect(babysitEvents([agent('a', 'done', [call('x', 'Bash', { command: 'npm test' }, min), result('x', 'ok', min)])], 7 * min, true).size).toBe(0)

    // One agent is enough: a lone slow check is what the parent most needs to hear about.
    const slow = babysitEvents([agent('a', 'running', [call('a1', 'Bash', { command: 'npm run need -- check' }, 0)])], 3 * min)
    expect([...slow.keys()]).toEqual(['slow:a1'])
    expect(slow.get('slow:a1')).toMatch(/^"a": call running 3m/)

    const bg = babysitEvents([agent('a', 'done', [call('b1', 'Bash', { command: 'sleep 900' }, 0), result('b1', 'Command running in background', 0, { background: true })])], 11 * min)
    expect(bg.get('background:b1')).toMatch(/finished, background call running 11m/)

    // A failure streak wakes once its agent has stopped: a working agent retries its own check.
    const fails = [call('f1', 'Bash', { command: 'npm test' }, 0), result('f1', 'Exit code 1', min, { isError: true, exit: 1 }),
      call('f2', 'Bash', { command: 'npm test' }, min), result('f2', 'Exit code 1', 2 * min, { isError: true, exit: 1 })]
    expect([...babysitEvents([agent('a', 'running', fails)], 3 * min, true).keys()]).toEqual([])
    expect([...babysitEvents([agent('a', 'done', fails)], 3 * min, true).keys()]).toEqual(['streak:a:f2'])
    // Keyed to its latest failure and standing while its agent works on, so a follow-up that leaves the same
    // failures wakes no one again; a new failure is a new streak.
    expect([...standingStreaks([agent('a', 'running', fails)])]).toEqual(['streak:a:f2'])
    const again = [...fails, call('f3', 'Bash', { command: 'npm test' }, 3 * min), result('f3', 'Exit code 1', 4 * min, { isError: true, exit: 1 })]
    expect([...babysitEvents([agent('a', 'done', again)], 5 * min, true).keys()]).toEqual(['streak:a:f3'])
  })

  // A project whose suite takes 6 minutes sets its own slow limit; running it doesn't wake.
  it('waits past the slow limit the agent set', () => {
    const waits = [agent('a', 'running', [call('a1', 'Bash', { command: 'npm run need -- check' }, 0)])]
    expect(babysitEvents(waits, 3 * min, false, 8 * min).size).toBe(0)
    expect(babysitEvents(waits, 9 * min, false, 8 * min).has('slow:a1')).toBe(true)
    // A limit off the minute says so: 90s floored to "over 1m" would misstate it.
    const slow = childDigest([brief, call('t', 'Bash', { command: 'npm test' }, 0), result('t', 'ok', 2 * min)])
    expect(commandsOf(slow, undefined, 90_000).groups[0]!.long).toBe('over 90s')
  })

  // The board's two (TB-Agent-Board.md): a time box the brief set, and the owner's answer.
  it('wakes on an agent past its time box and on an answer, and not idle while an ask is open', () => {
    const boxed: Event = { type: 'user', text: 'When this is done, the owner will see a chart.\n**Time box:** 20m', at: 0 }
    const r = agentReport({ id: 'a', label: 'a', file: '', mtime: 0, depth: 1, stopped: false, state: 'running' }, childDigest([boxed, call('a1', 'Bash', { command: 'npm test' }, 0)]), nofiles, none, new Map(), true)
    expect(r.brief).toBe('When this is done, the owner will see a chart.')
    expect(babysitEvents([r], 19 * min, false, 60 * min).size).toBe(0)
    expect(babysitEvents([r], 21 * min, false, 60 * min).get('late:a')).toMatch(/^"a": past its time box, 21m active of a 20m box/)

    // A finished agent woken with a follow-up starts a new run, boxed by that message alone (takeoff,
    // 2026-10-20: three follow-ups alarmed on the spawn brief's 15m box summed across them all).
    const resumed = (followUp: string) => agentReport({ id: 'b', label: 'b', file: '', mtime: 0, depth: 1, stopped: false, state: 'running' }, childDigest([
      { type: 'user', text: 'Spike.\n**Time box:** 15m', at: 0 }, call('b1', 'Bash', { command: 'npm test' }, 0), result('b1', 'ok', 14 * min),
      { type: 'turn_end', at: 14 * min }, { type: 'user', text: followUp, at: 60 * min }, call('b2', 'Bash', { command: 'npm test' }, 60 * min + 1000)]), nofiles, none, new Map(), true)
    const rebox = resumed('One more check.\n**Time box:** 10m')
    expect(babysitEvents([rebox], 65 * min, false, 60 * min).has('late:b')).toBe(false)
    expect(babysitEvents([rebox], 71 * min, false, 60 * min).get('late:b')).toMatch(/past its time box, 25m active, 11m of a 10m box this run/)
    expect(babysitEvents([resumed('One more check, no rush.')], 90 * min, false, 60 * min).has('late:b')).toBe(false)

    const ask = threadsOf(tagsOf([{ type: 'assistant', text: '**Ask [t]:** which? *Recommend:* this', thinking: '', tools: [], live: false, at: 0 }]))
    const done = [agent('b', 'done', [call('x', 'Bash', { command: 'npm test' }, min), result('x', 'ok', min)])]
    expect(babysitEvents(done, 7 * min, false, undefined, ask).has('idle')).toBe(false)
    const answered = threadsOf(tagsOf([{ type: 'assistant', text: '**Ask [t]:** which? *Recommend:* this', thinking: '', tools: [], live: false, at: 0 }]),
      { t: { version: 1, choice: 'accept', recommend: 'this', at: 5 } })
    expect([...babysitEvents(done, 7 * min, false, undefined, answered).values()]).toContain('[answer t v1] accept: this')
  })
})

describe('tags', () => {
  // TB-Agent-Board.md: a bold label and an id open a paragraph or list item, outside fenced blocks.
  it('reads asks with their recommendation, list-item tags, and nothing inside a fence', () => {
    const text = [
      'Some reasoning first.',
      '',
      '**Ask [p79-target]:** what should "fast enough" be',
      'for page 79? *Recommend:* 15 s, never a failure.',
      '',
      '- **Todo [docs]:** write it up',
      '- **Finding [slow-io]**: the walk is the cost',
      '',
      '```md',
      '**Ask [not-me]:** quoted, not asked',
      '```',
    ].join('\n')
    const tags = tagsIn(text)
    expect(tags.map(t => `${t.kind}:${t.id}`)).toEqual(['Ask:p79-target', 'Todo:docs', 'Finding:slow-io'])
    expect(tags[0]).toMatchObject({ question: 'what should "fast enough" be\nfor page 79?', recommend: '15 s, never a failure.' })
    expect(tags[2]!.text).toBe('the walk is the cost')
    // The board's card shows the prose before an ask, back to the reply's previous ask.
    expect(tags[0]!.context).toBe('Some reasoning first.')
    expect(tagsIn('**Ask [x]:** x?\n\nWhy y.\n\n**Ask [y]:** y?').map(t => t.context)).toEqual([undefined, 'Why y.'])
    // The mirror cuts the reply after the ask's paragraph, to put its answer row under it.
    expect(splitAtAsks(text).map(p => p.ask?.id ?? p.md.split('\n')[1])).toEqual(['p79-target', '- **Todo [docs]:** write it up'])
  })

  it('takes a thread\'s state from its latest tag, and versions an ask only when its words change', () => {
    const say = (text: string, at: number): Event => ({ type: 'assistant', text, thinking: '', tools: [], live: false, at })
    const tags = tagsOf([
      say('**Ask [a]:** one? *Recommend:* yes', 1), say('**Ask [a]:** one? *Recommend:* yes', 2),
      say('**Ask [b]:** two?', 3), say('**Ask [b]:** two, really?', 4),
      say('**Ask [c]:** three?', 5), say('**Decided [c]:** three.', 6),
    ])
    const byId = new Map(threadsOf(tags, { b: { version: 1, choice: 'note', note: 'hm', at: 7 }, c: { version: 1, choice: 'accept', at: 5 } }).map(t => [t.id, t]))
    expect(byId.get('a')).toMatchObject({ state: 'open', version: 1 })
    // A restated ask keeps the context it was first asked with.
    expect(threadsOf(tagsOf([say('Because.\n\n**Ask [r]:** r?', 1), say('Still open:\n\n**Ask [r]:** r?', 2)]))[0]!.ask!.context).toBe('Because.')
    // An answer to the first wording does not answer the second.
    expect(byId.get('b')).toMatchObject({ state: 'open', version: 2 })
    // A closed thread keeps the answer, so the transcript can show how the owner answered.
    expect(byId.get('c')).toMatchObject({ state: 'decided', answer: { choice: 'accept' } })
    expect(briefOf('Do it.\n**Time box:** 1.5h').boxMs).toBe(90 * min)
  })

  // An ask made before a compaction is still open after it, so the read crosses the boundary that
  // the mirror's own walk stops at; a branch rewound away is not read.
  it('reads a session\'s tags across a compaction boundary, from where the last read left off', () => {
    const file = join(mkdtempSync(join(tmpdir(), 'tb-tags-')), 's.jsonl')
    const line = (o: object) => JSON.stringify(o) + '\n'
    const user = (uuid: string, parentUuid: string | null, text: string) => line({ uuid, parentUuid, type: 'user', timestamp: '2026-10-19T10:00:00Z', message: { role: 'user', content: text } })
    const said = (uuid: string, parentUuid: string, text: string) => line({ uuid, parentUuid, type: 'assistant', timestamp: '2026-10-19T10:01:00Z', message: { id: `m-${uuid}`, role: 'assistant', content: [{ type: 'text', text }] } })
    writeFileSync(file, user('u1', null, 'go') + said('a1', 'u1', '**Ask [early]:** before the compaction?')
      + said('dead', 'u1', '**Ask [rewound]:** on a dead branch?') + user('u2', 'a1', 'more')
      + line({ uuid: 'cb', parentUuid: null, logicalParentUuid: 'u2', type: 'system', subtype: 'compact_boundary' })
      + user('u3', 'cb', 'continued'))
    const adapter = new ClaudeAdapter()
    expect(sessionTags(adapter, file).map(t => t.id)).toEqual(['early'])
    appendFileSync(file, said('a2', 'u3', '**Decided [early]:** yes.'))
    expect(threadsOf(sessionTags(adapter, file)).map(t => `${t.id}:${t.state}`)).toEqual(['early:decided'])
  })

  // A parent waiting on its own background run is not stalled, so babysit's idle wake reads these.
  it('keeps the session\'s own background calls open until their notice, babysit\'s left out', () => {
    const file = join(mkdtempSync(join(tmpdir(), 'tb-bg-')), 's.jsonl')
    const line = (o: object) => JSON.stringify(o) + '\n'
    const at = '2026-10-28T10:00:00Z'
    const run = (id: string, command: string) => line({ uuid: `a${id}`, type: 'assistant', timestamp: at, message: { id: `m${id}`, role: 'assistant', content: [{ type: 'tool_use', id, name: 'Bash', input: { command } }] } })
      + line({ uuid: `r${id}`, type: 'user', timestamp: at, message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: id, content: `Command running in background with ID: t${id}` }] } })
    writeFileSync(file, run('x', 'node bench.mjs') + run('b', 'npx typebulb babysit'))
    const adapter = new ClaudeAdapter()
    expect(sessionBackground(adapter, file)).toEqual([Date.parse(at)])
    appendFileSync(file, line({ uuid: 'n', type: 'attachment', timestamp: at, attachment: { type: 'queued_command', prompt: '<task-notification><tool-use-id>x</tool-use-id><status>completed</status></task-notification>' } }))
    expect(sessionBackground(adapter, file)).toEqual([])
  })
})

describe('plan', () => {
describe('handoff', () => {
  // A project of three sessions, a → b → c, under a home and a Claude folder of its own.
  const setup = () => {
    const root = mkdtempSync(join(tmpdir(), 'tb-handoff-')), cwd = join(root, 'proj')
    process.env.TYPEBULB_SERVERS_DIR = join(root, 'home', 'servers')
    const adapter = new ClaudeAdapter(root), sessions = adapter.sessionsDir(cwd)
    mkdirSync(sessions, { recursive: true }); mkdirSync(join(root, 'home'), { recursive: true }); mkdirSync(cwd)
    const file = (id: string) => join(sessions, `${id}.jsonl`)
    const says = (id: string, kind: string, at: number, extra: object = {}) => appendFileSync(file(id),
      JSON.stringify({ type: 'user', origin: { kind }, timestamp: new Date(at).toISOString(), permissionMode: 'default', message: { role: 'user', content: 'x' }, ...extra }) + '\n')
    const replies = (id: string, extra: object = {}) => appendFileSync(file(id), JSON.stringify({ type: 'assistant', message: { content: [{ type: 'text', text: 'hi' }] }, ...extra }) + '\n')
    const hand = (from: string, to: string, startedAt: number, passedAt?: number) => saveHandoff({ from, fromName: from, cwd, name: `${to}-name`, to, startedAt, passedAt })
    return { cwd, adapter, file, says, replies, hand }
  }

  it('counts handoffs since the user last spoke, an opening prompt and a peer\'s message being no word', () => {
    const { cwd, adapter, says, hand } = setup()
    says('a', 'human', 100); hand('a', 'b', 200, 250)
    says('b', 'human', 201); says('b', 'peer', 300); says('b', 'task-notification', 310); hand('b', 'c', 400, 450)
    says('c', 'human', 401)
    expect(handoffsUsed(adapter, cwd, 'c')).toBe(2)
    // A message typed mid-turn is one, in any session of the chain, and so is an answer on the board.
    says('b', '', 420, { type: 'attachment', origin: undefined, attachment: { type: 'queued_command', origin: { kind: 'human' } } })
    expect(handoffsUsed(adapter, cwd, 'c')).toBe(0)
    hand('c', 'd', 500, 550); says('d', 'human', 501)
    expect(handoffsUsed(adapter, cwd, 'd')).toBe(1)
    saveAnswer('c', 'x', { version: 1, choice: 'accept', at: 600 })
    expect(handoffsUsed(adapter, cwd, 'd')).toBe(0)
  })

  it('is off until the user sets a limit, and offers the stop only then', () => {
    const { cwd } = setup()
    expect([handoffLimit(cwd), handoffView(cwd, 'a')]).toEqual([0, undefined])
    writeFileSync(join(cwd, '.env.local'), 'TB_HANDOFFS=2\n')
    expect([handoffLimit(cwd), handoffView(cwd, 'a')]).toEqual([2, { stopped: false }])
    setStopped('a', true)
    expect(handoffView(cwd, 'a')).toEqual({ stopped: true })
  })

  it('keeps the outgoing session in charge until it passes control, then wakes the successor', () => {
    const { cwd, adapter, replies, hand } = setup()
    hand('a', 'b', 0)
    expect([inCharge('a'), inCharge('b')]).toEqual(['a', 'a'])
    expect(handoffState(cwd)).toMatchObject({ inCharge: { session: 'a' }, readingIn: { session: 'b' } })
    expect(handoffEvents(adapter, cwd, 'a', 4 * min).size).toBe(0)
    // A usage limit reads as what it is, not as a start that failed.
    replies('b', { entrypoint: 'sdk-cli' })   // the turn that created a Code Mode session is no reply
    replies('b', { isApiErrorMessage: true, message: { content: [{ type: 'text', text: 'usage limit reached' }] } })
    expect(handoffEvents(adapter, cwd, 'a', 6 * min).get('handoff-silent')).toMatch(/has not replied 6m after it started\. Its last line is an error: usage limit reached/)
    replies('b')
    expect(handoffEvents(adapter, cwd, 'a', 6 * min).size).toBe(0)
    hand('a', 'b', 0, 7 * min)
    expect([inCharge('a'), inCharge('b')]).toEqual(['b', 'b'])
    expect(handoffEvents(adapter, cwd, 'b', 8 * min).get('handoff-passed')).toBe('Handoff: "a" passed you control. You are in charge.')
  })

  it('gives the successor control once the outgoing session has ended and gone quiet, and tells that session', () => {
    const { cwd, adapter, says, replies, hand } = setup()
    says('a', 'human', 0); hand('a', 'b', 0); replies('b')
    expect(handoffEvents(adapter, cwd, 'b', Date.now() + min).size).toBe(0)
    expect(handoffEvents(adapter, cwd, 'b', Date.now() + 6 * min).get('handoff-passed')).toMatch(/ended without passing control, so you are in charge/)
    expect(handoffFrom('a')).toMatchObject({ lapsed: true })
    expect(handoffEvents(adapter, cwd, 'a', Date.now() + 7 * min).get('handoff-lapsed')).toMatch(/Start no new work/)
  })

  it('reads the permission mode a transcript ends in, and none it does not know', () => {
    const { adapter, file, says } = setup()
    says('a', 'human', 0)
    expect(adapter.handoffFacts(file('a')).mode).toBe('manual')
    appendFileSync(file('a'), JSON.stringify({ type: 'permission-mode', permissionMode: 'bypassPermissions' }) + '\n')
    expect(adapter.handoffFacts(file('a')).mode).toBe('bypassPermissions')
    appendFileSync(file('a'), JSON.stringify({ type: 'permission-mode', permissionMode: 'someday' }) + '\n')
    expect(adapter.handoffFacts(file('a')).mode).toBeUndefined()
  })
})

  const at = (h: number, m: number) => new Date(2026, 10, 21, h, m).getTime()
  const MIN = 60_000
  const gantt = [
    'gantt', '  dateFormat HH:mm', '  %% cost b1 10k, pb 0', '  section Wave 1',
    '  parser fix :pf, 16:20, 25m', '  grid rekey :gr, 16:20, 40m', '  section Land',
    '  batch 1 :b1, after pf gr, 10m', '  put-back :pb, 20m'].join('\n')

  it('reads bars, dependencies and the plan\'s costs; a time is the one nearest the post', () => {
    const p = parseGantt(gantt, at(16, 0))
    expect(p.errors).toEqual([])
    expect([...p.costs]).toEqual([['b1', 10_000], ['pb', 0]])
    expect(parseGantt('gantt\n %% cost 20k\n a :x, 16:00, 5m', at(16, 0)).defaultCost).toBe(20_000)
    // The status head names the ETA.
    const bare = projectPlan(parseGantt('gantt\n a :x, 16:00, 5m', at(16, 0)), 1, [], undefined, at(16, 1))
    expect(planLines(bare)[0]).toBe('Plan v1, posted 1m ago: ETA 04:06 PM.')
    expect(p.bars.map(b => [b.title, b.start, b.end, b.deps])).toEqual([
      ['parser fix', at(16, 20), at(16, 45), []], ['grid rekey', at(16, 20), at(17, 0), []],
      ['batch 1', at(17, 0), at(17, 10), ['pf', 'gr']], ['put-back', at(17, 10), at(17, 30), ['b1']]])
    // Two fields: an id and a duration when the first is no start; past midnight, the next day.
    expect(parseGantt('gantt\n a :x, 23:50, 5m\n b :y, 30m', at(23, 40)).bars.map(b => [b.id, b.end - b.start])).toEqual([['x', 5 * MIN], ['y', 30 * MIN]])
    expect(parseGantt('gantt\n a :x, 00:10, 5m', at(23, 40)).bars[0]!.start).toBe(at(23, 40) + 30 * MIN)
    // Rendered, each time carries its date, so mermaid draws the after-midnight bar after the one before it.
    expect(datedGantt('gantt\ndateFormat HH:mm\na :a1, 23:47, 8m\nb :c1, 00:02, 2m', at(23, 48)))
      .toBe('gantt\ndateFormat YYYY-MM-DD HH:mm\naxisFormat %H:%M\na :a1, 2026-11-21 23:47, 8m\nb :c1, 2026-11-22 00:02, 2m')
  })

  it('lays the agents over the plan: an overrun pushes what waits on it, and wakes', () => {
    const plan = parseGantt(gantt, at(16, 0))
    const agents: AgentFact[] = [
      { id: 'a1', name: 'Parser: fix', state: 'done', started: at(16, 20), ended: at(16, 40) },
      { id: 'a2', name: 'grid rekey', state: 'running', started: at(16, 30), boxMs: 30 * MIN, todos: { done: 1, total: 3 } },
      { id: 'a3', name: 'stray work', state: 'running', started: at(16, 50) }]
    // Context grown in a turn the plan started counts toward a task's cost; talk with the owner doesn't.
    const points = [{ at: at(16, 10), tokens: 300_000, plan: false }, { at: at(16, 41), tokens: 400_000, plan: true }, { at: at(16, 45), tokens: 420_000, plan: false }]
    const p = projectPlan(plan, 1, agents, contextFacts(points, agents), at(18, 50))
    const [pf, gr, b1, pb] = p.bars
    expect([pf!.state, gr!.state, gr!.late, b1!.state]).toEqual(['done', 'running', true, 'waiting'])
    expect(b1!.pStart).toBe(at(18, 50))
    expect(pb!.pEnd).toBe(at(19, 20))
    // One finished task cost 100k; grid rekey takes that, the plan prices batch 1 at 10k and put-back at 0.
    expect(p.context).toMatchObject({ used: 420_000, perTask: 100_000, needed: 110_000 })
    // The schedule shows; only facts wake.
    expect([...scheduleEvents(p).keys()].sort()).toEqual([`plan-old:${at(16, 0)}:5`])
    // Keyed to the bar, so a re-post of the same plan wakes nothing new.
    expect([...scheduleEvents(projectPlan(plan, 2, agents, contextFacts(points, agents), at(18, 50))).keys()].sort())
      .toEqual([...scheduleEvents(p).keys()].sort())
    // The axis carries the context: measured up to now, projected after it in steps at the bars' ends.
    // Commands: one still running always shows; a finished one only when it spans enough of the chart.
    // Commands: every command an agent ran, short ones too, merged into its busy stretches; the orchestrator first.
    const runs = [{ id: 'c', label: 'core', who: 'orchestrator', at: at(18, 40), state: 'running' as const },
      { id: 'd', label: 'git log', who: 'orchestrator', at: at(18, 39), end: at(18, 39) + 2000, state: 'passed' as const },
      { id: 'b', label: 'build', who: 'reviewer', agent: 'k9', at: at(17, 0), end: at(17, 30), state: 'failed' as const }]
    const activity = activityOf(runs, at(18, 50))
    expect(activity.map(a => [a.who, a.spans.map(s => [s.n, s.open, s.last])])).toEqual([['reviewer', [[1, false, 'build']]], ['orchestrator', [[2, true, 'core']]]])
    const html = scheduleChart(p, { points, activity,
      machine: { samples: [{ at: at(17, 0), to: at(17, 10), cpu: 0.9, mem: 0.25 }, { at: at(17, 10), to: at(17, 20), cpu: 0.3, mem: 0.5 }], memTotal: 64 * 2 ** 30 } })
    expect(html).toContain('data-tip="orchestrator: 2 commands, ')
    // A finished agent folds into one line, drawn when asked for; the running ones come first, newest first.
    expect(html).not.toContain('data-agent="k9"')
    expect(html).toMatch(/caret-tri"><svg[^]*?<\/span>1 finished/)
    const opened = scheduleChart(p, { points, activity }, { earlier: true })
    expect(opened).toContain('data-agent="k9"')
    const ranked = scheduleChart(p, { points, activity: activityOf([...runs,
      { id: 'e', label: 'tsc', who: 'grid rekey', agent: 'a2', at: at(18, 44), end: at(18, 45), state: 'passed' as const },
      { id: 'f', label: 'lint', who: 'stray work', agent: 'a3', at: at(18, 45), end: at(18, 46), state: 'passed' as const }], at(18, 50)) })
    const order = ['title="orchestrator"', 'data-agent="a3"', 'data-agent="a2"', '1 finished'].map(s => ranked.lastIndexOf(s))
    expect(order).not.toContain(-1)
    expect(order).toEqual([...order].sort((x, y) => x - y))
    // Memory opens into what held it at the latest sample, the rest named so the rows add up to what was in use.
    const memory = { at: at(18, 50), usedMb: 20_000, holders: [{ label: 'takeoff: vitest', n: 4, mb: 5000, project: true }, { label: 'Code.exe', n: 12, mb: 3000, project: false }] }
    expect(scheduleChart(p, { points, memory, machine: { samples: [{ at: at(18, 40), to: at(18, 50), cpu: 0.5, mem: 0.6 }], memTotal: 32 * 2 ** 30 } })).toContain('data-expand="memory"')
    const mem = scheduleChart(p, { points, memory, machine: { samples: [{ at: at(18, 40), to: at(18, 50), cpu: 0.5, mem: 0.6 }], memTotal: 32 * 2 ** 30 } }, { expanded: ['memory'] })
    expect(mem).toContain('takeoff: vitest ×4')
    expect(mem).toMatch(/>11\.7 GB<\/span>everything else/)
    // CPU opens the same way, over the latest sample's span; its figure is the span's, so the rows add up to it.
    const cpu = { from: at(18, 49), at: at(18, 50), busy: 0.8, holders: [{ label: 'takeoff: vitest', n: 4, share: 0.3, project: true }, { label: 'MsMpEng.exe', n: 1, share: 0.1, project: false }], rest: 0.15, brief: 0.25 }
    const cpuHtml = scheduleChart(p, { points, cpu, machine: { samples: [{ at: at(18, 40), to: at(18, 50), cpu: 0.5, mem: 0.6 }], memTotal: 32 * 2 ** 30 } }, { expanded: ['cpu'] })
    expect(cpuHtml).toMatch(/>80%<\/span>CPU<span class="icon caret-tri open">/)
    expect(cpuHtml).toMatch(/>30%<\/span>takeoff: vitest ×4/)
    expect(cpuHtml).toMatch(/>25%<\/span>too brief to name/)
    // A project naming other machines draws each under its name, this one first; a remote's gauges open by its name,
    // and its down span is hatched, its figure saying so.
    const remote = { name: 'bench-2', state: 'down' as const, reason: 'ssh: Connection timed out', since: at(18, 45), memTotal: 32 * 2 ** 30, cpu,
      samples: [{ at: at(18, 30), to: at(18, 40), cpu: 0.95, mem: 0.5 }, { at: at(18, 45), to: at(18, 50), cpu: 0, mem: 0, off: 'down' as const, reason: 'ssh: Connection timed out' }] }
    const both = scheduleChart(p, { points, cpu, machine: { samples: [{ at: at(18, 40), to: at(18, 50), cpu: 0.5, mem: 0.6 }], memTotal: 32 * 2 ** 30 }, machines: [remote] }, { expanded: ['cpu:bench-2'] })
    expect(both.indexOf('>this machine<')).toBeLessThan(both.indexOf('>bench-2<'))
    expect(both).toMatch(/bench-2<span class="gantt-sec-note"> · down since [^<]+</)
    expect(both).toContain('data-expand="cpu:bench-2"')
    expect(both).toMatch(/title="ssh: Connection timed out, since [^"]+">down<\/span>CPU/)
    expect(both).toContain('class="gantt-load-off"')
    // Only the remote's CPU was opened: its holders listed once, this machine's not.
    expect(both.split('takeoff: vitest ×4').length).toBe(2)
    // With no machine named, Load is drawn as before, with no machine heading.
    expect(cpuHtml).not.toContain('gantt-machine')
    // The gauges (agents running, CPU, memory) head apart from the runs that start and end.
    expect(html.split('<div class="gantt-sec">Load</div>').length).toBe(2)
    expect(html.split('<div class="gantt-sec">Commands</div>').length).toBe(2)
    // The machine's load, each row labelled with its peak.
    // A gauge's figure is now; these samples ended long before, so it's unknown, and the tip keeps the peak.
    expect(html).toMatch(/title="peak 90%">–<\/span>CPU/)
    expect(html).toMatch(/title="peak 32\/64 GB">–<\/span>Memory/)
    expect(html).toMatch(/<span class="gantt-tok" data-i="\d+" style="left:/)
    expect(html).toMatch(/gantt-tok proj[^>]*>~530k</)
    // The width lane: agents running as steps from the first one's start.
    expect(html).toMatch(/title="peak 2">\d<\/span>Agents running/)
    expect(html).toContain('data-tip="2 agents running, ')
    // Agents no bar names are drawn too; a running agent's time box shows where it runs out.
    expect(html).toContain('<div class="gantt-sec">Unplanned</div>')
    expect(html).toContain('data-tip="Time box ends about ')
    // The same projection as text, for the agent: the ends, a line per bar still to run, the rest counted.
    const text = planLines(p, [{ id: 'c', label: 'core', who: 'orchestrator', at: at(18, 40), state: 'queued' }]).join('\n')
    expect(text).toMatch(/^Plan v1, posted 2h 50m ago: ETA .*; context 420k now, ~530k at ETA \(priced by the plan; measured 100k a task over 1 finished\)\./)
    expect(text).toMatch(/grid rekey +running, past its bar +/)
    expect(text).toContain('todos 1 of 3')
    expect(text).toMatch(/put-back +waiting +.*\(\+1h 50m\) +~530k at its end/)
    expect(text).toContain('1 done: parser fix')
    expect(text).toContain('Commands: core (orchestrator) queued 10m.')
    // A failure is a line of its own, not the tail of what runs.
    expect(planLines(p, [{ id: 'f', label: 'unit', who: 'grid rekey', at: at(18, 30), end: at(18, 35), state: 'failed' }]))
      .toContain('  Failed in the last hour: unit (grid rekey) at 06:35 PM.')
    // An agent spawned after the plan is plan old's to catch; a plan posted while it ran that leaves it out is stale.
    expect(text).not.toContain('plan stale')
    const later = projectPlan(parseGantt(gantt, at(17, 0)), 2, agents, contextFacts(points, agents), at(18, 50))
    expect(planLines(later).join('\n')).toContain('plan stale: 1 agent no bar names: stray work.')
  })

  it('marks a bar ready once its dependencies are done: a status line, never a wake', () => {
    const plan = parseGantt('gantt\n fix :f, 16:00, 10m\n land :l, after f, 10m', at(16, 0))
    const agents: AgentFact[] = [{ id: 'a', name: 'fix', state: 'done', started: at(16, 0), ended: at(16, 10) }]
    const p = projectPlan(plan, 2, agents, undefined, at(16, 20))
    expect(p.bars[1]).toMatchObject({ state: 'ready', pStart: at(16, 20) })
    expect([...scheduleEvents(p).keys()]).toEqual([])
    expect(planLines(p).join('\n')).toMatch(/land +ready, not started/)
  })

  it('wakes on a plan gone old, and on what a plan gets wrong against itself', () => {
    const plan = parseGantt('gantt\n %% budget 500k\n %% cost 50k\n land :l1, 16:00, 10m\n verify :active, v1, after l1, 10m\n fix (page 5), retry :done, f1, 16:00, 5m\n bad :x, soon', at(16, 0))
    expect(plan.budget).toBe(500_000)
    const agents: AgentFact[] = [{ id: 'f', name: 'fix (page 5), retry', state: 'failing', started: at(16, 0), ended: at(16, 1) }]
    const points = (tokens: number) => [{ at: at(15, 50), tokens: 400_000, plan: false }, { at: at(16, 10), tokens, plan: true }]
    const project = (now: number, tokens: number) => projectPlan(plan, 1, agents, contextFacts(points(tokens), agents), now)
    // An agent that ended failing, its bar tagged done: done, neither past its bar nor unplanned.
    const p = project(at(16, 20), 420_000)
    expect([p.bars[2]!.state, p.bars[2]!.late, p.unplanned]).toEqual(['done', false, []])
    expect([...scheduleEvents(p).values()]).toEqual([
      'Schedule: plan check: lines it can\'t read: "bad": can\'t read the end "soon".',
      'Schedule: plan check: tagged active before what they wait on has ended: verify (after land).',
      "Schedule: plan check: context ~520k at the ETA, past the plan's budget of 500k."])
    // Old at 30 minutes or 100k of context since the post, whichever first, and again at each further interval.
    const old = (q: typeof p) => [...scheduleEvents(q).keys()].filter(k => k.startsWith('plan-old:'))
    expect(old(project(at(16, 30), 420_000))).toEqual([`plan-old:${at(16, 0)}:1`])
    expect(scheduleEvents(project(at(16, 30), 420_000)).get(`plan-old:${at(16, 0)}:1`)).toBe('Schedule: plan old: no new gantt in 30m, 20k of context since.')
    expect(old(project(at(16, 25), 530_000))).toEqual([`plan-old:${at(16, 0)}:1`])
    expect(old(project(at(17, 1), 420_000))).toEqual([`plan-old:${at(16, 0)}:2`])
    // Held while an ask is open and no agent runs, and once every bar has finished.
    expect([...scheduleEvents(project(at(17, 1), 420_000), true).keys()].filter(k => k.startsWith('plan-old:'))).toEqual([])
    // An agent running beside the open ask keeps it: the orchestrator works on.
    const working: AgentFact[] = [...agents, { id: 'v', name: 'verify', state: 'running', started: at(16, 50) }]
    expect([...scheduleEvents(projectPlan(plan, 1, working, contextFacts(points(420_000), working), at(17, 1)), true).keys()].filter(k => k.startsWith('plan-old:')))
      .toEqual([`plan-old:${at(16, 0)}:2`])
    expect(old(projectPlan(parseGantt('gantt\n a :done, a1, 16:00, 5m', at(16, 0)), 1, [], undefined, at(17, 0)))).toEqual([])
  })

  it('checks a plan against its slots, up to its last bar', () => {
    const gantt = (slots: string, b: string) => `gantt\n %% slots ${slots}\n a :a1, 16:00, 30m\n b :b1, 16:00, ${b}\n close :c1, after a1, 10m`
    const check = (slots: string, b: string) => planChecks(projectPlan(parseGantt(gantt(slots, b), at(16, 0)), 1, [], undefined, at(16, 0)))
    // b ends at 16:10, so a runs alone until close: 20 minutes on one of two slots. Close itself runs alone.
    expect(check('2', '10m')).toEqual([['slots', '1 of 2 slots planned from 04:10 PM to 04:30 PM.']])
    expect(check('1', '10m')).toEqual([])
    // A stretch under 10 minutes is a seam, not a gap.
    expect(check('2', '25m')).toEqual([])
    expect(parseGantt(gantt('2.5', '10m'), at(16, 0)).errors).toEqual(['can\'t read the slots "2.5"'])
    // The orchestrator's own running bar (active, no agent) fills no slot: b's 30 minutes of verify leave a alone.
    const own = parseGantt('gantt\n %% slots 2\n a :a1, 16:00, 30m\n verify :active, b1, 16:00, 30m\n close :c1, after a1, 10m', at(16, 0))
    expect(planChecks(projectPlan(own, 1, [], undefined, at(16, 0)))).toEqual([['slots', '1 of 2 slots planned from 04:00 PM to 04:30 PM.']])
  })

  it('names an agent by the words that open its description, when they open no other', () => {
    const plan = parseGantt('gantt\n Card 1 :active, a, 16:00, 10m\n Card 11 :active, b, 16:00, 10m\n Card 11 build the reads :c, 16:00, 10m\n Look :active, d, 16:00, 10m', at(16, 0))
    const agent = (id: string, name: string, state: AgentFact['state'] = 'running'): AgentFact => ({ id, name, state, started: at(16, 0), ended: state === 'done' ? at(16, 5) : undefined })
    const p = projectPlan(plan, 1, [agent('a1', 'Card 1: finder-ink leaves dots out', 'done'), agent('a2', 'Card 11 measure: populations'),
      agent('a3', 'Card 11 build: the reads'), agent('a4', 'Look: hatch paths'), agent('a5', 'Look: seven arrows')], undefined, at(16, 6))
    // "Card 11" opens two, but another bar names one in full; "Look" opens two and names neither.
    expect(p.bars.map(b => [b.agent?.id, b.state])).toEqual([['a1', 'done'], ['a2', 'running'], ['a3', 'running'], [undefined, 'running']])
    expect(p.unplanned.map(a => a.id)).toEqual(['a4', 'a5'])
    // A task spawned again under new words after its colon is one bar's later job: the latest wins.
    const again = projectPlan(parseGantt('gantt\n evalreq158 :e, 16:00, 15m', at(16, 0)), 1, [
      { id: 'j1', name: 'evalreq158: one evaluation request', state: 'done', started: at(16, 0), ended: at(16, 10) },
      { id: 'j2', name: 'evalreq158: server builds evaluation request', state: 'running', started: at(16, 15) }], undefined, at(16, 20))
    expect([again.bars[0]!.agent?.id, again.bars[0]!.state, again.unplanned]).toEqual(['j2', 'running', []])
  })

  it('finds only mermaid gantt fences in a reply', () => {
    // A follow-up to a finished agent is a new job: its bar's clock restarts there, as a time box does.
    const ev = (e: object) => e as Event
    const d = childDigest([ev({ type: 'user', text: 'first job', at: 1000 }), ev({ type: 'assistant', text: 'done', thinking: '', tools: [], live: false, at: 2000 }),
      ev({ type: 'turn_end', at: 2000 }), ev({ type: 'user', text: 'second job', at: 9000 })])
    expect(d.runStart).toBe(9000)
    const reply = ['text', '```mermaid', 'flowchart TB', 'a --> b', '```', '```mermaid', '%% note', 'gantt', ' a :x, 16:00, 5m', '```', '```js', 'gantt', '```'].join('\n')
    expect(ganttFences(reply)).toEqual(['%% note\ngantt\n a :x, 16:00, 5m'])
  })

  it('reads a session transcript\'s plans, context after each response, and its own long runs', () => {
    const file = join(mkdtempSync(join(tmpdir(), 'tb-plan-')), 's.jsonl')
    const line = (o: object) => JSON.stringify(o) + '\n'
    const usage = { input_tokens: 10, output_tokens: 90, cache_read_input_tokens: 1000, cache_creation_input_tokens: 0 }
    const plan = '```mermaid\ngantt\n  fix :f, 10:05, 20m\n```'
    writeFileSync(file, line({ uuid: 'u1', parentUuid: null, type: 'user', timestamp: '2026-11-21T10:00:00Z', message: { role: 'user', content: 'go' } })
      + line({ uuid: 'a1', parentUuid: 'u1', type: 'assistant', timestamp: '2026-11-21T10:01:00Z', message: { id: 'm1', role: 'assistant', usage, content: [{ type: 'text', text: `The plan:\n${plan}` }] } })
      + line({ uuid: 'a2', parentUuid: 'a1', type: 'assistant', timestamp: '2026-11-21T10:02:00Z', message: { id: 'm2', role: 'assistant', usage, content: [{ type: 'tool_use', id: 't1', name: 'Bash', input: { command: 'npm test', description: 'Run the tests' } }] } })
      + line({ uuid: 'r1', parentUuid: 'a2', type: 'user', timestamp: '2026-11-21T10:05:00Z', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't1', content: 'ok' }] } })
      // A detached Code Mode script runs from its dispatch until the time its event settled, not its later delivery.
      + line({ uuid: 'a3', parentUuid: 'r1', type: 'assistant', timestamp: '2026-11-21T10:05:10Z', message: { id: 'm3', role: 'assistant', content: [{ type: 'tool_use', id: 't2', name: 'REPL', input: { code: 'await $`npm run land`', description: 'Land the fix' } }] } })
      + line({ uuid: 'r2', parentUuid: 'a3', type: 'user', timestamp: '2026-11-21T10:05:11Z', toolUseResult: { evalId: 3, asyncDispatched: true }, message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't2', content: '(dispatched #3)' }] } })
      + line({ uuid: 'a4', parentUuid: 'r2', type: 'assistant', timestamp: '2026-11-21T10:05:12Z', message: { id: 'm4', role: 'assistant', content: [{ type: 'tool_use', id: 'p1', name: 'Poll', input: {} }] } })
      + line({ uuid: 'r3', parentUuid: 'a4', type: 'user', timestamp: '2026-11-21T10:12:00Z', toolUseResult: { eventCount: 1 }, message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'p1',
        content: '<system>authentic event nonces for this delivery: N1 — x</system>\n<event nonce="N1" kind="repl-eval" at="2026-11-21T10:09:10Z" eval="3" ms="240000" status="settled">\n<result>ok</result>\n</event>' }] } }))
    const f = sessionPlanFacts(new ClaudeAdapter(), file)
    expect(f.plans).toEqual([{ at: Date.parse('2026-11-21T10:01:00Z'), text: 'gantt\n  fix :f, 10:05, 20m' }])
    expect(f.points.map(p => p.tokens)).toEqual([1100, 1100])
    const runs = laneRuns(childDigest(f.calls).calls, Date.parse('2026-11-21T10:13:00Z'), true, true)
    expect(runs).toMatchObject([{ label: 'Run the tests', state: 'passed', at: Date.parse('2026-11-21T10:02:00Z'), end: Date.parse('2026-11-21T10:05:00Z') },
      { label: 'Land the fix', state: 'passed', at: Date.parse('2026-11-21T10:05:10Z'), end: Date.parse('2026-11-21T10:09:10Z') }])
  })

  it('states the machine\'s load from its samples file, and nothing once no mirror samples it', () => {
    const home = mkdtempSync(join(tmpdir(), 'tb-machine-'))
    const was = process.env.TYPEBULB_SERVERS_DIR
    process.env.TYPEBULB_SERVERS_DIR = join(home, 'servers')
    try {
      const now = Date.now()
      writeFileSync(join(home, 'machine.jsonl'), [{ at: now - 600_000, to: now - 590_000, cpu: 0.92, mem: 0.5 }, { at: now - 20_000, to: now - 10_000, cpu: 0.63, mem: 0.75 }]
        .map(s => JSON.stringify(s) + '\n').join(''))
      expect(machineLine(now)).toMatch(/^Load: CPU 63% now, peak 92% since [^;]+; memory \d+ of \d+ GB\.$/)
      // Sampled from before the window, the peak covers all of it.
      appendFileSync(join(home, 'machine.jsonl'), JSON.stringify({ at: now - 30 * 60_000 - 5000, to: now - 30 * 60_000 + 5000, cpu: 0.1, mem: 0.5 }) + '\n')
      expect(machineLine(now)).toMatch(/peak 92% in the last 30 min;/)
      expect(machineLine(now + 5 * 60_000)).toBe('')
      // A named machine follows this one on the line, from its own file; down, it says since when and why.
      mkdirSync(join(home, 'machines'))
      const rows = (r: object[]) => writeFileSync(join(home, 'machines', 'bench-2.jsonl'), r.map(s => JSON.stringify(s) + '\n').join(''))
      rows([{ at: now - 30_000, to: now - 20_000, cpu: 0.5, mem: 0.5, memTotalMb: 32768 }, { at: now - 20_000, to: now - 10_000, cpu: 0.87, mem: 0.625, memTotalMb: 32768 }])
      const names = ['bench-2']
      expect(loadLine(machineLine(now), now, names)).toMatch(/^Load: CPU 63% now.*GB\. bench-2: CPU 87% now, peak 87% since [^;]+; memory 20 of 32 GB\.$/)
      expect(loadLine('', now, names)).toMatch(/^Load: bench-2: CPU 87%/)
      // Babysit: down a full minute wakes; under a minute, nothing.
      const down = (since: number) => ({ at: now - 10_000, to: now, off: 'down', reason: 'ssh: Connection timed out', since })
      rows([down(now - 30_000)])
      expect([...remoteEvents(now, [], names).events]).toEqual([])
      rows([down(now - 90_000)])
      expect(loadLine('', now, names)).toMatch(/^Load: bench-2: down since [^()]+? \(ssh: Connection timed out\)\.$/)
      expect([...remoteEvents(now, [], names).events.values()]).toEqual([expect.stringMatching(/^Machine: bench-2 unreachable since [^()]+? \(ssh: Connection timed out\)\.$/)])
      // Back up: its return wakes only once a down wake fired; with no mirror writing, the fired key is held.
      rows([down(now - 90_000), { at: now - 10_000, to: now, cpu: 0.1, mem: 0.5, memTotalMb: 32768 }])
      expect([...remoteEvents(now, [], names).events]).toEqual([])
      expect([...remoteEvents(now, ['machine-down:bench-2'], names).events]).toEqual([['machine-up:bench-2', expect.stringMatching(/^Machine: bench-2 answers again \(down [^()]+? to [^()]+?\)\.$/)]])
      expect(remoteEvents(now + 5 * 60_000, ['machine-down:bench-2'], names).held('machine-down:bench-2')).toBe(true)
      // A remote idle through the last 10 minutes while this machine averaged 70% or more: a cue on its line, never a wake.
      const run = (n: number, f: (i: number) => object) => Array.from({ length: n }, (_, i) => ({ at: now - (n - i) * 10_000, to: now - (n - i - 1) * 10_000, ...f(i) }))
      writeFileSync(join(home, 'machine.jsonl'), run(70, () => ({ cpu: 0.85, mem: 0.5 })).map(s => JSON.stringify(s) + '\n').join(''))
      rows(run(70, () => ({ cpu: 0.01, mem: 0.1, memTotalMb: 32768 })))
      expect(loadLine('', now, names)).toMatch(/bench-2: .*; idle since [^;]+ while this machine averaged 85% over the last 10 min\.$/)
      expect([...remoteEvents(now, [], names).events]).toEqual([])
      // One busy sample on the remote, or a cooler machine here, and there's no cue.
      rows(run(70, i => ({ cpu: i === 65 ? 0.4 : 0.01, mem: 0.1, memTotalMb: 32768 })))
      expect(loadLine('', now, names)).not.toContain('idle since')
      writeFileSync(join(home, 'machine.jsonl'), run(70, () => ({ cpu: 0.5, mem: 0.5 })).map(s => JSON.stringify(s) + '\n').join(''))
      rows(run(70, () => ({ cpu: 0.01, mem: 0.1, memTotalMb: 32768 })))
      expect(loadLine('', now, names)).not.toContain('idle since')
    } finally {
      if (was === undefined) delete process.env.TYPEBULB_SERVERS_DIR
      else process.env.TYPEBULB_SERVERS_DIR = was
    }
  })

  it('reads a remote\'s CPU from its cumulative counters, afresh after a reboot or an outage', () => {
    const t = 1_000_000, a = cpuReading(undefined, t, 100, 1000)
    expect(a).toEqual({ base: { at: t, idle: 100, total: 1000 } })
    // A tick between samples gives the listing its figure; ten seconds on is a sample, its end the next base.
    expect(cpuReading(a.base, t + 5000, 350, 1500)).toEqual({ base: a.base, busy: 0.5 })
    expect(cpuReading(a.base, t + 10_000, 600, 2000)).toEqual({ base: { at: t + 10_000, idle: 600, total: 2000 }, busy: 0.5, sample: true })
    // Rebooted, its counters below the base: a fresh base, then samples again (testbox read blank for hours, 2026-12-11).
    const r = cpuReading(a.base, t + 10_000, 5, 50)
    expect(r).toEqual({ base: { at: t + 10_000, idle: 5, total: 50 } })
    expect(cpuReading(r.base, t + 20_000, 505, 1050)).toMatchObject({ busy: 0.5, sample: true })
    // Back after an outage: no sample spans it.
    expect(cpuReading(a.base, t + 5 * 60_000, 9000, 90_000)).toEqual({ base: { at: t + 5 * 60_000, idle: 9000, total: 90_000 } })
  })

  it('names a remote\'s programs without the path macOS gives, and keeps a Linux kernel thread\'s slash', () => {
    const names = procsFromPsComm(['  714     1 123568   0:13.44 12:20:50 /System/Library/CoreServices/Software Update.app/Contents/Resources/softwareupdated', '   12     2      0 00:00:01    01:00 kworker/0:1'], 0).map(p => p.name)
    expect(names).toEqual(['softwareupdated', 'kworker/0:1'])
  })

  it('finds a project\'s processes by its folder on their command line, and names each by what it runs', () => {
    expect(inProject('C:\\Code\\takeoff', 'node.exe C:\\Code\\takeoff\\tests\\x\\main.mjs --port 0')).toBe(true)
    expect(inProject('C:\\Code\\takeoff', 'node --require c:/code/takeoff/node_modules/vitest/index.js')).toBe(true)
    expect(inProject('C:\\Code\\takeoff', 'node C:\\Code\\takeoff-old\\main.mjs')).toBe(false)
    // A run's own folders carry digits, so every engine host is one kind of process.
    expect(processLabel('node.exe C:\\Code\\takeoff\\engine-hosts\\2176-mx2xoec5\\2\\main.mjs --port 0')).toBe('engine-hosts/main.mjs')
    expect(processLabel('node --conditions node C:/Code/takeoff/node_modules/vitest/vitest.mjs run')).toBe('vitest')
    expect(processLabel('"C:\\Program Files\\rg.exe" -n x C:\\Code\\takeoff')).toBe('rg.exe')
    // A child started by a relative path is the project's through its parent; a parent started after its child holds a reused pid.
    const procs = [
      { pid: 1, ppid: 0, start: 100_000, mb: 100, cmd: 'node C:\\Code\\takeoff\\tests\\bench\\runner\\need.mjs vitest' },
      { pid: 2, ppid: 1, start: 101_000, mb: 300, cmd: 'node node_modules/vitest/vitest.mjs run' },
      { pid: 3, ppid: 2, start: 102_000, mb: 300, cmd: 'node node_modules/vitest/vitest.mjs run' },
      { pid: 4, ppid: 1, start: 500, mb: 900, cmd: 'Code.exe' }]
    expect(groupProcesses(procs, ['C:\\Code\\takeoff']).map(g => [g.label, g.n, g.mb])).toEqual([['runner/need.mjs', 1, 100], ['vitest', 2, 600]])
  })
})

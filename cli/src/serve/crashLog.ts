import { mkdirSync, readdirSync, rmSync, unlinkSync, writeFileSync } from 'fs'
import { join } from 'path'
import { inspect } from 'util'
import { getHeapStatistics } from 'v8'
import { typebulbHome } from './paths.js'

// Why a server died, kept under ~/.typebulb/crashes/ (TB-CLI.md). Node prints a fatal error straight to
// the terminal, past startServerLog's tee, and a detached server has no terminal.

const KEEP = 20
// Past this share of the heap's limit a note is kept, since running out of memory runs no JS to write one.
const NEAR = 0.7
const EVERY_MS = 1000

/** Record this process's fatal error, if it has one. Returns a fn that stops recording (a clean shutdown). */
export function recordCrashes(limit = getHeapStatistics().heap_size_limit): () => void {
  const dir = join(typebulbHome(), 'crashes')
  const file = join(dir, `${new Date().toISOString().slice(0, 19).replace(/:/g, '-')}-${process.pid}.log`)
  try {
    mkdirSync(dir, { recursive: true })
    for (const old of readdirSync(dir).sort().slice(0, -KEEP)) unlinkSync(join(dir, old))
  } catch { /* unwritable home, or another server pruning too */ }

  const mb = (bytes: number) => Math.round(bytes / 2 ** 20)
  const record = (what: string, detail: string) => {
    try { writeFileSync(file, `${new Date().toISOString()} ${what}, heap ${mb(process.memoryUsage().heapUsed)} of ${mb(limit)} MB\n${process.argv.slice(2).join(' ')} (in ${process.cwd()})\n\n${detail}\n`) } catch {}
  }
  // The monitor event only watches: Node still prints the error and exits as it would have.
  const onFatal = (err: unknown, origin: string) => record(origin, inspect(err))
  process.on('uncaughtExceptionMonitor', onFatal)

  // Never Node's own fatal-error report: it lists the environment, .env keys included, and its excludeEnv
  // left them in on some runs of Node 22 and 24.
  let near = false
  const forget = () => { if (near) try { rmSync(file, { force: true }) } catch {}; near = false }
  const timer = setInterval(() => {
    if (process.memoryUsage().heapUsed < NEAR * limit) return forget()
    near = true
    record('nearly out of memory', 'This note is removed if memory falls back or the server is stopped, so finding it means the process ended here, most likely out of memory.')
  }, EVERY_MS)
  timer.unref()

  return () => {
    process.off('uncaughtExceptionMonitor', onFatal)
    clearInterval(timer)
    forget()
  }
}

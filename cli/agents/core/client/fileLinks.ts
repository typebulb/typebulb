// The named-file link (TB-Agent-Mirror.md): a file a reply names without its folder. The project says
// which file that is: one opens in the editor, several ask which in a menu at the name.

type Target = { path: string; line?: number }

// A bare name the linkifier took for a domain (`readme.md`: .md is Moldova's): the link's text
// carries no scheme and its href is that text behind the one linkify adds.
export function fuzzyFileName(text: string, href: string): string | undefined {
  return text && href.toLowerCase() === `http://${text}`.toLowerCase() ? text : undefined
}

/** Open the file `t` names. `webHref` is where a name no file answers to goes instead. */
export async function openNamedFile(at: Element, t: Target, webHref?: string) {
  let hits: string[] = []
  try { hits = await tb.server.findFiles(t.path) } catch {}
  if (hits.length === 1) tb.server.openFile(hits[0], t.line)
  else if (hits.length) showMenu(at, t, hits)
  else if (webHref) window.open(webHref, '_blank', 'noopener,noreferrer')
  else showMenu(at, t, await tb.server.findFiles(t.path, true).catch(() => []), t.path)
}

/** Open a cited path. A relative one that is no file is taken as a name: an @mention of a file in
 *  another folder, or one cut short, asks which file instead of doing nothing. */
export async function openCitedFile(at: Element, t: Target) {
  const r = await tb.server.openFile(t.path, t.line).catch(() => undefined)
  if (!r?.ok && !/^(?:[A-Za-z]:|[\\/])/.test(t.path)) void openNamedFile(at, t)
}

let closeMenu: (() => void) | undefined

// Plain DOM, as the names it hangs off are: raw innerHTML the vdom never sees. The filter sits at the
// edge nearest the name (the pills' anchored-edge rule), so the menu reads the same above or below it.
function showMenu(at: Element, t: Target, named: string[], query = '') {
  closeMenu?.()
  const box = document.createElement('div')
  const list = document.createElement('div')
  const input = document.createElement('input')
  box.className = 'file-menu'
  list.className = 'dlg-opts'
  input.className = 'dlg-input dlg-filter'
  input.placeholder = 'Type to filter…'
  input.value = query
  box.append(input, list)

  let rows = named, active = 0, asked = 0
  const close = () => {
    box.remove()
    document.removeEventListener('mousedown', away, true)
    document.removeEventListener('scroll', away, true)
    closeMenu = undefined
  }
  const away = (e: Event) => { if (!box.contains(e.target as Node)) close() }
  const pick = (i: number) => {
    const f = rows[i]
    if (!f) return
    close()
    tb.server.openFile(f, t.line)
  }
  const draw = () => {
    list.replaceChildren(...(rows.length ? rows.map((f, i) => {
      const row = document.createElement('div')
      row.className = i === active ? 'at-row active' : 'at-row'
      row.textContent = row.title = f
      row.addEventListener('mousedown', e => { e.preventDefault(); pick(i) })
      return row
    }) : [Object.assign(document.createElement('div'), { className: 'at-empty', textContent: 'No matches' })]))
    list.querySelector('.active')?.scrollIntoView({ block: 'nearest' })
  }
  input.addEventListener('input', async () => {
    const q = input.value.trim(), mine = ++asked
    const next: string[] = q ? await tb.server.findFiles(q, true).catch(() => []) : named
    if (mine !== asked) return               // a later keystroke already asked
    rows = next; active = 0
    draw()
  })
  input.addEventListener('keydown', e => {
    if (e.key === 'Escape') close()
    else if (e.key === 'Enter') pick(active)
    else if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      if (rows.length) active = (active + (e.key === 'ArrowDown' ? 1 : rows.length - 1)) % rows.length
      draw()
    } else return
    e.preventDefault()
  })

  draw()
  document.body.append(box)
  const r = at.getBoundingClientRect()
  const above = r.bottom + box.offsetHeight > window.innerHeight && r.top > window.innerHeight - r.bottom
  box.classList.toggle('above', above)
  box.style.left = `${Math.max(8, Math.min(r.left, window.innerWidth - box.offsetWidth - 8))}px`
  if (above) box.style.bottom = `${window.innerHeight - r.top + 4}px`
  else box.style.top = `${r.bottom + 4}px`
  input.focus()
  document.addEventListener('mousedown', away, true)
  document.addEventListener('scroll', away, true)
  closeMenu = close
}

// ── a backticked name: drawn as a link once the project has a file by it ──

// A relative path or bare name ending in an extension, with an optional `:line`. Shape only: the
// server says which of these are files.
const FILE_NAME = /^(?![A-Za-z]:|[\\/])[^\s:*?"<>|`]*[\w-]\.[A-Za-z]\w{0,7}(?::\d+){0,2}$/
const NEGATIVE_MS = 15_000     // a name with no file is asked again after this: the agent may have just written it

const known = new Map<string, { file: boolean; at: number }>()
let asking: Set<string> | undefined

/** Mark the code spans under `root` that name a project file; the click route is onMarkdownClick's. */
export function markFileRefs(root: ParentNode) {
  for (const code of root.querySelectorAll('code')) {
    const name = code.textContent ?? ''
    if (code.closest('pre, a') || !FILE_NAME.test(name)) continue
    const path = name.replace(/(?::\d+){1,2}$/, '')
    const k = known.get(path)
    if (k?.file) code.classList.add('file-ref')
    else if (!k || Date.now() - k.at > NEGATIVE_MS) ask(path)
  }
}

// One request for every name the mounts of a tick turn up (a session load mounts hundreds).
function ask(path: string) {
  if (!asking) { asking = new Set(); setTimeout(flush, 100) }
  asking.add(path)
}

async function flush() {
  const names = [...asking!]
  asking = undefined
  let files: string[]
  try { files = await tb.server.knownFiles(names) } catch { return }
  const yes = new Set(files), at = Date.now()
  for (const n of names) known.set(n, { file: yes.has(n), at })
  if (files.length) markFileRefs(document)
}

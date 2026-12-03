// File-name matching shared by the composer's pickers (client) and the mirror's file links (server).

// Ranked substring filter shared by the '/' palette, @-picker, and select dialog: keep items whose
// rank ≥ 0, ascending; lower rank sorts first, -1 = no match.
export function rankFilter<T>(items: T[], rank: (item: T) => number, limit?: number): T[] {
  const ranked = items.map(item => ({ item, rank: rank(item) })).filter(x => x.rank >= 0)
  ranked.sort((a, b) => a.rank - b.rank)
  return (limit ? ranked.slice(0, limit) : ranked).map(x => x.item)
}

// Substring match on the path, case-insensitive; rank basename matches first.
export function pathRank(query: string): (file: string) => number {
  const q = query.toLowerCase()
  return f => {
    const pathIdx = f.toLowerCase().indexOf(q)
    if (pathIdx === -1) return -1
    const baseIdx = f.slice(f.lastIndexOf('/') + 1).toLowerCase().indexOf(q)
    return baseIdx === -1 ? 1000 + pathIdx : baseIdx
  }
}

const nameKey = (name: string) => name.replace(/\\/g, '/').replace(/^\.\//, '').toLowerCase()

// The files a name written in prose can mean: the one at that path, and any whose path ends in it on
// a folder boundary (`readme.md`, `src/servers.ts`). Case-insensitive, either slash.
export function namedFiles(files: string[], name: string): string[] {
  const n = nameKey(name)
  if (!n) return []
  return files.filter(f => { const l = f.toLowerCase(); return l === n || l.endsWith('/' + n) })
}

// namedFiles as a yes/no over many names: every path suffix, indexed once.
export function nameIndex(files: string[]): (name: string) => boolean {
  const suffixes = new Set<string>()
  for (const f of files) {
    const l = f.toLowerCase()
    suffixes.add(l)
    for (let i = l.indexOf('/'); i >= 0; i = l.indexOf('/', i + 1)) suffixes.add(l.slice(i + 1))
  }
  return name => suffixes.has(nameKey(name))
}

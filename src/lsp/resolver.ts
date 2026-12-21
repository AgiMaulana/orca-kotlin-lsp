import { execFile } from 'node:child_process'
import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import type { SymbolItem } from '../protocol.ts'

const IGNORED_DIRS = new Set([
  '.git',
  '.gradle',
  '.idea',
  'build',
  'node_modules',
  '.cxx',
  '.kotlin'
])

const BINARY_EXTENSIONS = new Set([
  '.png', '.jpg', '.jpeg', '.gif', '.webp', '.bmp', '.ico', '.svgz',
  '.pdf', '.zip', '.gz', '.tar', '.bz2', '.7z', '.xz',
  '.jar', '.aar', '.war', '.so', '.dylib', '.dll', '.exe', '.o', '.a',
  '.class', '.dex', '.ap_', '.apk', '.aab', '.hprof',
  '.ttf', '.otf', '.woff', '.woff2', '.eot',
  '.mp3', '.mp4', '.mov', '.avi', '.mkv', '.wav', '.ogg', '.webm',
  '.keystore', '.jks', '.p12', '.bin', '.db', '.sqlite', '.sqlite3'
])

const MAX_TEXT_FILE_BYTES = 1_048_576
const MAX_MATCHES_PER_FILE = 10
const TEXT_SEARCH_DEADLINE_MS = 1_500
const TEXT_SEARCH_TIMEOUT_MS = 2_500
const TEXT_SEARCH_MAX_BUFFER = 4 * 1024 * 1024

export interface ResolveMatch {
  path: string
  relativePath: string
  confidence: 'exact' | 'symbol' | 'package'
}

interface WorkspaceIndex {
  files: string[]
  byPackageSuffix: Map<string, string[]>
  builtAt: number
}

const indexCache = new Map<string, WorkspaceIndex>()
const INDEX_TTL_MS = 60_000

/**
 * Orca's custom editor frame intentionally does not receive the open file's path.
 * This resolver maps Kotlin document content back to its exact workspace file path
 * using `package` directory suffix + top-level declarations + content hash.
 */
export function resolveKotlinFile(workspaceRoot: string, text: string): ResolveMatch | null {
  const root = path.resolve(workspaceRoot)
  const idx = getOrBuildIndex(root)
  const targetHash = sha256(text)

  const pkg = extractPackage(text)
  const pkgSuffix = pkg ? pkg.replace(/\./g, path.sep) : null
  const symbols = extractTopLevelSymbols(text)

  // Candidate narrowing: prefer files whose directory ends with the package path
  let candidates: string[] = []
  if (pkgSuffix) {
    candidates = idx.byPackageSuffix.get(pkgSuffix) || []
  }

  // Pass 1: exact content hash match among package candidates
  const exactInPkg = findExactHash(candidates, targetHash)
  if (exactInPkg) {
    return {
      path: exactInPkg,
      relativePath: path.relative(root, exactInPkg),
      confidence: 'exact'
    }
  }

  // Pass 2: filename matches one of the top-level symbols inside package candidates
  if (symbols.length > 0 && candidates.length > 0) {
    const symbolSet = new Set(symbols.map((s) => `${s}.kt`))
    const byName = candidates.filter((f) => symbolSet.has(path.basename(f)))
    if (byName.length === 1) {
      return {
        path: byName[0],
        relativePath: path.relative(root, byName[0]),
        confidence: 'symbol'
      }
    }
    if (byName.length > 1) {
      const best = pickMostSimilar(byName, text)
      if (best) {
        return {
          path: best,
          relativePath: path.relative(root, best),
          confidence: 'symbol'
        }
      }
    }
  }

  // Pass 3: full scan by top-level symbol filename (handles edits or non-matching package dir)
  if (symbols.length > 0) {
    const symbolSet = new Set(symbols.map((s) => `${s}.kt`))
    const matching = idx.files.filter((f) => symbolSet.has(path.basename(f)))
    const exactMatch = findExactHash(matching, targetHash)
    if (exactMatch) {
      return {
        path: exactMatch,
        relativePath: path.relative(root, exactMatch),
        confidence: 'exact'
      }
    }
    if (matching.length === 1) {
      return {
        path: matching[0],
        relativePath: path.relative(root, matching[0]),
        confidence: 'symbol'
      }
    }
    if (matching.length > 1) {
      const best = pickMostSimilar(matching, text)
      if (best) {
        return {
          path: best,
          relativePath: path.relative(root, best),
          confidence: 'symbol'
        }
      }
    }
  }

  // Pass 4: best similarity in package candidates (for unsaved edits)
  if (candidates.length > 0) {
    const best = pickMostSimilar(candidates, text)
    if (best) {
      return {
        path: best,
        relativePath: path.relative(root, best),
        confidence: 'package'
      }
    }
  }

  // Pass 5: exact content hash across all .kt / .kts files in the workspace
  // (handles Gradle scripts like build.gradle.kts, files without a package declaration,
  // or files outside standard /kotlin/ or /java/ source roots).
  // Pre-filter by file size so we only read a handful of files even in 7,000-file repos.
  const exactAny = findExactHash(idx.files, targetHash, text)
  if (exactAny) {
    return {
      path: exactAny,
      relativePath: path.relative(root, exactAny),
      confidence: 'exact'
    }
  }

  return null
}

export function invalidateWorkspaceIndex(workspaceRoot: string): void {
  indexCache.delete(path.resolve(workspaceRoot))
}

const DECL_LINE_RE =
  /^\s*(?:(?:public|internal|private|protected|abstract|open|final|sealed|data|value|enum|annotation|expect|actual|inline|noinline|crossinline|suspend|override|operator|infix|tailrec|external|const|lateinit|companion)\s+)*(class|interface|object|fun|typealias)\s+(?:<[^>]+>\s+)?(?:[A-Za-z0-9_.*<>,?\s]+\.)?([A-Za-z_][A-Za-z0-9_]*)/

function declKindToLspKind(keyword: string): number {
  switch (keyword) {
    case 'interface':
      return 11
    case 'fun':
      return 12
    case 'object':
      return 19
    default:
      return 5 // Class / typealias
  }
}

function matchesCamelCase(name: string, query: string): boolean {
  let qi = 0
  for (let i = 0; i < name.length && qi < query.length; i++) {
    const ch = name[i]
    const qch = query[qi]
    if (ch.toLowerCase() === qch.toLowerCase()) {
      const isBoundary =
        i === 0 ||
        (ch >= 'A' && ch <= 'Z') ||
        name[i - 1] === '_' ||
        (qi > 0 && name[i - 1].toLowerCase() === query[qi - 1].toLowerCase())
      if (isBoundary) {
        qi++
      }
    }
  }
  return qi === query.length
}

function scoreSymbolName(name: string, query: string, lowerQuery: string): number {
  if (!name) return 0
  if (name === query) return 100
  const lowerName = name.toLowerCase()
  if (lowerName === lowerQuery) return 95
  if (name.startsWith(query)) return 90
  if (lowerName.startsWith(lowerQuery)) return 85
  if (lowerName.includes(lowerQuery)) return 70
  if (query.length >= 2 && /[A-Z]/.test(query) && matchesCamelCase(name, query)) return 60
  return 0
}

type ScoredSymbol = SymbolItem & { _score: number }

function scanFileSymbols(
  filePath: string,
  relativePath: string,
  query: string,
  lowerQuery: string,
  allowCamelScan: boolean
): ScoredSymbol[] {
  let content: string
  try {
    content = fs.readFileSync(filePath, 'utf8')
  } catch {
    return []
  }

  if (!allowCamelScan && !content.toLowerCase().includes(lowerQuery)) {
    return []
  }

  const found: ScoredSymbol[] = []
  const lines = content.split(/\r?\n/)
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]
    const m = DECL_LINE_RE.exec(line)
    if (!m) continue
    const keyword = m[1]
    const name = m[2]
    const score = scoreSymbolName(name, query, lowerQuery)
    if (score <= 0) continue
    const col = line.indexOf(name)
    found.push({
      name,
      kind: declKindToLspKind(keyword),
      path: filePath,
      relativePath,
      line: i,
      character: col >= 0 ? col : 0,
      endLine: i,
      endCharacter: (col >= 0 ? col : 0) + name.length,
      _score: score
    })
  }
  return found
}

/**
 * Fast local Kotlin symbol search used as a fallback when `kotlin-lsp` is still starting,
 * indexing Gradle, or returns an empty `workspace/symbol` result.
 */
export function searchWorkspaceSymbolsFallback(
  workspaceRoot: string,
  query: string,
  limit = 40
): SymbolItem[] {
  const trimmed = query.trim()
  if (trimmed.length < 2) return []

  const root = path.resolve(workspaceRoot)
  const idx = getOrBuildIndex(root)
  const lowerQuery = trimmed.toLowerCase()
  const allowCamelScan = /[A-Z]/.test(trimmed)

  const filenameMatched: Array<{ file: string; stem: string; score: number }> = []
  const remaining: string[] = []

  for (const file of idx.files) {
    const stem = path.basename(file, path.extname(file))
    const score = scoreSymbolName(stem, trimmed, lowerQuery)
    if (score > 0) {
      filenameMatched.push({ file, stem, score })
    } else {
      remaining.push(file)
    }
  }

  filenameMatched.sort((a, b) => b.score - a.score || a.stem.length - b.stem.length)

  const results: ScoredSymbol[] = []
  const seen = new Set<string>()
  const pushUnique = (item: ScoredSymbol) => {
    const key = `${item.path}:${item.line}:${item.name}`
    if (seen.has(key)) return
    seen.add(key)
    results.push(item)
  }

  // Pass 1: declarations inside files whose filename matches the query
  for (const entry of filenameMatched) {
    const rel = path.relative(root, entry.file)
    const decls = scanFileSymbols(entry.file, rel, trimmed, lowerQuery, allowCamelScan)
    if (decls.length > 0) {
      for (const d of decls) pushUnique(d)
    } else {
      pushUnique({
        name: entry.stem,
        kind: 5,
        path: entry.file,
        relativePath: rel,
        line: 0,
        character: 0,
        endLine: 0,
        endCharacter: 0,
        _score: Math.max(1, entry.score - 10)
      })
    }
    if (results.length >= limit * 2) break
  }

  // Pass 2: scan remaining files within a bounded time budget if we still need more hits
  if (results.length < limit) {
    const deadline = Date.now() + 500
    for (let i = 0; i < remaining.length; i++) {
      if ((i & 31) === 0 && Date.now() > deadline) break
      const file = remaining[i]
      const rel = path.relative(root, file)
      const decls = scanFileSymbols(file, rel, trimmed, lowerQuery, false)
      for (const d of decls) pushUnique(d)
      if (results.length >= limit * 2) break
    }
  }

  results.sort(
    (a, b) =>
      b._score - a._score ||
      a.name.length - b.name.length ||
      a.relativePath.localeCompare(b.relativePath) ||
      a.line - b.line
  )

  return results.slice(0, limit).map(({ _score: _ignored, ...item }) => item)
}

function buildTextPreview(line: string, query: string, maxLen = 160): string {
  const trimmedStart = line.length - line.trimStart().length
  const trimmed = line.trim()
  if (trimmed.length <= maxLen) return trimmed
  const matchInLine = line.toLowerCase().indexOf(query.toLowerCase())
  const matchPos = matchInLine >= 0 ? Math.max(0, matchInLine - trimmedStart) : 0
  if (matchPos + query.length <= maxLen) {
    return `${trimmed.slice(0, maxLen - 1)}…`
  }
  const half = Math.max(0, Math.floor((maxLen - query.length) / 2))
  const start = Math.max(0, Math.min(matchPos - half, trimmed.length - maxLen))
  const end = Math.min(trimmed.length, start + maxLen)
  const prefix = start > 0 ? '…' : ''
  const suffix = end < trimmed.length ? '…' : ''
  return `${prefix}${trimmed.slice(start, end)}${suffix}`
}

function makeTextMatchItem(
  root: string,
  relPath: string,
  lineNumber0: number,
  lineText: string,
  query: string
): SymbolItem {
  const cleanLine = lineText.replace(/\r$/, '')
  const col = cleanLine.toLowerCase().indexOf(query.toLowerCase())
  const startChar = col >= 0 ? col : 0
  const absPath = path.isAbsolute(relPath) ? path.resolve(relPath) : path.resolve(root, relPath)
  const normalizedRel = path.relative(root, absPath).split(path.sep).join('/')
  const preview = buildTextPreview(cleanLine, query)
  return {
    name: path.basename(absPath),
    kind: 1, // File
    path: absPath,
    relativePath: normalizedRel,
    line: lineNumber0,
    character: startChar,
    endLine: lineNumber0,
    endCharacter: startChar + query.length,
    source: 'text',
    preview
  }
}

interface ExecResult {
  code: number | null
  stdout: string
  notFound: boolean
}

function runCommand(cmd: string, args: string[], cwd: string): Promise<ExecResult> {
  return new Promise((resolve) => {
    execFile(
      cmd,
      args,
      {
        cwd,
        timeout: TEXT_SEARCH_TIMEOUT_MS,
        maxBuffer: TEXT_SEARCH_MAX_BUFFER,
        encoding: 'utf8',
        windowsHide: true
      },
      (err, stdout) => {
        if (!err) {
          resolve({ code: 0, stdout: String(stdout ?? ''), notFound: false })
          return
        }
        const errObj = err as NodeJS.ErrnoException & { code?: string | number; status?: number }
        if (errObj.code === 'ENOENT') {
          resolve({ code: null, stdout: '', notFound: true })
          return
        }
        const exitCode = typeof errObj.code === 'number' ? errObj.code : null
        resolve({ code: exitCode, stdout: String(stdout ?? ''), notFound: false })
      }
    )
  })
}

async function searchTextWithRipgrep(
  root: string,
  query: string,
  limit: number
): Promise<SymbolItem[] | null> {
  const args = [
    '--json',
    '--no-config',
    '--hidden',
    '--glob', '!.git',
    '--glob', '!.gradle',
    '--glob', '!.idea',
    '--glob', '!build',
    '--glob', '!node_modules',
    '--glob', '!.cxx',
    '--glob', '!.kotlin',
    '--max-count', String(MAX_MATCHES_PER_FILE),
    '--max-filesize', '1M',
    '-F',
    '-i',
    '-e', query,
    '--',
    '.'
  ]
  const res = await runCommand('rg', args, root)
  if (res.notFound) return null
  // rg exit code: 0 = matches, 1 = no matches, anything else = error
  if (res.code === 1) return []
  if (res.code !== 0 && !res.stdout) return null

  const items: SymbolItem[] = []
  const lines = res.stdout.split('\n')
  for (const raw of lines) {
    if (!raw) continue
    try {
      const evt = JSON.parse(raw) as {
        type?: string
        data?: {
          path?: { text?: string }
          lines?: { text?: string }
          line_number?: number
        }
      }
      if (evt.type !== 'match') continue
      const fileRel = evt.data?.path?.text
      const lineNum = evt.data?.line_number
      const lineText = evt.data?.lines?.text ?? ''
      if (!fileRel || typeof lineNum !== 'number') continue
      items.push(makeTextMatchItem(root, fileRel, Math.max(0, lineNum - 1), lineText.replace(/\n$/, ''), query))
      if (items.length >= limit) break
    } catch {
      // ignore malformed lines
    }
  }
  return items
}

async function searchTextWithGitGrep(
  root: string,
  query: string,
  limit: number
): Promise<SymbolItem[] | null> {
  const args = [
    'grep',
    '-n',
    '-I',
    '-i',
    '-F',
    '-z',
    '--max-count', String(MAX_MATCHES_PER_FILE),
    '-e', query,
    '--',
    '.'
  ]
  const res = await runCommand('git', args, root)
  if (res.notFound) return null
  // git grep exit code: 0 = matches, 1 = no matches, 128/other = error (e.g. not a git repo)
  if (res.code === 1) return []
  if (res.code !== 0 && !res.stdout) return null

  const items: SymbolItem[] = []
  const rows = res.stdout.split('\n')
  for (const row of rows) {
    if (!row) continue
    const firstNul = row.indexOf('\0')
    if (firstNul === -1) continue
    const secondNul = row.indexOf('\0', firstNul + 1)
    if (secondNul === -1) continue
    const fileRel = row.slice(0, firstNul)
    const lineStr = row.slice(firstNul + 1, secondNul)
    const lineText = row.slice(secondNul + 1)
    const lineNum = Number.parseInt(lineStr, 10)
    if (!fileRel || !Number.isFinite(lineNum)) continue
    items.push(makeTextMatchItem(root, fileRel, Math.max(0, lineNum - 1), lineText, query))
    if (items.length >= limit) break
  }
  return items
}

export function searchWorkspaceTextFallback(
  workspaceRoot: string,
  query: string,
  limit = 40
): SymbolItem[] {
  const trimmed = query.trim()
  if (trimmed.length < 2) return []

  const root = path.resolve(workspaceRoot)
  const lowerQuery = trimmed.toLowerCase()
  const deadline = Date.now() + TEXT_SEARCH_DEADLINE_MS
  const items: SymbolItem[] = []
  let stopped = false

  const walk = (dir: string) => {
    if (stopped || Date.now() > deadline) {
      stopped = true
      return
    }
    let entries: fs.Dirent[]
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true })
    } catch {
      return
    }
    for (const entry of entries) {
      if (stopped || items.length >= limit) {
        stopped = true
        return
      }
      if (entry.isDirectory()) {
        if (!IGNORED_DIRS.has(entry.name)) {
          walk(path.join(dir, entry.name))
        }
        continue
      }
      if (!entry.isFile()) continue
      const ext = path.extname(entry.name).toLowerCase()
      if (BINARY_EXTENSIONS.has(ext)) continue
      const full = path.join(dir, entry.name)
      try {
        const stat = fs.statSync(full)
        if (stat.size === 0 || stat.size > MAX_TEXT_FILE_BYTES) continue
        const buf = fs.readFileSync(full)
        const probeEnd = Math.min(buf.length, 4096)
        if (buf.subarray(0, probeEnd).includes(0)) continue
        const content = buf.toString('utf8')
        if (!content.toLowerCase().includes(lowerQuery)) continue
        const rel = path.relative(root, full)
        const lines = content.split(/\r?\n/)
        let fileHits = 0
        for (let i = 0; i < lines.length; i++) {
          if (lines[i].toLowerCase().includes(lowerQuery)) {
            items.push(makeTextMatchItem(root, rel, i, lines[i], trimmed))
            fileHits++
            if (items.length >= limit || fileHits >= MAX_MATCHES_PER_FILE) break
          }
        }
      } catch {
        // ignore unreadable files
      }
    }
  }

  walk(root)
  return items
}

/**
 * Literal case-insensitive text search across workspace files (including hidden config
 * like `.github/workflows/*.yml`, Gradle scripts, docs, and source files).
 * Prefers ripgrep (`rg`), then `git grep`, then a bounded Node.js walk.
 */
export async function searchWorkspaceText(
  workspaceRoot: string,
  query: string,
  limit = 40
): Promise<SymbolItem[]> {
  const trimmed = query.trim()
  if (trimmed.length < 2) return []
  const root = path.resolve(workspaceRoot)

  const rgHits = await searchTextWithRipgrep(root, trimmed, limit)
  if (rgHits !== null) return rgHits

  const gitHits = await searchTextWithGitGrep(root, trimmed, limit)
  if (gitHits !== null) return gitHits

  return searchWorkspaceTextFallback(root, trimmed, limit)
}

/**
 * Combines symbol results and text matches, deduplicating any text match on the
 * same file and line as a symbol result.
 */
export function mergeSymbolAndTextResults(
  symbolItems: SymbolItem[],
  textItems: SymbolItem[]
): SymbolItem[] {
  const seen = new Set<string>()
  const merged: SymbolItem[] = []
  for (const sym of symbolItems) {
    const normalized: SymbolItem = sym.source ? sym : { ...sym, source: 'symbol' }
    seen.add(`${path.resolve(normalized.path)}:${normalized.line}`)
    merged.push(normalized)
  }
  for (const item of textItems) {
    const key = `${path.resolve(item.path)}:${item.line}`
    if (seen.has(key)) continue
    seen.add(key)
    merged.push(item.source ? item : { ...item, source: 'text' })
  }
  return merged
}

function getOrBuildIndex(root: string): WorkspaceIndex {
  const cached = indexCache.get(root)
  if (cached && Date.now() - cached.builtAt < INDEX_TTL_MS) {
    return cached
  }
  const files: string[] = []
  const byPackageSuffix = new Map<string, string[]>()

  const walk = (dir: string) => {
    let entries: fs.Dirent[]
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true })
    } catch {
      return
    }
    for (const entry of entries) {
      if (entry.isDirectory()) {
        if (!IGNORED_DIRS.has(entry.name)) {
          walk(path.join(dir, entry.name))
        }
      } else if (entry.isFile() && (entry.name.endsWith('.kt') || entry.name.endsWith('.kts'))) {
        const full = path.join(dir, entry.name)
        files.push(full)
        // Index by path segments after /kotlin/ or /java/
        const dirName = path.dirname(full)
        for (const marker of [`${path.sep}kotlin${path.sep}`, `${path.sep}java${path.sep}`]) {
          const idx = dirName.lastIndexOf(marker)
          if (idx !== -1) {
            const suffix = dirName.slice(idx + marker.length)
            let list = byPackageSuffix.get(suffix)
            if (!list) {
              list = []
              byPackageSuffix.set(suffix, list)
            }
            list.push(full)
            break
          }
        }
      }
    }
  }

  walk(root)
  const index: WorkspaceIndex = { files, byPackageSuffix, builtAt: Date.now() }
  indexCache.set(root, index)
  return index
}

function extractPackage(text: string): string | null {
  const m = text.match(/^\s*package\s+([a-zA-Z0-9_.]+)/m)
  return m ? m[1] : null
}

function extractTopLevelSymbols(text: string): string[] {
  const re =
    /^(?:(?:public|internal|private|abstract|open|final|sealed|data|value|enum|annotation|expect|actual|inline|suspend|fun)\s+)*(?:class|interface|object|fun)\s+(?:<[^>]+>\s+)?([A-Za-z_][A-Za-z0-9_]*)/gm
  const out: string[] = []
  let m: RegExpExecArray | null
  while ((m = re.exec(text)) !== null) {
    out.push(m[1])
  }
  return out
}

function findExactHash(files: string[], targetHash: string, targetText?: string): string | null {
  const expectedBytes = targetText !== undefined ? Buffer.byteLength(targetText, 'utf8') : null
  const lineCountTolerance = targetText !== undefined ? (targetText.match(/\n/g)?.length ?? 0) + 16 : 0

  for (const file of files) {
    try {
      if (expectedBytes !== null) {
        const size = fs.statSync(file).size
        if (Math.abs(size - expectedBytes) > lineCountTolerance) continue
      }
      const content = fs.readFileSync(file, 'utf8')
      if (sha256(content) === targetHash) return file
    } catch {
      // ignore
    }
  }
  return null
}

function pickMostSimilar(files: string[], targetText: string): string | null {
  const targetLines = new Set(
    targetText
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter((l) => l.length > 4)
  )
  if (targetLines.size === 0) return files[0] || null

  let bestFile: string | null = null
  let bestScore = -1
  for (const file of files) {
    try {
      const content = fs.readFileSync(file, 'utf8')
      let overlap = 0
      for (const line of content.split(/\r?\n/)) {
        if (targetLines.has(line.trim())) overlap++
      }
      if (overlap > bestScore) {
        bestScore = overlap
        bestFile = file
      }
    } catch {
      // ignore
    }
  }
  return bestScore > 0 ? bestFile : null
}

function sha256(text: string): string {
  const normalized = text.includes('\r\n') ? text.replace(/\r\n/g, '\n') : text
  return crypto.createHash('sha256').update(normalized).digest('hex')
}

import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'

const IGNORED_DIRS = new Set([
  '.git',
  '.gradle',
  '.idea',
  'build',
  'node_modules',
  '.cxx',
  '.kotlin'
])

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

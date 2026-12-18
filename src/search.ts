export interface SearchOptions {
  matchCase: boolean
  wholeWord: boolean
  regex: boolean
  scope?: { from: number; to: number } | null
}

export interface SearchMatch {
  from: number
  to: number
}

export interface SearchResult {
  matches: SearchMatch[]
  error: string | null
  truncated: boolean
}

const MAX_MATCHES = 50_000
const WORD_CHAR_RE = /[A-Za-z0-9_]/

function escapeRegExp(literal: string): string {
  return literal.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

function isWordBoundaryValid(doc: string, from: number, to: number): boolean {
  if (from >= to) return false
  const firstChar = doc[from]
  const lastChar = doc[to - 1]
  if (WORD_CHAR_RE.test(firstChar) && from > 0 && WORD_CHAR_RE.test(doc[from - 1])) {
    return false
  }
  if (WORD_CHAR_RE.test(lastChar) && to < doc.length && WORD_CHAR_RE.test(doc[to])) {
    return false
  }
  return true
}

export function buildSearchRegExp(
  query: string,
  opts: Pick<SearchOptions, 'matchCase' | 'regex'>
): { regex: RegExp | null; error: string | null } {
  if (!query) return { regex: null, error: null }
  const source = opts.regex ? query : escapeRegExp(query)
  const flags = opts.matchCase ? 'g' : 'gi'
  try {
    return { regex: new RegExp(source, flags), error: null }
  } catch (err) {
    return {
      regex: null,
      error: err instanceof Error ? err.message : 'Invalid regular expression'
    }
  }
}

export function findMatches(doc: string, query: string, opts: SearchOptions): SearchResult {
  if (!query) {
    return { matches: [], error: null, truncated: false }
  }

  const { regex, error } = buildSearchRegExp(query, opts)
  if (!regex || error) {
    return { matches: [], error, truncated: false }
  }

  const scopeFrom = opts.scope ? Math.max(0, Math.min(opts.scope.from, doc.length)) : 0
  const scopeTo = opts.scope ? Math.max(scopeFrom, Math.min(opts.scope.to, doc.length)) : doc.length
  const target = scopeFrom === 0 && scopeTo === doc.length ? doc : doc.slice(scopeFrom, scopeTo)

  const matches: SearchMatch[] = []
  let truncated = false
  let m: RegExpExecArray | null

  while ((m = regex.exec(target)) !== null) {
    const len = m[0].length
    const from = scopeFrom + m.index
    const to = from + len

    if (len === 0) {
      regex.lastIndex += 1
      if (regex.lastIndex > target.length) break
      continue
    }

    if (!opts.wholeWord || isWordBoundaryValid(doc, from, to)) {
      matches.push({ from, to })
      if (matches.length >= MAX_MATCHES) {
        truncated = true
        break
      }
    }
  }

  return { matches, error: null, truncated }
}

export function applyPreserveCase(source: string, replacement: string): string {
  if (!source || !replacement) return replacement

  const letters = source.replace(/[^A-Za-z]/g, '')
  if (!letters) return replacement

  if (letters === letters.toUpperCase() && letters !== letters.toLowerCase()) {
    return replacement.toUpperCase()
  }
  if (letters === letters.toLowerCase()) {
    return replacement.toLowerCase()
  }
  const firstLetterIdx = source.search(/[A-Za-z]/)
  if (firstLetterIdx >= 0 && source[firstLetterIdx] === source[firstLetterIdx].toUpperCase()) {
    const rest = source.slice(firstLetterIdx + 1)
    if (rest === rest.toLowerCase()) {
      return replacement.charAt(0).toUpperCase() + replacement.slice(1).toLowerCase()
    }
    return replacement.charAt(0).toUpperCase() + replacement.slice(1)
  }
  return replacement
}

export function computeReplacement(
  matchedText: string,
  query: string,
  replacement: string,
  opts: Pick<SearchOptions, 'matchCase' | 'regex'> & { preserveCase: boolean }
): string {
  let result = replacement
  if (opts.regex && query) {
    try {
      const re = new RegExp(query, opts.matchCase ? '' : 'i')
      result = matchedText.replace(re, replacement)
    } catch {
      result = replacement
    }
  }
  if (opts.preserveCase && !opts.regex) {
    return applyPreserveCase(matchedText, result)
  }
  return result
}

export function findNearestMatchIndex(matches: readonly SearchMatch[], cursorPos: number): number {
  if (matches.length === 0) return -1
  for (let i = 0; i < matches.length; i++) {
    if (matches[i].from >= cursorPos) return i
  }
  return 0
}

export function stepMatchIndex(
  total: number,
  currentIndex: number,
  delta: 1 | -1
): number {
  if (total <= 0) return -1
  if (currentIndex < 0 || currentIndex >= total) {
    return delta > 0 ? 0 : total - 1
  }
  return (currentIndex + delta + total) % total
}

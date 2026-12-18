import type { LocationItem } from './protocol.ts'

export interface CursorSymbolPosition {
  line: number
  character: number
  word: string
  wordStart: number
  wordEnd: number
}

export type SmartNavigationDecision =
  | { action: 'navigate'; target: LocationItem; source: 'definitions' | 'references' | 'callers' }
  | { action: 'peek'; tab: 'definitions' | 'references' | 'callers'; locations: LocationItem[] }
  | { action: 'none' }

/**
 * Returns true if `loc` points to the exact symbol the cursor is already on
 * (for example when `kotlin-lsp` returns the declaration itself for `textDocument/definition`
 * while the cursor is already on that declaration).
 */
export function isSameSymbolLocation(
  loc: LocationItem,
  currentPath: string,
  pos: CursorSymbolPosition
): boolean {
  if (loc.path !== currentPath) return false
  if (loc.line !== pos.line) return false
  if (pos.character >= loc.character && pos.character <= loc.endCharacter) return true
  if (loc.character >= pos.wordStart && loc.character <= pos.wordEnd) return true
  return false
}

export function filterOtherLocations(
  locations: LocationItem[],
  currentPath: string,
  pos: CursorSymbolPosition
): LocationItem[] {
  return locations.filter((loc) => !isSameSymbolLocation(loc, currentPath, pos))
}

/**
 * Android Studio / IntelliJ "Go to Declaration or Usages" decision:
 * 1. If external definition(s) exist: jump directly if 1, or show peek list if >1.
 * 2. Otherwise (cursor is already on the declaration, or no definition):
 *    fall back to usages — jump directly if 1, or show peek list if >1.
 * 3. If usages are empty, fall back to incoming callers — jump if 1, or show peek if >1.
 */
export function decideSmartNavigation(params: {
  currentPath: string
  pos: CursorSymbolPosition
  definitions: LocationItem[]
  references?: LocationItem[]
  callers?: LocationItem[]
}): SmartNavigationDecision {
  const externalDefs = filterOtherLocations(params.definitions, params.currentPath, params.pos)
  if (externalDefs.length === 1) {
    return { action: 'navigate', target: externalDefs[0], source: 'definitions' }
  }
  if (externalDefs.length > 1) {
    return { action: 'peek', tab: 'definitions', locations: externalDefs }
  }

  const usages = filterOtherLocations(params.references ?? [], params.currentPath, params.pos)
  if (usages.length === 1) {
    return { action: 'navigate', target: usages[0], source: 'references' }
  }
  if (usages.length > 1) {
    return { action: 'peek', tab: 'references', locations: usages }
  }

  const callers = filterOtherLocations(params.callers ?? [], params.currentPath, params.pos)
  if (callers.length === 1) {
    return { action: 'navigate', target: callers[0], source: 'callers' }
  }
  if (callers.length > 1) {
    return { action: 'peek', tab: 'callers', locations: callers }
  }

  return { action: 'none' }
}

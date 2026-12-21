import {
  bracketMatching,
  Compartment,
  crosshairCursor,
  Decoration,
  defaultKeymap,
  drawSelection,
  dropCursor,
  EditorState,
  EditorView,
  foldGutter,
  foldKeymap,
  highlightActiveLine,
  highlightActiveLineGutter,
  highlightSelectionMatches,
  highlightSpecialChars,
  HighlightStyle,
  history,
  historyKeymap,
  hoverTooltip,
  indentOnInput,
  indentWithTab,
  keymap,
  kotlin,
  lineNumbers,
  lintGutter,
  rectangularSelection,
  setDiagnostics,
  StateEffect,
  StateField,
  StreamLanguage,
  syntaxHighlighting,
  tags
} from './vendor/codemirror.js'
import type {
  DiagnosticItem,
  FilesUpdatedEvent,
  LocationItem,
  LspStatusSnapshot,
  PendingNavigation,
  RefactorPreview,
  SafeDeletePlanResponse
} from '../src/protocol.ts'
import {
  decideSmartNavigation,
  filterOtherLocations,
  type CursorSymbolPosition
} from '../src/navigation.ts'
import {
  computeReplacement,
  findMatches,
  findNearestMatchIndex,
  stepMatchIndex,
  type SearchMatch
} from '../src/search.ts'

type PeekTab = 'definitions' | 'references' | 'callers' | 'implementations'

interface SymbolInspectionState {
  key: string
  symbol: string
  ready: boolean
  indexing: boolean
  definitions: LocationItem[]
  references: LocationItem[]
  callers: LocationItem[]
  implementations: LocationItem[]
}

const statusDot = document.getElementById('status-dot') as HTMLElement
const filePathEl = document.getElementById('file-path') as HTMLElement
const editorHost = document.getElementById('editor') as HTMLElement
const toastEl = document.getElementById('toast') as HTMLElement
const peekDrawer = document.getElementById('peek') as HTMLElement
const peekSymbol = document.getElementById('peek-symbol') as HTMLElement
const peekList = document.getElementById('peek-list') as HTMLElement
const peekClose = document.getElementById('peek-close') as HTMLButtonElement
const btnDef = document.getElementById('btn-def') as HTMLButtonElement
const btnRefs = document.getElementById('btn-refs') as HTMLButtonElement
const btnCalls = document.getElementById('btn-calls') as HTMLButtonElement
const btnImpl = document.getElementById('btn-impl') as HTMLButtonElement
const countDef = document.getElementById('count-def') as HTMLElement
const countRefs = document.getElementById('count-refs') as HTMLElement
const countCalls = document.getElementById('count-calls') as HTMLElement
const countImpl = document.getElementById('count-impl') as HTMLElement
const btnRefactor = document.getElementById('btn-refactor') as HTMLButtonElement
const btnNavBack = document.getElementById('btn-nav-back') as HTMLButtonElement
const btnNavForward = document.getElementById('btn-nav-forward') as HTMLButtonElement
const contextMenuEl = document.getElementById('context-menu') as HTMLElement
const refactorPopupEl = document.getElementById('refactor-popup') as HTMLElement
const refactorPopupListEl = document.getElementById('refactor-popup-list') as HTMLElement
const refactorModalEl = document.getElementById('refactor-modal') as HTMLElement
const modalTitleEl = document.getElementById('modal-title') as HTMLElement
const modalCloseBtn = document.getElementById('modal-close') as HTMLButtonElement
const modalBodyEl = document.getElementById('modal-body') as HTMLElement
const modalFooterEl = document.getElementById('modal-footer') as HTMLElement
const searchBarEl = document.getElementById('search-bar') as HTMLElement
const searchToggleReplaceBtn = document.getElementById('search-toggle-replace') as HTMLButtonElement
const searchFindBoxEl = document.getElementById('search-find-box') as HTMLElement
const searchFindInput = document.getElementById('search-find-input') as HTMLInputElement
const searchFindClearBtn = document.getElementById('search-find-clear') as HTMLButtonElement
const searchOptCaseBtn = document.getElementById('search-opt-case') as HTMLButtonElement
const searchOptWordBtn = document.getElementById('search-opt-word') as HTMLButtonElement
const searchOptRegexBtn = document.getElementById('search-opt-regex') as HTMLButtonElement
const searchCountEl = document.getElementById('search-count') as HTMLElement
const searchPrevBtn = document.getElementById('search-prev') as HTMLButtonElement
const searchNextBtn = document.getElementById('search-next') as HTMLButtonElement
const searchOptSelectionBtn = document.getElementById('search-opt-selection') as HTMLButtonElement
const searchCloseBtn = document.getElementById('search-close') as HTMLButtonElement
const searchReplaceBoxEl = document.getElementById('search-replace-box') as HTMLElement
const searchReplaceInput = document.getElementById('search-replace-input') as HTMLInputElement
const searchReplaceClearBtn = document.getElementById('search-replace-clear') as HTMLButtonElement
const searchOptPreserveCaseBtn = document.getElementById('search-opt-preserve-case') as HTMLButtonElement
const searchBtnReplace = document.getElementById('search-btn-replace') as HTMLButtonElement
const searchBtnReplaceAll = document.getElementById('search-btn-replace-all') as HTMLButtonElement

const isMac = /Mac|iPhone|iPad|iPod/i.test(navigator.platform || navigator.userAgent)

const pillElements: Record<PeekTab, { btn: HTMLButtonElement; countEl: HTMLElement }> = {
  definitions: { btn: btnDef, countEl: countDef },
  references: { btn: btnRefs, countEl: countRefs },
  callers: { btn: btnCalls, countEl: countCalls },
  implementations: { btn: btnImpl, countEl: countImpl }
}

let currentPath: string | null = null
let currentRelPath: string | null = null
let view: any = null
let suppressEditorChange = false
let suppressCursorInspect = false
let syncTimer: number | null = null
let toastTimer: number | null = null
let inspectTimer: number | null = null
let inspectSeq = 0
let isInspectLoading = false
let lastScheduledKey: string | null = null
let activeTab: PeekTab | null = null
let currentInspection: SymbolInspectionState | null = null
let lastLspState: LspStatusSnapshot['state'] = 'idle'
let lastMouseCoords: { x: number; y: number } | null = null
let cmdHoverRange: { from: number; to: number } | null = null
let cmdKeyHeld = false
let isEditorReadOnly = false

const themeCompartment = new Compartment()
const readOnlyCompartment = new Compartment()

// Cmd/Ctrl + Hover symbol link decoration (IntelliJ / Android Studio style)
const setCmdHoverRange = StateEffect.define<{ from: number; to: number } | null>()
const cmdHoverField = StateField.define({
  create() {
    return Decoration.none
  },
  update(decos: any, tr: any) {
    decos = decos.map(tr.changes)
    for (const e of tr.effects) {
      if (e.is(setCmdHoverRange)) {
        if (!e.value || e.value.from >= e.value.to) return Decoration.none
        return Decoration.set([
          Decoration.mark({ class: 'cm-cmd-hover-link' }).range(e.value.from, e.value.to)
        ])
      }
    }
    return decos
  },
  provide: (f: any) => EditorView.decorations.from(f)
})

function clearCmdHoverLink(): void {
  if (!cmdHoverRange) return
  cmdHoverRange = null
  if (view) {
    view.dispatch({ effects: setCmdHoverRange.of(null) })
  }
}

function updateCmdHoverLink(coords: { x: number; y: number } | null): void {
  if (!view || !cmdKeyHeld || !coords) {
    clearCmdHoverLink()
    return
  }
  const pos = view.posAtCoords(coords)
  if (pos === null) {
    clearCmdHoverLink()
    return
  }
  const line = view.state.doc.lineAt(pos)
  const rel = pos - line.from
  const text = line.text
  let start = rel
  let end = rel
  while (start > 0 && /[A-Za-z0-9_]/.test(text[start - 1])) start--
  while (end < text.length && /[A-Za-z0-9_]/.test(text[end])) end++

  if (start === end) {
    clearCmdHoverLink()
    return
  }

  const from = line.from + start
  const to = line.from + end
  if (cmdHoverRange && cmdHoverRange.from === from && cmdHoverRange.to === to) {
    return
  }
  cmdHoverRange = { from, to }
  view.dispatch({ effects: setCmdHoverRange.of(cmdHoverRange) })
}

// Jump-to-line flash decoration
const setJumpLine = StateEffect.define<number | null>()
const jumpLineField = StateField.define({
  create() {
    return Decoration.none
  },
  update(decos: any, tr: any) {
    decos = decos.map(tr.changes)
    for (const e of tr.effects) {
      if (e.is(setJumpLine)) {
        if (e.value === null) return Decoration.none
        const line = tr.state.doc.line(Math.min(Math.max(1, e.value + 1), tr.state.doc.lines))
        return Decoration.set([
          Decoration.line({ attributes: { class: 'cm-jump-highlight' } }).range(line.from)
        ])
      }
    }
    return decos
  },
  provide: (f: any) => EditorView.decorations.from(f)
})

// Top Search & Replace match highlight decorations
const setSearchHighlights = StateEffect.define<{
  matches: readonly SearchMatch[]
  activeIndex: number
}>()
const searchHighlightsField = StateField.define({
  create() {
    return Decoration.none
  },
  update(decos: any, tr: any) {
    decos = decos.map(tr.changes)
    for (const e of tr.effects) {
      if (e.is(setSearchHighlights)) {
        const { matches, activeIndex } = e.value
        if (matches.length === 0) return Decoration.none
        const docLen = tr.state.doc.length
        const ranges: any[] = []
        for (let i = 0; i < matches.length; i++) {
          const from = Math.max(0, Math.min(matches[i].from, docLen))
          const to = Math.max(from, Math.min(matches[i].to, docLen))
          if (from >= to) continue
          const cls = i === activeIndex ? 'cm-search-match-current' : 'cm-search-match'
          ranges.push(Decoration.mark({ class: cls }).range(from, to))
        }
        return Decoration.set(ranges, true)
      }
    }
    return decos
  },
  provide: (f: any) => EditorView.decorations.from(f)
})

interface SearchBarState {
  open: boolean
  expanded: boolean
  matchCase: boolean
  wholeWord: boolean
  regex: boolean
  preserveCase: boolean
  inSelection: boolean
  scope: { from: number; to: number } | null
  matches: SearchMatch[]
  activeIndex: number
  error: string | null
  truncated: boolean
}

const searchState: SearchBarState = {
  open: false,
  expanded: false,
  matchCase: false,
  wholeWord: false,
  regex: false,
  preserveCase: false,
  inSelection: false,
  scope: null,
  matches: [],
  activeIndex: -1,
  error: null,
  truncated: false
}

function updateSearchBarControls(): void {
  const query = searchFindInput.value
  searchFindBoxEl.classList.toggle('has-value', query.length > 0)
  searchFindBoxEl.classList.toggle('invalid', Boolean(searchState.error))
  searchReplaceBoxEl.classList.toggle('has-value', searchReplaceInput.value.length > 0)

  searchOptCaseBtn.classList.toggle('active', searchState.matchCase)
  searchOptCaseBtn.setAttribute('aria-pressed', String(searchState.matchCase))
  searchOptWordBtn.classList.toggle('active', searchState.wholeWord)
  searchOptWordBtn.setAttribute('aria-pressed', String(searchState.wholeWord))
  searchOptRegexBtn.classList.toggle('active', searchState.regex)
  searchOptRegexBtn.setAttribute('aria-pressed', String(searchState.regex))
  searchOptSelectionBtn.classList.toggle('active', searchState.inSelection)
  searchOptSelectionBtn.setAttribute('aria-pressed', String(searchState.inSelection))
  searchOptPreserveCaseBtn.classList.toggle('active', searchState.preserveCase && !searchState.regex)
  searchOptPreserveCaseBtn.setAttribute('aria-pressed', String(searchState.preserveCase && !searchState.regex))
  searchOptPreserveCaseBtn.disabled = searchState.regex

  searchBarEl.classList.toggle('expanded', searchState.expanded)
  searchToggleReplaceBtn.setAttribute('aria-expanded', String(searchState.expanded))

  searchCountEl.classList.remove('no-results', 'error')
  searchCountEl.removeAttribute('title')

  if (searchState.error) {
    searchCountEl.textContent = 'Invalid regex'
    searchCountEl.title = searchState.error
    searchCountEl.classList.add('error')
  } else if (!query) {
    searchCountEl.textContent = '0 results'
  } else if (searchState.matches.length === 0) {
    searchCountEl.textContent = '0 results'
    searchCountEl.classList.add('no-results')
  } else {
    const idx = searchState.activeIndex >= 0 ? searchState.activeIndex + 1 : 1
    const suffix = searchState.truncated ? '+' : ''
    searchCountEl.textContent = `${idx}/${searchState.matches.length}${suffix}`
  }

  const hasMatches = searchState.matches.length > 0
  searchPrevBtn.disabled = !hasMatches
  searchNextBtn.disabled = !hasMatches
  const canReplace = hasMatches && !isEditorReadOnly
  searchBtnReplace.disabled = !canReplace
  searchBtnReplaceAll.disabled = !canReplace
}

function dispatchSearchHighlights(scrollActive = false): void {
  if (!view) return
  const effects: any[] = [
    setSearchHighlights.of({
      matches: searchState.open ? searchState.matches : [],
      activeIndex: searchState.open ? searchState.activeIndex : -1
    })
  ]
  if (scrollActive && searchState.activeIndex >= 0 && searchState.activeIndex < searchState.matches.length) {
    const match = searchState.matches[searchState.activeIndex]
    effects.push(EditorView.scrollIntoView(match.from, { y: 'center' }))
  }
  view.dispatch({ effects })
}

function recomputeSearch(opts?: { scrollToActive?: boolean; preferredOffset?: number }): void {
  if (!view || !searchState.open) {
    updateSearchBarControls()
    return
  }
  const docText = view.state.doc.toString()
  const query = searchFindInput.value
  const result = findMatches(docText, query, {
    matchCase: searchState.matchCase,
    wholeWord: searchState.wholeWord,
    regex: searchState.regex,
    scope: searchState.inSelection ? searchState.scope : null
  })

  searchState.matches = result.matches
  searchState.error = result.error
  searchState.truncated = result.truncated

  if (result.matches.length === 0) {
    searchState.activeIndex = -1
  } else if (opts?.preferredOffset !== undefined) {
    searchState.activeIndex = findNearestMatchIndex(result.matches, opts.preferredOffset)
  } else if (opts?.scrollToActive) {
    const cursorPos = view.state.selection.main.from
    searchState.activeIndex = findNearestMatchIndex(result.matches, cursorPos)
  } else if (searchState.activeIndex < 0 || searchState.activeIndex >= result.matches.length) {
    searchState.activeIndex = 0
  }

  updateSearchBarControls()
  dispatchSearchHighlights(Boolean(opts?.scrollToActive))
}

function navigateSearchMatch(delta: 1 | -1): void {
  if (!view || !searchState.open) return
  if (searchState.matches.length === 0) {
    recomputeSearch({ scrollToActive: true })
    return
  }
  searchState.activeIndex = stepMatchIndex(searchState.matches.length, searchState.activeIndex, delta)
  const match = searchState.matches[searchState.activeIndex]
  updateSearchBarControls()
  if (match) {
    suppressCursorInspect = true
    try {
      view.dispatch({
        selection: { anchor: match.from, head: match.to },
        effects: [
          setSearchHighlights.of({
            matches: searchState.matches,
            activeIndex: searchState.activeIndex
          }),
          EditorView.scrollIntoView(match.from, { y: 'center' })
        ]
      })
    } finally {
      suppressCursorInspect = false
    }
  }
}

function replaceCurrentSearchMatch(): void {
  if (!view || !searchState.open || isEditorReadOnly) return
  if (searchState.matches.length === 0 || searchState.activeIndex < 0) return

  const match = searchState.matches[searchState.activeIndex]
  const matchedText = view.state.doc.sliceString(match.from, match.to)
  const insert = computeReplacement(matchedText, searchFindInput.value, searchReplaceInput.value, {
    matchCase: searchState.matchCase,
    regex: searchState.regex,
    preserveCase: searchState.preserveCase
  })

  if (searchState.scope) {
    const delta = insert.length - (match.to - match.from)
    searchState.scope = {
      from: searchState.scope.from,
      to: Math.max(searchState.scope.from, searchState.scope.to + delta)
    }
  }

  view.dispatch({
    changes: { from: match.from, to: match.to, insert },
    selection: { anchor: match.from + insert.length },
    effects: EditorView.scrollIntoView(match.from + insert.length, { y: 'center' })
  })

  recomputeSearch({ scrollToActive: true, preferredOffset: match.from + insert.length })
}

function replaceAllSearchMatches(): void {
  if (!view || !searchState.open || isEditorReadOnly) return
  if (searchState.matches.length === 0) return

  const query = searchFindInput.value
  const replacement = searchReplaceInput.value
  const opts = {
    matchCase: searchState.matchCase,
    regex: searchState.regex,
    preserveCase: searchState.preserveCase
  }

  let totalDelta = 0
  const changes = searchState.matches.map((m) => {
    const matchedText = view.state.doc.sliceString(m.from, m.to)
    const insert = computeReplacement(matchedText, query, replacement, opts)
    totalDelta += insert.length - (m.to - m.from)
    return { from: m.from, to: m.to, insert }
  })

  const count = changes.length
  if (searchState.scope) {
    searchState.scope = {
      from: searchState.scope.from,
      to: Math.max(searchState.scope.from, searchState.scope.to + totalDelta)
    }
  }

  view.dispatch({ changes })
  showToast(`Replaced ${count} ${count === 1 ? 'occurrence' : 'occurrences'}`)
  recomputeSearch({ scrollToActive: false })
}

function openSearchBar(opts: { expandReplace: boolean }): void {
  if (!view) return
  closeContextMenu()
  closeRefactorPopup()

  const wasOpen = searchState.open
  searchState.open = true
  searchState.expanded = opts.expandReplace
  searchBarEl.classList.add('open')

  // Pre-fill Find input with single-line editor selection when available
  let filledFromSelection = false
  const sel = view.state.selection.main
  if (!sel.empty) {
    const selectedText = view.state.doc.sliceString(sel.from, sel.to)
    if (!selectedText.includes('\n') && selectedText.length <= 200) {
      if (searchFindInput.value !== selectedText) {
        searchFindInput.value = selectedText
        filledFromSelection = true
      }
    }
  }

  if (!wasOpen) {
    searchState.inSelection = false
    searchState.scope = null
  }

  recomputeSearch({ scrollToActive: true })

  const focusReplace = opts.expandReplace && searchFindInput.value.length > 0 && !filledFromSelection
  const targetInput = focusReplace ? searchReplaceInput : searchFindInput
  targetInput.focus()
  targetInput.select()
}

function closeSearchBar(): void {
  if (!searchState.open) return
  searchState.open = false
  searchState.inSelection = false
  searchState.scope = null
  searchState.matches = []
  searchState.activeIndex = -1
  searchState.error = null
  searchBarEl.classList.remove('open')
  dispatchSearchHighlights(false)
  view?.focus()
}

function setSearchReplaceExpanded(expanded: boolean): void {
  searchState.expanded = expanded
  updateSearchBarControls()
  if (expanded) {
    if (searchFindInput.value.length > 0) {
      searchReplaceInput.focus()
      searchReplaceInput.select()
    } else {
      searchFindInput.focus()
    }
  } else {
    searchFindInput.focus()
  }
}

function toggleFindInSelection(): void {
  if (!view) return
  if (searchState.inSelection) {
    searchState.inSelection = false
    searchState.scope = null
  } else {
    const sel = view.state.selection.main
    if (sel.empty) {
      showToast('Select text in the editor to search within selection')
      return
    }
    searchState.inSelection = true
    searchState.scope = { from: sel.from, to: sel.to }
  }
  recomputeSearch({ scrollToActive: true })
}

function bindSearchBarEvents(): void {
  const modLabel = isMac ? '⌘' : 'Ctrl+'
  const altLabel = isMac ? '⌥' : 'Alt+'
  searchToggleReplaceBtn.title = `Toggle Replace (${modLabel}R)`
  searchOptCaseBtn.title = `Match Case (${altLabel}C)`
  searchOptWordBtn.title = `Match Whole Word (${altLabel}W)`
  searchOptRegexBtn.title = `Use Regular Expression (${altLabel}X)`
  searchOptPreserveCaseBtn.title = `Preserve Case (${altLabel}P)`
  searchBtnReplaceAll.title = `Replace all matches (${modLabel}Enter)`

  searchToggleReplaceBtn.addEventListener('click', () => {
    setSearchReplaceExpanded(!searchState.expanded)
  })

  searchFindInput.addEventListener('input', () => {
    recomputeSearch({ scrollToActive: true })
  })
  searchFindInput.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') {
      e.preventDefault()
      navigateSearchMatch(e.shiftKey ? -1 : 1)
    } else if (e.key === 'Escape') {
      e.preventDefault()
      closeSearchBar()
    }
  })

  searchReplaceInput.addEventListener('input', () => {
    updateSearchBarControls()
  })
  searchReplaceInput.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') {
      e.preventDefault()
      if (e.metaKey || e.ctrlKey) {
        replaceAllSearchMatches()
      } else {
        replaceCurrentSearchMatch()
      }
    } else if (e.key === 'Escape') {
      e.preventDefault()
      closeSearchBar()
    }
  })

  searchFindClearBtn.addEventListener('click', () => {
    searchFindInput.value = ''
    recomputeSearch({ scrollToActive: false })
    searchFindInput.focus()
  })
  searchReplaceClearBtn.addEventListener('click', () => {
    searchReplaceInput.value = ''
    updateSearchBarControls()
    searchReplaceInput.focus()
  })

  searchOptCaseBtn.addEventListener('click', () => {
    searchState.matchCase = !searchState.matchCase
    recomputeSearch({ scrollToActive: true })
  })
  searchOptWordBtn.addEventListener('click', () => {
    searchState.wholeWord = !searchState.wholeWord
    recomputeSearch({ scrollToActive: true })
  })
  searchOptRegexBtn.addEventListener('click', () => {
    searchState.regex = !searchState.regex
    recomputeSearch({ scrollToActive: true })
  })
  searchOptPreserveCaseBtn.addEventListener('click', () => {
    if (searchState.regex) return
    searchState.preserveCase = !searchState.preserveCase
    updateSearchBarControls()
  })
  searchOptSelectionBtn.addEventListener('click', () => {
    toggleFindInSelection()
  })

  searchPrevBtn.addEventListener('click', () => navigateSearchMatch(-1))
  searchNextBtn.addEventListener('click', () => navigateSearchMatch(1))
  searchBtnReplace.addEventListener('click', () => replaceCurrentSearchMatch())
  searchBtnReplaceAll.addEventListener('click', () => replaceAllSearchMatches())
  searchCloseBtn.addEventListener('click', () => closeSearchBar())

  searchBarEl.addEventListener('keydown', (e) => {
    if (e.altKey && !e.metaKey && !e.ctrlKey) {
      const code = e.code
      if (code === 'KeyC') {
        e.preventDefault()
        searchState.matchCase = !searchState.matchCase
        recomputeSearch({ scrollToActive: true })
      } else if (code === 'KeyW') {
        e.preventDefault()
        searchState.wholeWord = !searchState.wholeWord
        recomputeSearch({ scrollToActive: true })
      } else if (code === 'KeyX') {
        e.preventDefault()
        searchState.regex = !searchState.regex
        recomputeSearch({ scrollToActive: true })
      } else if (code === 'KeyP' && !searchState.regex) {
        e.preventDefault()
        searchState.preserveCase = !searchState.preserveCase
        updateSearchBarControls()
      }
    }
  })
}

function buildHighlightStyle(dark: boolean) {
  return HighlightStyle.define(
    dark
      ? [
          { tag: [tags.keyword, tags.modifier, tags.operatorKeyword], color: '#c678dd' },
          { tag: [tags.typeName, tags.className], color: '#e5c07b' },
          { tag: [tags.function(tags.variableName), tags.propertyName], color: '#61afef' },
          { tag: [tags.string, tags.special(tags.string)], color: '#98c379' },
          { tag: [tags.number, tags.bool, tags.null], color: '#d19a66' },
          { tag: [tags.comment, tags.lineComment, tags.blockComment], color: '#7f848e', fontStyle: 'italic' },
          { tag: [tags.meta, tags.annotation], color: '#e06c75' }
        ]
      : [
          { tag: [tags.keyword, tags.modifier, tags.operatorKeyword], color: '#8b2fc9' },
          { tag: [tags.typeName, tags.className], color: '#9a6700' },
          { tag: [tags.function(tags.variableName), tags.propertyName], color: '#0969da' },
          { tag: [tags.string, tags.special(tags.string)], color: '#116329' },
          { tag: [tags.number, tags.bool, tags.null], color: '#bc4c00' },
          { tag: [tags.comment, tags.lineComment, tags.blockComment], color: '#6e7781', fontStyle: 'italic' },
          { tag: [tags.meta, tags.annotation], color: '#cf222e' }
        ]
  )
}

function isDarkMode(): boolean {
  return !document.documentElement.classList.contains('light')
}

function showToast(msg: string, opts?: { undoable?: boolean; durationMs?: number }): void {
  toastEl.innerHTML = ''
  const textSpan = document.createElement('span')
  textSpan.textContent = msg
  toastEl.appendChild(textSpan)

  if (opts?.undoable) {
    const undoBtn = document.createElement('button')
    undoBtn.type = 'button'
    undoBtn.className = 'toast-undo'
    undoBtn.textContent = 'Undo'
    undoBtn.addEventListener('click', () => {
      toastEl.classList.remove('show')
      void runUndoRefactor()
    })
    toastEl.appendChild(undoBtn)
  }

  toastEl.classList.add('show')
  if (toastTimer !== null) window.clearTimeout(toastTimer)
  const duration = opts?.durationMs ?? (opts?.undoable ? 6500 : 2600)
  toastTimer = window.setTimeout(() => toastEl.classList.remove('show'), duration)
}

function applyExternalDocumentText(nextText: string): void {
  if (!view || nextText === view.state.doc.toString()) return
  const prevAnchor = view.state.selection.main.anchor
  const nextAnchor = Math.min(prevAnchor, nextText.length)
  suppressEditorChange = true
  try {
    view.dispatch({
      changes: { from: 0, to: view.state.doc.length, insert: nextText },
      selection: { anchor: nextAnchor }
    })
  } finally {
    suppressEditorChange = false
  }
  lastScheduledKey = null
  scheduleCursorInspect()
}

async function runUndoRefactor(): Promise<void> {
  try {
    const res = await orca.plugin.request('lsp.undoRefactor', {
      currentPath: currentPath ?? undefined
    })
    if (!res.ok) {
      showToast(res.error || 'Nothing to undo')
      return
    }
    if (res.updatedCurrentText !== undefined) {
      applyExternalDocumentText(res.updatedCurrentText)
    }
    showToast(`Undid: ${res.description || 'last refactoring'} (${res.restoredFiles} ${res.restoredFiles === 1 ? 'file' : 'files'})`)
  } catch (err) {
    showToast(`Undo failed: ${err instanceof Error ? err.message : String(err)}`)
  }
}

function updateStatusUi(status: LspStatusSnapshot): void {
  const becameReady = lastLspState !== 'ready' && status.state === 'ready'
  lastLspState = status.state
  statusDot.className = `status-dot ${status.state}`
  statusDot.title = status.error ? `Error: ${status.error}` : `${status.state}: ${status.detail}`
  if (!currentPath && view && status.workspaceRoot) {
    void ensureDocumentResolved()
    return
  }
  if (becameReady && view && currentPath) {
    lastScheduledKey = null
    void inspectSymbolAt(view.state.selection.main.head, { force: true })
  }
}

let resolveInFlight: Promise<boolean> | null = null

async function ensureDocumentResolved(opts?: { refreshIndex?: boolean }): Promise<boolean> {
  if (currentPath) return true
  if (!view) return false
  if (resolveInFlight) return resolveInFlight

  resolveInFlight = (async () => {
    try {
      const resolved = await orca.plugin.request('lsp.resolveDocument', {
        text: view.state.doc.toString(),
        refreshIndex: opts?.refreshIndex
      })
      currentPath = resolved.path
      currentRelPath = resolved.relativePath
      filePathEl.textContent =
        resolved.relativePath || 'Unresolved Kotlin file (unsaved or outside workspace)'
      filePathEl.title = resolved.path || ''
      if (resolved.diagnostics.length > 0) {
        applyDiagnostics(resolved.diagnostics)
      }
      if (resolved.pendingNav) {
        scrollToNavigation(resolved.pendingNav)
      }
      if (currentPath) {
        scheduleCursorInspect()
      }
      return Boolean(currentPath)
    } catch (err) {
      filePathEl.textContent = `Kotlin LSP unavailable: ${err instanceof Error ? err.message : String(err)}`
      return false
    } finally {
      resolveInFlight = null
    }
  })()

  return resolveInFlight
}

function applyTypography(t: {
  cssFontFamily?: string
  fontSize?: number
  lineHeight?: number
}): void {
  if (t.cssFontFamily) document.documentElement.style.setProperty('--editor-font-family', t.cssFontFamily)
  if (t.fontSize) document.documentElement.style.setProperty('--editor-font-size', `${t.fontSize}px`)
  if (t.lineHeight) document.documentElement.style.setProperty('--editor-line-height', String(t.lineHeight))
}

function offsetToLspPosition(offset: number): CursorSymbolPosition {
  const line = view.state.doc.lineAt(offset)
  const character = offset - line.from
  const text = line.text
  let start = character
  let end = character
  while (start > 0 && /[A-Za-z0-9_]/.test(text[start - 1])) start--
  while (end < text.length && /[A-Za-z0-9_]/.test(text[end])) end++
  return {
    line: line.number - 1,
    character,
    word: text.slice(start, end),
    wordStart: start,
    wordEnd: end
  }
}

function makeSymbolKey(pos: { line: number; wordStart: number; word: string }): string {
  return `${currentPath || ''}:${pos.line}:${pos.wordStart}:${pos.word}`
}

function jumpToLine(
  lineZeroBased: number,
  charZeroBased = 0,
  opts?: { suppressInspect?: boolean }
): void {
  if (!view) return
  const lineNum = Math.min(Math.max(1, lineZeroBased + 1), view.state.doc.lines)
  const lineObj = view.state.doc.line(lineNum)
  const pos = Math.min(lineObj.from + Math.max(0, charZeroBased), lineObj.to)
  if (opts?.suppressInspect) suppressCursorInspect = true
  try {
    view.dispatch({
      selection: { anchor: pos },
      effects: [EditorView.scrollIntoView(pos, { y: 'center' }), setJumpLine.of(lineZeroBased)]
    })
  } finally {
    if (opts?.suppressInspect) suppressCursorInspect = false
  }
  view.focus()
  window.setTimeout(() => {
    if (view) view.dispatch({ effects: setJumpLine.of(null) })
  }, 1900)
}

let navigationRun = 0

/** A newly opened frame can receive navigation before CodeMirror has a viewport. */
function scrollToNavigation(nav: PendingNavigation): void {
  const run = ++navigationRun
  let attempts = 0
  let visibleFrames = 0
  let focused = false
  const scroll = () => {
    if (run !== navigationRun || !view || currentPath !== nav.path) return
    const line = view.state.doc.line(Math.min(Math.max(1, nav.line + 1), view.state.doc.lines))
    const pos = Math.min(line.from + Math.max(0, nav.character), line.to)
    view.dispatch({
      selection: { anchor: pos },
      effects: [EditorView.scrollIntoView(pos, { y: 'center' }), setJumpLine.of(nav.line)]
    })
    const bounds = view.scrollDOM.getBoundingClientRect()
    if (bounds.height > 0 && !focused) {
      view.focus()
      focused = true
    }
    // CodeMirror may receive the effect before its viewport has been measured.
    // Scroll using the measured document position as well, including wrapped lines.
    if (bounds.height > 0) {
      const block = view.lineBlockAt(pos)
      const top = view.documentTop + block.top
      if (top < bounds.top || top + block.height > bounds.bottom) {
        view.scrollDOM.scrollTop += top - bounds.top - bounds.height / 2
      }
    }
    const cursor = view.coordsAtPos(pos)
    const visible = bounds.height > 0 && cursor && cursor.top >= bounds.top && cursor.bottom <= bounds.bottom
    visibleFrames = visible ? visibleFrames + 1 : 0
    if (visibleFrames >= 2) {
      void orca.plugin.request('lsp.ackNavigation', { path: nav.path, nonce: nav.nonce }).catch(() => {})
      window.setTimeout(() => {
        if (run === navigationRun && view) view.dispatch({ effects: setJumpLine.of(null) })
      }, 1900)
      return
    }
    if (++attempts < 120) window.requestAnimationFrame(scroll)
  }
  window.requestAnimationFrame(scroll)
}

async function resumePendingNavigation(): Promise<void> {
  if (!view) return
  const filePath = currentPath
  try {
    const { navigation } = await orca.plugin.request('lsp.matchNavigation', {
      text: view.state.doc.toString(),
      ...(filePath ? { path: filePath } : {})
    })
    if (navigation && currentPath === filePath) {
      currentPath = navigation.path
      scrollToNavigation(navigation)
    }
  } catch {
    // The worker may be restarting.
  }
}

function applyDiagnostics(items: DiagnosticItem[]): void {
  if (!view) return
  const doc = view.state.doc
  const mapped = items.map((d) => {
    const startLine = doc.line(Math.min(Math.max(1, d.line + 1), doc.lines))
    const endLine = doc.line(Math.min(Math.max(1, d.endLine + 1), doc.lines))
    const from = Math.min(startLine.from + Math.max(0, d.character), startLine.to)
    const to = Math.max(from, Math.min(endLine.from + Math.max(0, d.endCharacter), endLine.to))
    const severity = d.severity === 1 ? 'error' : d.severity === 2 ? 'warning' : 'info'
    return { from, to, severity, message: d.message, source: d.source || 'kotlin-lsp' }
  })
  view.dispatch(setDiagnostics(view.state, mapped))
}

function renderPills(): void {
  const isOpen = peekDrawer.classList.contains('open')
  const tabs: PeekTab[] = ['definitions', 'references', 'callers', 'implementations']
  for (const tab of tabs) {
    const { btn, countEl } = pillElements[tab]
    const isActive = isOpen && activeTab === tab
    btn.classList.toggle('active', isActive)
    btn.setAttribute('aria-selected', String(isActive))

    if (isInspectLoading) {
      countEl.textContent = '…'
      btn.classList.add('loading')
      btn.classList.remove('has-results', 'empty')
    } else if (!currentInspection || !currentInspection.ready) {
      countEl.textContent = '—'
      btn.classList.remove('loading', 'has-results', 'empty')
    } else {
      const count = currentInspection[tab].length
      countEl.textContent = String(count)
      btn.classList.remove('loading')
      btn.classList.toggle('has-results', count > 0)
      btn.classList.toggle('empty', count === 0)
    }
  }

  if (currentInspection?.symbol) {
    peekSymbol.textContent = currentInspection.symbol
    peekSymbol.title = currentInspection.symbol
  } else {
    peekSymbol.textContent = ''
    peekSymbol.title = ''
  }
}

function renderPeekList(locations: LocationItem[]): void {
  peekList.innerHTML = ''
  if (locations.length === 0) {
    const empty = document.createElement('div')
    empty.className = 'peek-preview'
    empty.style.padding = '10px'
    empty.textContent = 'No results found (if Kotlin LSP is still indexing, try again shortly).'
    peekList.appendChild(empty)
  } else {
    for (const loc of locations) {
      const btn = document.createElement('button')
      btn.className = 'peek-item'
      const locEl = document.createElement('div')
      locEl.className = 'peek-loc'
      locEl.textContent = `${loc.relativePath}:${loc.line + 1}:${loc.character + 1}`
      const prevEl = document.createElement('div')
      prevEl.className = 'peek-preview'
      prevEl.textContent = loc.preview || ''
      btn.appendChild(locEl)
      if (loc.preview) btn.appendChild(prevEl)
      btn.addEventListener('click', () => void navigateToLocation(loc, { suppressInspect: true }))
      peekList.appendChild(btn)
    }
  }
}

function openPeekTab(tab: PeekTab, locationsOverride?: LocationItem[]): void {
  activeTab = tab
  const locations = locationsOverride ?? currentInspection?.[tab] ?? []
  renderPeekList(locations)
  peekDrawer.classList.add('open')
  renderPills()
}

function closePeek(): void {
  peekDrawer.classList.remove('open')
  activeTab = null
  renderPills()
}

async function inspectSymbolAt(
  offset: number,
  opts?: { force?: boolean }
): Promise<SymbolInspectionState | null> {
  if (!view || !currentPath) return null
  const pos = offsetToLspPosition(offset)
  if (!pos.word) {
    if (!opts?.force && !peekDrawer.classList.contains('open')) {
      currentInspection = null
      lastScheduledKey = null
      renderPills()
    }
    return null
  }

  const key = makeSymbolKey(pos)
  if (!opts?.force && currentInspection && currentInspection.key === key && currentInspection.ready) {
    return currentInspection
  }

  const seq = ++inspectSeq
  isInspectLoading = true
  peekSymbol.textContent = pos.word
  peekSymbol.title = pos.word
  renderPills()

  try {
    const res = await orca.plugin.request('lsp.inspectSymbol', {
      path: currentPath,
      line: pos.line,
      character: pos.character,
      text: view.state.doc.toString()
    })
    if (seq !== inspectSeq) return null
    isInspectLoading = false
    currentInspection = {
      key,
      symbol: res.callersSymbol || pos.word,
      ready: res.ready,
      indexing: res.indexing,
      definitions: res.definitions,
      references: res.references,
      callers: res.callers,
      implementations: res.implementations
    }
    renderPills()
    if (peekDrawer.classList.contains('open') && activeTab) {
      renderPeekList(currentInspection[activeTab])
    }
    return currentInspection
  } catch {
    if (seq !== inspectSeq) return null
    isInspectLoading = false
    renderPills()
    return null
  }
}

function scheduleCursorInspect(): void {
  if (!view || !currentPath) return
  if (inspectTimer !== null) {
    window.clearTimeout(inspectTimer)
    inspectTimer = null
  }

  const pos = offsetToLspPosition(view.state.selection.main.head)
  if (!pos.word) {
    if (!peekDrawer.classList.contains('open')) {
      currentInspection = null
      lastScheduledKey = null
      renderPills()
    }
    return
  }

  const key = makeSymbolKey(pos)
  if (key === lastScheduledKey && currentInspection?.ready) return
  lastScheduledKey = key

  inspectTimer = window.setTimeout(() => {
    inspectTimer = null
    if (!view || !currentPath) return
    void inspectSymbolAt(view.state.selection.main.head)
  }, 400)
}

async function onPillClick(tab: PeekTab): Promise<void> {
  if (peekDrawer.classList.contains('open') && activeTab === tab) {
    closePeek()
    return
  }
  if (!view || !(await ensureDocumentResolved({ refreshIndex: true }))) {
    showToast('File path not resolved in workspace yet')
    return
  }

  const head = view.state.selection.main.head
  const pos = offsetToLspPosition(head)
  const key = pos.word ? makeSymbolKey(pos) : null

  if (currentInspection && currentInspection.ready && (!key || currentInspection.key === key)) {
    openPeekTab(tab)
    return
  }

  if (!pos.word) {
    showToast('Place cursor on a symbol first')
    return
  }

  const inspected = await inspectSymbolAt(head, { force: true })
  if (inspected?.ready) {
    openPeekTab(tab)
    return
  }

  // Fallback when daemon is not yet connected: trigger the explicit handler to start the session
  if (tab === 'definitions') await runDefinition(head, true)
  else if (tab === 'references') await runReferences(head)
  else if (tab === 'callers') await runCallHierarchy(head)
  else await runImplementations(head, true)
}

function currentNavPoint(): { path: string; line: number; character: number } | undefined {
  if (!view || !currentPath) return undefined
  const pos = offsetToLspPosition(view.state.selection.main.head)
  return { path: currentPath, line: pos.line, character: pos.character }
}

async function navigateToLocation(
  loc: LocationItem,
  opts?: { suppressInspect?: boolean; recordHistory?: boolean }
): Promise<void> {
  const from = opts?.recordHistory === false ? undefined : currentNavPoint()
  if (currentPath && loc.path === currentPath) {
    if (from && (from.line !== loc.line || from.character !== loc.character)) {
      // Record same-file jump in worker history stack so Cmd+[ / Cmd+Opt+Left works uniformly
      void orca.plugin
        .request('lsp.openLocation', {
          path: loc.path,
          line: loc.line,
          character: loc.character,
          from
        })
        .catch(() => {})
    }
    jumpToLine(loc.line, loc.character, opts)
    return
  }
  await orca.plugin.request('lsp.openLocation', {
    path: loc.path,
    line: loc.line,
    character: loc.character,
    ...(from ? { from } : {})
  })
}

async function runNavigateBack(): Promise<void> {
  try {
    const current = currentNavPoint()
    const res = await orca.plugin.request('lsp.navBack', current ? { current } : undefined)
    if (!res.navigated) {
      showToast('No previous navigation location')
    }
  } catch (err) {
    showToast(`Navigate Back failed: ${err instanceof Error ? err.message : String(err)}`)
  }
}

async function runNavigateForward(): Promise<void> {
  try {
    const current = currentNavPoint()
    const res = await orca.plugin.request('lsp.navForward', current ? { current } : undefined)
    if (!res.navigated) {
      showToast('No forward navigation location')
    }
  } catch (err) {
    showToast(`Navigate Forward failed: ${err instanceof Error ? err.message : String(err)}`)
  }
}

function mergeTabResult(
  pos: { line: number; wordStart: number; word: string },
  tab: PeekTab,
  locations: LocationItem[],
  symbolOverride?: string
): void {
  const key = makeSymbolKey(pos)
  if (!currentInspection || currentInspection.key !== key) {
    currentInspection = {
      key,
      symbol: symbolOverride || pos.word || currentRelPath || 'symbol',
      ready: true,
      indexing: false,
      definitions: [],
      references: [],
      callers: [],
      implementations: []
    }
  } else if (symbolOverride) {
    currentInspection.symbol = symbolOverride
  }
  currentInspection[tab] = locations
  currentInspection.ready = true
  renderPills()
}

async function runSmartNavigation(offset?: number): Promise<void> {
  if (!view || !(await ensureDocumentResolved({ refreshIndex: true })) || !currentPath) {
    showToast('File path not resolved in workspace yet')
    return
  }
  const targetOffset = offset ?? view.state.selection.main.head
  const pos = offsetToLspPosition(targetOffset)
  if (!pos.word) return

  const docText = view.state.doc.toString()
  try {
    const defRes = await orca.plugin.request('lsp.definition', {
      path: currentPath,
      line: pos.line,
      character: pos.character,
      text: docText
    })
    mergeTabResult(pos, 'definitions', defRes.locations)

    const defDecision = decideSmartNavigation({
      currentPath,
      pos,
      definitions: defRes.locations
    })

    if (defDecision.action === 'navigate') {
      closePeek()
      await navigateToLocation(defDecision.target)
      if (currentPath && defDecision.target.path === currentPath && view) {
        lastScheduledKey = null
        void inspectSymbolAt(view.state.selection.main.head, { force: true })
      }
      return
    }
    if (defDecision.action === 'peek') {
      openPeekTab('definitions', defDecision.locations)
      void inspectSymbolAt(targetOffset, { force: true })
      return
    }

    // No external definition (already on declaration, or symbol has no definition):
    // fall back to usages (Android Studio "Go to Declaration or Usages" behavior).
    const refRes = await orca.plugin.request('lsp.references', {
      path: currentPath,
      line: pos.line,
      character: pos.character,
      symbolLabel: pos.word || currentRelPath || 'symbol',
      includeDeclaration: false,
      text: docText
    })
    const usages = filterOtherLocations(refRes.locations, currentPath, pos)
    mergeTabResult(pos, 'references', usages)

    const refDecision = decideSmartNavigation({
      currentPath,
      pos,
      definitions: [],
      references: usages
    })

    if (refDecision.action === 'navigate') {
      closePeek()
      await navigateToLocation(refDecision.target)
      if (currentPath && refDecision.target.path === currentPath && view) {
        lastScheduledKey = null
        void inspectSymbolAt(view.state.selection.main.head, { force: true })
      }
      return
    }
    if (refDecision.action === 'peek') {
      openPeekTab('references', refDecision.locations)
      void inspectSymbolAt(targetOffset, { force: true })
      return
    }

    // Fallback to incoming callers if references returned empty
    const callRes = await orca.plugin.request('lsp.callHierarchy', {
      path: currentPath,
      line: pos.line,
      character: pos.character,
      direction: 'incoming',
      text: docText
    })
    const callers: LocationItem[] = callRes.calls.map((c) => ({
      path: c.path,
      relativePath: c.relativePath,
      line: c.callSites[0]?.line ?? c.line,
      character: c.callSites[0]?.character ?? c.character,
      endLine: c.callSites[0]?.line ?? c.line,
      endCharacter: c.callSites[0]?.character ?? c.character,
      preview: c.callSites[0]?.preview || `${c.name}${c.detail ? ` — ${c.detail}` : ''}`
    }))
    mergeTabResult(pos, 'callers', callers, callRes.item?.name || pos.word)

    const callDecision = decideSmartNavigation({
      currentPath,
      pos,
      definitions: [],
      references: [],
      callers
    })

    if (callDecision.action === 'navigate') {
      closePeek()
      await navigateToLocation(callDecision.target)
      if (currentPath && callDecision.target.path === currentPath && view) {
        lastScheduledKey = null
        void inspectSymbolAt(view.state.selection.main.head, { force: true })
      }
      return
    }
    if (callDecision.action === 'peek') {
      openPeekTab('callers', callDecision.locations)
      void inspectSymbolAt(targetOffset, { force: true })
      return
    }

    const indexing = defRes.indexing || refRes.indexing || callRes.indexing
    showToast(
      indexing
        ? 'Kotlin LSP is still indexing…'
        : `No definition or usages found for "${pos.word || 'symbol'}"`
    )
    void inspectSymbolAt(targetOffset, { force: true })
  } catch (err) {
    showToast(`Navigation failed: ${err instanceof Error ? err.message : String(err)}`)
  }
}

async function runDefinition(offset?: number, forcePeek = false): Promise<void> {
  if (!view || !(await ensureDocumentResolved({ refreshIndex: true })) || !currentPath) {
    showToast('File path not resolved in workspace yet')
    return
  }
  const targetOffset = offset ?? view.state.selection.main.head
  const pos = offsetToLspPosition(targetOffset)
  try {
    const res = await orca.plugin.request('lsp.definition', {
      path: currentPath,
      line: pos.line,
      character: pos.character,
      text: view.state.doc.toString()
    })
    mergeTabResult(pos, 'definitions', res.locations)
    if (res.locations.length === 0 && !forcePeek) {
      showToast(res.indexing ? 'Kotlin LSP is still indexing…' : `No definition found for "${pos.word || 'symbol'}"`)
      void inspectSymbolAt(targetOffset, { force: true })
      return
    }
    if (res.locations.length === 1 && !forcePeek) {
      const target = res.locations[0]
      closePeek()
      await navigateToLocation(target)
      if (currentPath && target.path === currentPath && view) {
        lastScheduledKey = null
        void inspectSymbolAt(view.state.selection.main.head, { force: true })
      }
    } else {
      openPeekTab('definitions', res.locations)
      void inspectSymbolAt(targetOffset, { force: true })
    }
  } catch (err) {
    showToast(`Definition failed: ${err instanceof Error ? err.message : String(err)}`)
  }
}

async function runReferences(offset?: number): Promise<void> {
  if (!view || !(await ensureDocumentResolved({ refreshIndex: true })) || !currentPath) {
    showToast('File path not resolved in workspace yet')
    return
  }
  const targetOffset = offset ?? view.state.selection.main.head
  const pos = offsetToLspPosition(targetOffset)
  try {
    const res = await orca.plugin.request('lsp.references', {
      path: currentPath,
      line: pos.line,
      character: pos.character,
      symbolLabel: pos.word || currentRelPath || 'symbol',
      includeDeclaration: false,
      text: view.state.doc.toString()
    })
    mergeTabResult(pos, 'references', res.locations)
    openPeekTab('references', res.locations)
    void inspectSymbolAt(targetOffset, { force: true })
    if (res.indexing && res.locations.length === 0) {
      showToast('Kotlin LSP is still indexing…')
    }
  } catch (err) {
    showToast(`Find Usages failed: ${err instanceof Error ? err.message : String(err)}`)
  }
}

async function runTypeDefinition(offset?: number): Promise<void> {
  if (!view || !(await ensureDocumentResolved({ refreshIndex: true })) || !currentPath) {
    showToast('File path not resolved in workspace yet')
    return
  }
  const targetOffset = offset ?? view.state.selection.main.head
  const pos = offsetToLspPosition(targetOffset)
  try {
    const res = await orca.plugin.request('lsp.typeDefinition', {
      path: currentPath,
      line: pos.line,
      character: pos.character,
      text: view.state.doc.toString()
    })
    if (res.locations.length === 0) {
      showToast(
        res.indexing
          ? 'Kotlin LSP is still indexing…'
          : `No type declaration found for "${pos.word || 'symbol'}"`
      )
      return
    }
    if (res.locations.length === 1) {
      const target = res.locations[0]
      closePeek()
      await navigateToLocation(target)
      if (currentPath && target.path === currentPath && view) {
        lastScheduledKey = null
        void inspectSymbolAt(view.state.selection.main.head, { force: true })
      }
    } else {
      mergeTabResult(pos, 'definitions', res.locations)
      openPeekTab('definitions', res.locations)
    }
  } catch (err) {
    showToast(`Type declaration failed: ${err instanceof Error ? err.message : String(err)}`)
  }
}

async function runImplementations(offset?: number, forcePeek = false): Promise<void> {
  if (!view || !(await ensureDocumentResolved({ refreshIndex: true })) || !currentPath) {
    showToast('File path not resolved in workspace yet')
    return
  }
  const targetOffset = offset ?? view.state.selection.main.head
  const pos = offsetToLspPosition(targetOffset)
  try {
    const res = await orca.plugin.request('lsp.implementation', {
      path: currentPath,
      line: pos.line,
      character: pos.character,
      text: view.state.doc.toString()
    })
    mergeTabResult(pos, 'implementations', res.locations)
    if (res.locations.length === 1 && !forcePeek) {
      closePeek()
      await navigateToLocation(res.locations[0])
    } else {
      openPeekTab('implementations', res.locations)
      void inspectSymbolAt(targetOffset, { force: true })
    }
  } catch (err) {
    showToast(`Implementations failed: ${err instanceof Error ? err.message : String(err)}`)
  }
}

async function runCallHierarchy(offset?: number): Promise<void> {
  if (!view || !(await ensureDocumentResolved({ refreshIndex: true })) || !currentPath) {
    showToast('File path not resolved in workspace yet')
    return
  }
  const targetOffset = offset ?? view.state.selection.main.head
  const pos = offsetToLspPosition(targetOffset)
  try {
    const res = await orca.plugin.request('lsp.callHierarchy', {
      path: currentPath,
      line: pos.line,
      character: pos.character,
      direction: 'incoming',
      text: view.state.doc.toString()
    })
    const locs: LocationItem[] = res.calls.map((c) => ({
      path: c.path,
      relativePath: c.relativePath,
      line: c.callSites[0]?.line ?? c.line,
      character: c.callSites[0]?.character ?? c.character,
      endLine: c.callSites[0]?.line ?? c.line,
      endCharacter: c.callSites[0]?.character ?? c.character,
      preview: c.callSites[0]?.preview || `${c.name}${c.detail ? ` — ${c.detail}` : ''}`
    }))
    mergeTabResult(pos, 'callers', locs, res.item?.name || pos.word)
    openPeekTab('callers', locs)
    void inspectSymbolAt(targetOffset, { force: true })
  } catch (err) {
    showToast(`Call hierarchy failed: ${err instanceof Error ? err.message : String(err)}`)
  }
}

// ============================================================================
// Android Studio / IntelliJ Refactoring UI (Refactor This, Rename, Safe Delete)
// ============================================================================

interface RefactorPopupEntry {
  kind: 'item' | 'section'
  label: string
  shortcut?: string
  numKey?: string
  disabled?: boolean
  action?: () => void
}

let refactorPopupItems: Array<{ btn: HTMLButtonElement; numKey?: string; action: () => void }> = []
let refactorPopupSelectedIdx = 0

function closeRefactorPopup(): void {
  if (!refactorPopupEl.classList.contains('open')) return
  refactorPopupEl.classList.remove('open')
  refactorPopupListEl.innerHTML = ''
  refactorPopupItems = []
}

function updateRefactorPopupSelection(nextIdx: number): void {
  if (refactorPopupItems.length === 0) return
  refactorPopupSelectedIdx = (nextIdx + refactorPopupItems.length) % refactorPopupItems.length
  refactorPopupItems.forEach((item, idx) => {
    item.btn.classList.toggle('selected', idx === refactorPopupSelectedIdx)
  })
  refactorPopupItems[refactorPopupSelectedIdx].btn.focus()
}

function renderRefactorPopup(entries: RefactorPopupEntry[], anchor?: { x: number; y: number }): void {
  refactorPopupListEl.innerHTML = ''
  refactorPopupItems = []

  for (const entry of entries) {
    if (entry.kind === 'section') {
      const sec = document.createElement('div')
      sec.className = 'refactor-popup-section'
      sec.textContent = entry.label
      refactorPopupListEl.appendChild(sec)
      continue
    }

    const btn = document.createElement('button')
    btn.type = 'button'
    btn.className = 'refactor-popup-item'
    btn.setAttribute('role', 'menuitem')
    btn.disabled = Boolean(entry.disabled)

    const left = document.createElement('span')
    left.className = 'refactor-popup-left'
    const numSpan = document.createElement('span')
    numSpan.className = 'refactor-popup-num'
    numSpan.textContent = entry.numKey ?? ''
    const labelSpan = document.createElement('span')
    labelSpan.className = 'refactor-popup-label'
    labelSpan.textContent = entry.label
    left.appendChild(numSpan)
    left.appendChild(labelSpan)
    btn.appendChild(left)

    if (entry.shortcut) {
      const shortcutSpan = document.createElement('span')
      shortcutSpan.className = 'refactor-popup-shortcut'
      shortcutSpan.textContent = entry.shortcut
      btn.appendChild(shortcutSpan)
    }

    const action = entry.action
    if (!entry.disabled && action) {
      const itemIdx = refactorPopupItems.length
      refactorPopupItems.push({ btn, numKey: entry.numKey, action })
      btn.addEventListener('mouseenter', () => {
        refactorPopupSelectedIdx = itemIdx
        refactorPopupItems.forEach((it, idx) => it.btn.classList.toggle('selected', idx === itemIdx))
      })
      btn.addEventListener('click', (ev) => {
        ev.stopPropagation()
        closeRefactorPopup()
        action()
      })
    }

    refactorPopupListEl.appendChild(btn)
  }

  refactorPopupEl.style.left = '0px'
  refactorPopupEl.style.top = '0px'
  refactorPopupEl.classList.add('open')

  const rect = refactorPopupEl.getBoundingClientRect()
  const margin = 10
  let x = anchor?.x
  let y = anchor?.y
  if (x === undefined || y === undefined) {
    const coords = view ? view.coordsAtPos(view.state.selection.main.head) : null
    if (coords) {
      x = coords.left
      y = coords.bottom + 6
    } else {
      x = Math.round((window.innerWidth - rect.width) / 2)
      y = Math.round((window.innerHeight - rect.height) / 3)
    }
  }
  const left = Math.max(margin, Math.min(x, window.innerWidth - rect.width - margin))
  const top = Math.max(margin, Math.min(y, window.innerHeight - rect.height - margin))
  refactorPopupEl.style.left = `${left}px`
  refactorPopupEl.style.top = `${top}px`

  if (refactorPopupItems.length > 0) {
    updateRefactorPopupSelection(0)
  }
}

async function openRefactorThisPopup(offset?: number, anchor?: { x: number; y: number }): Promise<void> {
  closeContextMenu()
  closeRefactorModal()
  if (!view) return
  if (isEditorReadOnly) {
    showToast('Cannot refactor in a read-only editor')
    return
  }
  const targetOffset = offset ?? view.state.selection.main.head
  const pos = offsetToLspPosition(targetOffset)
  const hasSymbol = Boolean(pos.word)

  const baseEntries: RefactorPopupEntry[] = [
    {
      kind: 'item',
      numKey: '1',
      label: 'Rename…',
      shortcut: isMac ? '⇧F6' : 'Shift+F6',
      disabled: !hasSymbol,
      action: () => void runRenameDialog(targetOffset)
    },
    {
      kind: 'item',
      numKey: '2',
      label: 'Safe Delete…',
      shortcut: isMac ? '⌥⌫' : 'Alt+Del',
      disabled: !hasSymbol,
      action: () => void runSafeDeleteDialog(targetOffset)
    }
  ]

  renderRefactorPopup(baseEntries, anchor)

  // Also fetch any context-aware refactorings from kotlin-lsp (Extract, Inline, etc.)
  if (!currentPath) return
  const sel = view.state.selection.main
  const startPos = offsetToLspPosition(sel.from)
  const endPos = offsetToLspPosition(sel.to)
  try {
    const res = await orca.plugin.request('lsp.refactorActions', {
      path: currentPath,
      startLine: startPos.line,
      startCharacter: startPos.character,
      endLine: endPos.line,
      endCharacter: endPos.character,
      text: view.state.doc.toString()
    })
    if (!refactorPopupEl.classList.contains('open') || res.actions.length === 0) return
    const combined: RefactorPopupEntry[] = [
      ...baseEntries,
      { kind: 'section', label: 'More Refactorings' },
      ...res.actions.map((act, idx) => ({
        kind: 'item' as const,
        numKey: idx + 3 <= 9 ? String(idx + 3) : undefined,
        label: act.title,
        action: () => void applyServerRefactorAction(act.id, act.title)
      }))
    ]
    renderRefactorPopup(combined, anchor)
  } catch {
    // optional
  }
}

async function applyServerRefactorAction(actionId: string, title: string): Promise<void> {
  try {
    const res = await orca.plugin.request('lsp.applyRefactorAction', {
      actionId,
      currentPath: currentPath ?? undefined
    })
    if (!res.ok) {
      showToast(res.error || `Failed to apply "${title}"`)
      return
    }
    if (res.updatedCurrentText !== undefined) {
      applyExternalDocumentText(res.updatedCurrentText)
    }
    showToast(
      `Applied "${title}" (${res.totalEdits} ${res.totalEdits === 1 ? 'edit' : 'edits'} in ${res.affectedFiles} ${res.affectedFiles === 1 ? 'file' : 'files'})`,
      { undoable: res.canUndo }
    )
  } catch (err) {
    showToast(`Refactor failed: ${err instanceof Error ? err.message : String(err)}`)
  }
}

function closeRefactorModal(): void {
  if (!refactorModalEl.classList.contains('open')) return
  refactorModalEl.classList.remove('open')
  modalBodyEl.innerHTML = ''
  modalFooterEl.innerHTML = ''
  view?.focus()
}

function openRefactorModal(title: string): void {
  closeContextMenu()
  closeRefactorPopup()
  modalTitleEl.textContent = title
  modalBodyEl.innerHTML = ''
  modalFooterEl.innerHTML = ''
  refactorModalEl.classList.add('open')
}

function renderRenamePreviewSection(container: HTMLElement, preview: RefactorPreview): void {
  container.innerHTML = ''
  const summary = document.createElement('div')
  summary.className = 'modal-sub'
  summary.textContent = `Preview: ${preview.totalEdits} ${preview.totalEdits === 1 ? 'occurrence' : 'occurrences'} across ${preview.affectedFiles} ${preview.affectedFiles === 1 ? 'file' : 'files'}${preview.fileOps.length > 0 ? ` (+ ${preview.fileOps.length} file ${preview.fileOps.length === 1 ? 'rename' : 'operations'})` : ''}`
  container.appendChild(summary)

  const list = document.createElement('div')
  list.className = 'modal-list'

  for (const op of preview.fileOps) {
    const row = document.createElement('div')
    row.className = 'modal-usage-row'
    const content = document.createElement('div')
    content.className = 'modal-usage-content'
    const loc = document.createElement('div')
    loc.className = 'modal-usage-loc'
    loc.textContent =
      op.kind === 'rename'
        ? `Rename file: ${op.relativePath} → ${op.newRelativePath}`
        : `${op.kind.toUpperCase()} file: ${op.relativePath}`
    content.appendChild(loc)
    row.appendChild(content)
    list.appendChild(row)
  }

  for (const file of preview.files) {
    for (const occ of file.occurrences) {
      const row = document.createElement('div')
      row.className = 'modal-usage-row'
      row.style.cursor = 'pointer'
      const content = document.createElement('div')
      content.className = 'modal-usage-content'

      const loc = document.createElement('div')
      loc.className = 'modal-usage-loc'
      loc.textContent = `${file.relativePath}:${occ.line + 1}:${occ.character + 1}`

      const code = document.createElement('div')
      code.className = 'modal-usage-code'
      code.textContent = `${occ.before}  →  ${occ.after}`

      content.appendChild(loc)
      content.appendChild(code)
      row.appendChild(content)
      row.addEventListener('click', () => {
        void navigateToLocation({
          path: file.path,
          relativePath: file.relativePath,
          line: occ.line,
          character: occ.character,
          endLine: occ.endLine,
          endCharacter: occ.endCharacter
        })
      })
      list.appendChild(row)
    }
  }
  container.appendChild(list)
}

async function runRenameDialog(offset?: number): Promise<void> {
  if (isEditorReadOnly) {
    showToast('Cannot rename in a read-only editor')
    return
  }
  if (!view || !(await ensureDocumentResolved({ refreshIndex: true })) || !currentPath) {
    showToast('File path not resolved in workspace yet')
    return
  }

  const targetOffset = offset ?? view.state.selection.main.head
  const pos = offsetToLspPosition(targetOffset)
  if (!pos.word) {
    showToast('Place cursor on a symbol to rename')
    return
  }

  const docText = view.state.doc.toString()
  let initialName = pos.word
  try {
    const prep = await orca.plugin.request('lsp.prepareRename', {
      path: currentPath,
      line: pos.line,
      character: pos.character,
      text: docText
    })
    if (!prep.canRename) {
      showToast(prep.reason || `Cannot rename "${pos.word}"`)
      return
    }
    if (prep.placeholder) {
      initialName = prep.placeholder
    }
  } catch {
    // Fall back to word under cursor
  }

  openRefactorModal('Rename')

  const sub = document.createElement('div')
  sub.className = 'modal-sub'
  sub.textContent = `Rename '${initialName}' and all related references across the workspace:`
  modalBodyEl.appendChild(sub)

  const input = document.createElement('input')
  input.type = 'text'
  input.className = 'modal-input'
  input.value = initialName
  input.spellcheck = false
  input.autocomplete = 'off'
  modalBodyEl.appendChild(input)

  const errEl = document.createElement('div')
  errEl.className = 'modal-error'
  modalBodyEl.appendChild(errEl)

  const previewContainer = document.createElement('div')
  previewContainer.style.display = 'flex'
  previewContainer.style.flexDirection = 'column'
  previewContainer.style.gap = '6px'
  modalBodyEl.appendChild(previewContainer)

  const cancelBtn = document.createElement('button')
  cancelBtn.type = 'button'
  cancelBtn.className = 'btn'
  cancelBtn.textContent = 'Cancel'
  cancelBtn.addEventListener('click', () => closeRefactorModal())

  const previewBtn = document.createElement('button')
  previewBtn.type = 'button'
  previewBtn.className = 'btn'
  previewBtn.textContent = 'Preview'

  const refactorBtn = document.createElement('button')
  refactorBtn.type = 'button'
  refactorBtn.className = 'btn btn-primary'
  refactorBtn.textContent = 'Refactor'

  const validateInput = (): string | null => {
    const val = input.value.trim()
    if (!val) return 'New name cannot be empty'
    if (val === initialName) return 'Enter a different name'
    if (!/^(`[^`\r\n]+`|[A-Za-z_][A-Za-z0-9_]*)$/.test(val)) {
      return 'Invalid Kotlin identifier'
    }
    return null
  }

  const syncButtons = () => {
    const err = validateInput()
    const unchanged = input.value.trim() === initialName
    errEl.textContent = unchanged ? '' : err || ''
    refactorBtn.disabled = Boolean(err)
    previewBtn.disabled = Boolean(err)
  }

  const doPreview = async () => {
    const err = validateInput()
    if (err) {
      errEl.textContent = err
      return
    }
    if (!currentPath || !view) return
    previewBtn.disabled = true
    previewBtn.textContent = 'Loading…'
    errEl.textContent = ''
    try {
      const res = await orca.plugin.request('lsp.renamePreview', {
        path: currentPath,
        line: pos.line,
        character: pos.character,
        newName: input.value.trim(),
        text: view.state.doc.toString()
      })
      if (!res.ok || !res.preview) {
        errEl.textContent = res.error || 'No rename edits available'
      } else {
        renderRenamePreviewSection(previewContainer, res.preview)
      }
    } catch (e) {
      errEl.textContent = e instanceof Error ? e.message : String(e)
    } finally {
      previewBtn.textContent = 'Preview'
      syncButtons()
    }
  }

  const doApply = async () => {
    const err = validateInput()
    if (err) {
      errEl.textContent = err
      return
    }
    if (!currentPath || !view) return
    refactorBtn.disabled = true
    previewBtn.disabled = true
    refactorBtn.textContent = 'Renaming…'
    errEl.textContent = ''
    try {
      const res = await orca.plugin.request('lsp.renameApply', {
        path: currentPath,
        line: pos.line,
        character: pos.character,
        newName: input.value.trim(),
        text: view.state.doc.toString()
      })
      if (!res.ok) {
        errEl.textContent = res.error || 'Rename failed'
        refactorBtn.textContent = 'Refactor'
        syncButtons()
        return
      }
      if (res.updatedCurrentText !== undefined) {
        applyExternalDocumentText(res.updatedCurrentText)
      }
      if (res.renamedCurrentTo) {
        currentPath = res.renamedCurrentTo
      }
      closeRefactorModal()
      showToast(
        res.description ||
          `Renamed '${initialName}' → '${input.value.trim()}' (${res.totalEdits} edits in ${res.affectedFiles} files)`,
        { undoable: res.canUndo }
      )
    } catch (e) {
      errEl.textContent = e instanceof Error ? e.message : String(e)
      refactorBtn.textContent = 'Refactor'
      syncButtons()
    }
  }

  input.addEventListener('input', syncButtons)
  input.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && !refactorBtn.disabled) {
      e.preventDefault()
      void doApply()
    }
  })
  previewBtn.addEventListener('click', () => void doPreview())
  refactorBtn.addEventListener('click', () => void doApply())

  modalFooterEl.appendChild(cancelBtn)
  modalFooterEl.appendChild(previewBtn)
  modalFooterEl.appendChild(refactorBtn)

  syncButtons()
  input.focus()
  input.select()
}

async function runSafeDeleteDialog(offset?: number): Promise<void> {
  if (isEditorReadOnly) {
    showToast('Cannot delete in a read-only editor')
    return
  }
  if (!view || !(await ensureDocumentResolved({ refreshIndex: true })) || !currentPath) {
    showToast('File path not resolved in workspace yet')
    return
  }

  const targetOffset = offset ?? view.state.selection.main.head
  const pos = offsetToLspPosition(targetOffset)
  if (!pos.word) {
    showToast('Place cursor on a symbol to Safe Delete')
    return
  }

  openRefactorModal(`Safe Delete '${pos.word}'`)
  const loading = document.createElement('div')
  loading.className = 'modal-sub'
  loading.textContent = `Searching for usages and callers of '${pos.word}'…`
  modalBodyEl.appendChild(loading)

  const cancelWhileLoading = document.createElement('button')
  cancelWhileLoading.type = 'button'
  cancelWhileLoading.className = 'btn'
  cancelWhileLoading.textContent = 'Cancel'
  cancelWhileLoading.addEventListener('click', () => closeRefactorModal())
  modalFooterEl.appendChild(cancelWhileLoading)

  let plan: SafeDeletePlanResponse
  try {
    plan = await orca.plugin.request('lsp.safeDeleteInspect', {
      path: currentPath,
      line: pos.line,
      character: pos.character,
      symbolLabel: pos.word,
      text: view.state.doc.toString()
    })
  } catch (err) {
    if (!refactorModalEl.classList.contains('open')) return
    closeRefactorModal()
    showToast(`Safe Delete failed: ${err instanceof Error ? err.message : String(err)}`)
    return
  }

  if (!refactorModalEl.classList.contains('open')) return
  modalBodyEl.innerHTML = ''
  modalFooterEl.innerHTML = ''

  if (!plan.ok || !plan.declaration) {
    const errDiv = document.createElement('div')
    errDiv.className = 'modal-error'
    errDiv.textContent = plan.error || 'Could not resolve declaration for Safe Delete'
    modalBodyEl.appendChild(errDiv)
    modalFooterEl.appendChild(cancelWhileLoading)
    return
  }

  const symbolName = plan.symbolName || pos.word
  modalTitleEl.textContent = `Safe Delete '${symbolName}'`

  // Declaration preview box
  const declBox = document.createElement('div')
  declBox.className = 'modal-decl-box'
  const declLoc = document.createElement('div')
  declLoc.className = 'modal-decl-loc'
  declLoc.textContent = `Declaration: ${plan.declaration.relativePath}:${plan.declaration.line + 1}`
  const declCode = document.createElement('div')
  declCode.className = 'modal-decl-code'
  declCode.textContent = plan.declaration.preview
  declBox.appendChild(declLoc)
  declBox.appendChild(declCode)
  modalBodyEl.appendChild(declBox)

  const errEl = document.createElement('div')
  errEl.className = 'modal-error'

  const executeSafeDelete = async (
    mode: 'declarationOnly' | 'declarationAndUsages',
    selectedIds?: string[]
  ) => {
    if (!currentPath || !view) return
    try {
      const res = await orca.plugin.request('lsp.safeDeleteApply', {
        path: currentPath,
        line: pos.line,
        character: pos.character,
        mode,
        selectedUsageIds: selectedIds,
        text: view.state.doc.toString()
      })
      if (!res.ok) {
        errEl.textContent = res.error || 'Safe Delete failed'
        return
      }
      if (res.updatedCurrentText !== undefined) {
        applyExternalDocumentText(res.updatedCurrentText)
      }
      closeRefactorModal()
      showToast(
        res.description ||
          `Deleted '${symbolName}' (${res.totalEdits} ${res.totalEdits === 1 ? 'edit' : 'edits'} in ${res.affectedFiles} ${res.affectedFiles === 1 ? 'file' : 'files'})`,
        { undoable: res.canUndo }
      )
    } catch (e) {
      errEl.textContent = e instanceof Error ? e.message : String(e)
    }
  }

  const cancelBtn = document.createElement('button')
  cancelBtn.type = 'button'
  cancelBtn.className = 'btn'
  cancelBtn.textContent = 'Cancel'
  cancelBtn.addEventListener('click', () => closeRefactorModal())

  if (plan.usages.length === 0) {
    const banner = document.createElement('div')
    banner.className = 'modal-banner safe'
    banner.textContent = plan.indexing
      ? 'No usages found so far (note: Kotlin LSP is still indexing).'
      : 'No usages or callers found across the workspace — safe to delete.'
    modalBodyEl.appendChild(banner)
    modalBodyEl.appendChild(errEl)

    const deleteBtn = document.createElement('button')
    deleteBtn.type = 'button'
    deleteBtn.className = 'btn btn-danger'
    deleteBtn.textContent = 'Delete'
    deleteBtn.addEventListener('click', () => {
      deleteBtn.disabled = true
      deleteBtn.textContent = 'Deleting…'
      void executeSafeDelete('declarationOnly')
    })

    modalFooterEl.appendChild(cancelBtn)
    modalFooterEl.appendChild(deleteBtn)
    deleteBtn.focus()
    return
  }

  // Usages found: show IntelliJ-style warning + selectable usage/caller list
  const fileCount = new Set(plan.usages.map((u) => u.path)).size
  const banner = document.createElement('div')
  banner.className = 'modal-banner warn'
  banner.textContent = `Found ${plan.usages.length} ${plan.usages.length === 1 ? 'usage' : 'usages'} across ${fileCount} ${fileCount === 1 ? 'file' : 'files'}. Review below to delete declaration and callers/usages, or view them first.`
  modalBodyEl.appendChild(banner)

  const selectedIds = new Set<string>(
    plan.usages.filter((u) => u.safeToAutoDelete).map((u) => u.id)
  )
  // If all usages are expressions (none marked safeToAutoDelete), pre-check all so the user can delete them in 1 click if desired
  if (selectedIds.size === 0) {
    for (const u of plan.usages) selectedIds.add(u.id)
  }

  const toolbar = document.createElement('div')
  toolbar.className = 'modal-toolbar'
  const selSummary = document.createElement('span')
  const toolbarLinks = document.createElement('div')
  toolbarLinks.className = 'modal-toolbar-links'

  const selectAllLink = document.createElement('button')
  selectAllLink.type = 'button'
  selectAllLink.className = 'link-btn'
  selectAllLink.textContent = 'Select all'

  const selectSafeLink = document.createElement('button')
  selectSafeLink.type = 'button'
  selectSafeLink.className = 'link-btn'
  selectSafeLink.textContent = 'Calls & imports only'

  const clearSelLink = document.createElement('button')
  clearSelLink.type = 'button'
  clearSelLink.className = 'link-btn'
  clearSelLink.textContent = 'None'

  toolbarLinks.appendChild(selectAllLink)
  toolbarLinks.appendChild(selectSafeLink)
  toolbarLinks.appendChild(clearSelLink)
  toolbar.appendChild(selSummary)
  toolbar.appendChild(toolbarLinks)
  modalBodyEl.appendChild(toolbar)

  const listEl = document.createElement('div')
  listEl.className = 'modal-list'
  const checkboxes = new Map<string, HTMLInputElement>()

  const deleteAllBtn = document.createElement('button')
  deleteAllBtn.type = 'button'
  deleteAllBtn.className = 'btn btn-danger'

  const updateSelectionUi = () => {
    selSummary.textContent = `${selectedIds.size} of ${plan.usages.length} usages selected`
    deleteAllBtn.textContent =
      selectedIds.size > 0
        ? `Delete Declaration & ${selectedIds.size} ${selectedIds.size === 1 ? 'Usage' : 'Usages'}`
        : 'Delete Declaration Only'
  }

  for (const usage of plan.usages) {
    const row = document.createElement('label')
    row.className = 'modal-usage-row'

    const cb = document.createElement('input')
    cb.type = 'checkbox'
    cb.checked = selectedIds.has(usage.id)
    cb.addEventListener('change', () => {
      if (cb.checked) selectedIds.add(usage.id)
      else selectedIds.delete(usage.id)
      updateSelectionUi()
    })
    checkboxes.set(usage.id, cb)

    const content = document.createElement('div')
    content.className = 'modal-usage-content'

    const head = document.createElement('div')
    head.className = 'modal-usage-head'
    const locSpan = document.createElement('span')
    locSpan.className = 'modal-usage-loc'
    locSpan.textContent = `${usage.relativePath}:${usage.line + 1}`

    const badge = document.createElement('span')
    badge.className = `usage-badge ${usage.kind}`
    badge.textContent =
      usage.kind === 'import' ? 'import' : usage.kind === 'statement' ? 'call' : 'expr (review)'

    head.appendChild(locSpan)
    head.appendChild(badge)

    const code = document.createElement('div')
    code.className = 'modal-usage-code'
    code.textContent = usage.preview

    content.appendChild(head)
    content.appendChild(code)
    row.appendChild(cb)
    row.appendChild(content)
    listEl.appendChild(row)
  }

  selectAllLink.addEventListener('click', () => {
    for (const u of plan.usages) {
      selectedIds.add(u.id)
      const cb = checkboxes.get(u.id)
      if (cb) cb.checked = true
    }
    updateSelectionUi()
  })
  selectSafeLink.addEventListener('click', () => {
    selectedIds.clear()
    for (const u of plan.usages) {
      if (u.safeToAutoDelete) selectedIds.add(u.id)
      const cb = checkboxes.get(u.id)
      if (cb) cb.checked = u.safeToAutoDelete
    }
    updateSelectionUi()
  })
  clearSelLink.addEventListener('click', () => {
    selectedIds.clear()
    for (const cb of checkboxes.values()) cb.checked = false
    updateSelectionUi()
  })

  modalBodyEl.appendChild(listEl)
  modalBodyEl.appendChild(errEl)

  const viewUsagesBtn = document.createElement('button')
  viewUsagesBtn.type = 'button'
  viewUsagesBtn.className = 'btn'
  viewUsagesBtn.textContent = 'View Usages'
  viewUsagesBtn.addEventListener('click', () => {
    const locs: LocationItem[] = plan.usages.map((u) => ({
      path: u.path,
      relativePath: u.relativePath,
      line: u.line,
      character: u.character,
      endLine: u.line,
      endCharacter: u.character,
      preview: u.preview
    }))
    closeRefactorModal()
    mergeTabResult(pos, 'references', locs, symbolName)
    openPeekTab('references', locs)
  })

  const deleteDeclOnlyBtn = document.createElement('button')
  deleteDeclOnlyBtn.type = 'button'
  deleteDeclOnlyBtn.className = 'btn'
  deleteDeclOnlyBtn.textContent = 'Delete Anyway'
  deleteDeclOnlyBtn.title = 'Delete declaration only (leave usages)'
  deleteDeclOnlyBtn.addEventListener('click', () => {
    deleteDeclOnlyBtn.disabled = true
    deleteAllBtn.disabled = true
    void executeSafeDelete('declarationOnly')
  })

  deleteAllBtn.addEventListener('click', () => {
    deleteDeclOnlyBtn.disabled = true
    deleteAllBtn.disabled = true
    deleteAllBtn.textContent = 'Deleting…'
    if (selectedIds.size === 0) {
      void executeSafeDelete('declarationOnly')
    } else {
      void executeSafeDelete('declarationAndUsages', [...selectedIds])
    }
  })

  updateSelectionUi()
  modalFooterEl.appendChild(cancelBtn)
  modalFooterEl.appendChild(viewUsagesBtn)
  modalFooterEl.appendChild(deleteDeclOnlyBtn)
  modalFooterEl.appendChild(deleteAllBtn)
  deleteAllBtn.focus()
}

type ContextMenuEntry =
  | { kind: 'separator' }
  | {
      kind: 'item'
      label: string
      shortcut?: string
      disabled?: boolean
      action: () => void
    }

function closeContextMenu(): void {
  if (!contextMenuEl.classList.contains('open')) return
  contextMenuEl.classList.remove('open')
  contextMenuEl.innerHTML = ''
}

async function copySelectionToClipboard(): Promise<boolean> {
  if (!view) return false
  const sel = view.state.selection.main
  if (sel.empty) return false
  const text = view.state.sliceDoc(sel.from, sel.to)
  try {
    await navigator.clipboard.writeText(text)
    return true
  } catch {
    try {
      return document.execCommand('copy')
    } catch {
      return false
    }
  }
}

async function cutSelectionToClipboard(): Promise<void> {
  if (!view || isEditorReadOnly) return
  const sel = view.state.selection.main
  if (sel.empty) return
  const copied = await copySelectionToClipboard()
  if (copied) {
    view.dispatch({ changes: { from: sel.from, to: sel.to, insert: '' } })
  }
  view.focus()
}

async function pasteFromClipboard(): Promise<void> {
  if (!view || isEditorReadOnly) return
  try {
    const text = await navigator.clipboard.readText()
    const sel = view.state.selection.main
    view.dispatch({
      changes: { from: sel.from, to: sel.to, insert: text },
      selection: { anchor: sel.from + text.length }
    })
    view.focus()
  } catch {
    showToast(`Use ${isMac ? '⌘V' : 'Ctrl+V'} to paste`)
  }
}

function openContextMenu(clientX: number, clientY: number, offset: number | null): void {
  if (!view) return
  const targetOffset = offset ?? view.state.selection.main.head
  const pos = offsetToLspPosition(targetOffset)
  const hasSymbol = Boolean(pos.word)
  const sel = view.state.selection.main
  const hasSelection = !sel.empty

  const entries: ContextMenuEntry[] = [
    {
      kind: 'item',
      label: 'Go to Definition',
      shortcut: isMac ? '⌘B' : 'F12',
      disabled: !hasSymbol,
      action: () => void runDefinition(targetOffset)
    },
    {
      kind: 'item',
      label: 'Go to Type Declaration',
      shortcut: isMac ? '⌘⇧B' : 'Ctrl+Shift+B',
      disabled: !hasSymbol,
      action: () => void runTypeDefinition(targetOffset)
    },
    {
      kind: 'item',
      label: 'Go to Implementation(s)',
      shortcut: isMac ? '⌘⌥B' : 'Ctrl+Alt+B',
      disabled: !hasSymbol,
      action: () => void runImplementations(targetOffset)
    },
    {
      kind: 'item',
      label: 'Find Usages',
      shortcut: isMac ? '⌥F7' : 'Shift+F12',
      disabled: !hasSymbol,
      action: () => void runReferences(targetOffset)
    },
    {
      kind: 'item',
      label: 'Find Callers',
      shortcut: isMac ? '⌃⌥H' : 'Ctrl+Alt+H',
      disabled: !hasSymbol,
      action: () => void runCallHierarchy(targetOffset)
    },
    { kind: 'separator' },
    {
      kind: 'item',
      label: 'Refactor This…',
      shortcut: isMac ? '⌃T' : 'Ctrl+Alt+Shift+T',
      disabled: isEditorReadOnly,
      action: () => void openRefactorThisPopup(targetOffset, { x: clientX, y: clientY })
    },
    {
      kind: 'item',
      label: 'Refactor: Rename…',
      shortcut: isMac ? '⇧F6' : 'Shift+F6',
      disabled: !hasSymbol || isEditorReadOnly,
      action: () => void runRenameDialog(targetOffset)
    },
    {
      kind: 'item',
      label: 'Refactor: Safe Delete…',
      shortcut: isMac ? '⌥⌫' : 'Alt+Del',
      disabled: !hasSymbol || isEditorReadOnly,
      action: () => void runSafeDeleteDialog(targetOffset)
    },
    { kind: 'separator' },
    {
      kind: 'item',
      label: 'Cut',
      shortcut: isMac ? '⌘X' : 'Ctrl+X',
      disabled: !hasSelection || isEditorReadOnly,
      action: () => void cutSelectionToClipboard()
    },
    {
      kind: 'item',
      label: 'Copy',
      shortcut: isMac ? '⌘C' : 'Ctrl+C',
      disabled: !hasSelection,
      action: () => {
        void copySelectionToClipboard()
        view?.focus()
      }
    },
    {
      kind: 'item',
      label: 'Paste',
      shortcut: isMac ? '⌘V' : 'Ctrl+V',
      disabled: isEditorReadOnly,
      action: () => void pasteFromClipboard()
    },
    {
      kind: 'item',
      label: 'Select All',
      shortcut: isMac ? '⌘A' : 'Ctrl+A',
      action: () => {
        if (!view) return
        view.dispatch({ selection: { anchor: 0, head: view.state.doc.length } })
        view.focus()
      }
    }
  ]

  contextMenuEl.innerHTML = ''
  for (const entry of entries) {
    if (entry.kind === 'separator') {
      const sep = document.createElement('div')
      sep.className = 'context-menu-sep'
      sep.setAttribute('role', 'separator')
      contextMenuEl.appendChild(sep)
      continue
    }
    const btn = document.createElement('button')
    btn.type = 'button'
    btn.className = 'context-menu-item'
    btn.setAttribute('role', 'menuitem')
    btn.disabled = Boolean(entry.disabled)

    const labelSpan = document.createElement('span')
    labelSpan.textContent = entry.label
    btn.appendChild(labelSpan)

    if (entry.shortcut) {
      const shortcutSpan = document.createElement('span')
      shortcutSpan.className = 'context-menu-shortcut'
      shortcutSpan.textContent = entry.shortcut
      btn.appendChild(shortcutSpan)
    }

    btn.addEventListener('click', (ev) => {
      ev.stopPropagation()
      closeContextMenu()
      entry.action()
    })
    contextMenuEl.appendChild(btn)
  }

  // Show off-screen briefly to measure, then clamp inside viewport
  contextMenuEl.style.left = '0px'
  contextMenuEl.style.top = '0px'
  contextMenuEl.classList.add('open')

  const rect = contextMenuEl.getBoundingClientRect()
  const margin = 8
  const left = Math.max(margin, Math.min(clientX, window.innerWidth - rect.width - margin))
  const top = Math.max(margin, Math.min(clientY, window.innerHeight - rect.height - margin))
  contextMenuEl.style.left = `${left}px`
  contextMenuEl.style.top = `${top}px`
}

async function bootstrap(): Promise<void> {
  const docSession = await orca.document!.session<string>()
  isEditorReadOnly = Boolean(docSession.readOnly)

  // Sync Orca typography
  try {
    const typo = await orca.host.call('editor.readTypography')
    applyTypography(typo)
  } catch {
    // optional
  }
  orca.on('editor.typography.changed', (typo) => applyTypography(typo))

  // Sync Orca theme
  orca.on('theme', (t) => {
    if (!view) return
    view.dispatch({
      effects: themeCompartment.reconfigure(syntaxHighlighting(buildHighlightStyle(t.colorScheme === 'dark')))
    })
  })

  // Hover tooltip powered by Kotlin LSP
  const lspHover = hoverTooltip(async (editorView: any, pos: number) => {
    if (!currentPath) return null
    const lspPos = offsetToLspPosition(pos)
    if (!lspPos.word) return null
    try {
      const res = await orca.plugin.request('lsp.hover', {
        path: currentPath,
        line: lspPos.line,
        character: lspPos.character,
        text: editorView.state.doc.toString()
      })
      if (!res.markdown) return null
      return {
        pos,
        above: true,
        create() {
          const dom = document.createElement('div')
          dom.className = 'hover-body'
          dom.textContent = res.markdown!.replace(/```[a-z]*\n?/gi, '').replace(/```/g, '').trim()
          return { dom }
        }
      }
    } catch {
      return null
    }
  }, { hoverTime: 450 })

  const state = EditorState.create({
    doc: docSession.value,
    extensions: [
      lineNumbers(),
      highlightActiveLineGutter(),
      highlightSpecialChars(),
      history(),
      foldGutter(),
      drawSelection(),
      dropCursor(),
      indentOnInput(),
      bracketMatching(),
      rectangularSelection(),
      crosshairCursor(),
      highlightActiveLine(),
      highlightSelectionMatches(),
      lintGutter(),
      jumpLineField,
      searchHighlightsField,
      cmdHoverField,
      StreamLanguage.define(kotlin),
      themeCompartment.of(syntaxHighlighting(buildHighlightStyle(isDarkMode()))),
      readOnlyCompartment.of(EditorState.readOnly.of(docSession.readOnly)),
      lspHover,
      keymap.of([
        ...defaultKeymap,
        ...historyKeymap,
        ...foldKeymap,
        indentWithTab,
        { key: 'Mod-f', run: () => { openSearchBar({ expandReplace: false }); return true } },
        { key: 'Mod-r', run: () => { openSearchBar({ expandReplace: true }); return true } },
        { key: 'Mod-Alt-f', run: () => { openSearchBar({ expandReplace: true }); return true } },
        { key: 'Ctrl-h', run: () => { openSearchBar({ expandReplace: true }); return true } },
        {
          key: 'Mod-g',
          run: () => {
            if (!searchState.open) return false
            navigateSearchMatch(1)
            return true
          }
        },
        {
          key: 'Mod-Shift-g',
          run: () => {
            if (!searchState.open) return false
            navigateSearchMatch(-1)
            return true
          }
        },
        {
          key: 'F3',
          run: () => {
            if (!searchState.open) return false
            navigateSearchMatch(1)
            return true
          }
        },
        {
          key: 'Shift-F3',
          run: () => {
            if (!searchState.open) return false
            navigateSearchMatch(-1)
            return true
          }
        },
        { key: 'F12', run: () => { void runSmartNavigation(); return true } },
        { key: 'Mod-b', run: () => { void runSmartNavigation(); return true } },
        { key: 'Mod-Shift-b', run: () => { void runTypeDefinition(); return true } },
        { key: 'Shift-F12', run: () => { void runReferences(); return true } },
        { key: 'Alt-F7', run: () => { void runReferences(); return true } },
        { key: 'Mod-Alt-b', run: () => { void runImplementations(); return true } },
        { key: 'Ctrl-Alt-h', run: () => { void runCallHierarchy(); return true } },
        { key: 'Mod-[', run: () => { void runNavigateBack(); return true } },
        { key: 'Mod-]', run: () => { void runNavigateForward(); return true } },
        { key: 'Mod-Alt-ArrowLeft', run: () => { void runNavigateBack(); return true } },
        { key: 'Mod-Alt-ArrowRight', run: () => { void runNavigateForward(); return true } },
        { key: 'Ctrl-t', run: () => { void openRefactorThisPopup(); return true } },
        { key: 'Ctrl-Alt-Shift-t', run: () => { void openRefactorThisPopup(); return true } },
        { key: 'Shift-F6', run: () => { void runRenameDialog(); return true } },
        { key: 'F2', run: () => { void runRenameDialog(); return true } },
        { key: 'Alt-Delete', run: () => { void runSafeDeleteDialog(); return true } },
        { key: 'Alt-Backspace', run: () => { void runSafeDeleteDialog(); return true } }
      ]),
      EditorView.updateListener.of((update: any) => {
        if (update.docChanged) {
          if (searchState.open) {
            recomputeSearch({ scrollToActive: false })
          }
          if (!suppressEditorChange) {
            const nextText = update.state.doc.toString()
            docSession.change(nextText)
            if (currentPath) {
              if (syncTimer !== null) window.clearTimeout(syncTimer)
              syncTimer = window.setTimeout(() => {
                if (currentPath) {
                  void orca.plugin.request('lsp.syncDocument', { path: currentPath, text: nextText }).catch(() => {})
                }
              }, 350)
            }
          }
          return
        }
        if (update.selectionSet && !update.docChanged && !suppressCursorInspect) {
          scheduleCursorInspect()
        }
      }),
      EditorView.domEventHandlers({
        mousemove(event: MouseEvent) {
          lastMouseCoords = { x: event.clientX, y: event.clientY }
          cmdKeyHeld = event.metaKey || event.ctrlKey
          if (cmdKeyHeld) {
            view?.dom?.classList.add('cmd-held')
            updateCmdHoverLink(lastMouseCoords)
          } else {
            view?.dom?.classList.remove('cmd-held')
            clearCmdHoverLink()
          }
          return false
        },
        mouseleave() {
          lastMouseCoords = null
          clearCmdHoverLink()
          return false
        },
        mousedown(event: MouseEvent, editorView: any) {
          closeContextMenu()
          if ((event.metaKey || event.ctrlKey) && event.button === 0) {
            const pos = editorView.posAtCoords({ x: event.clientX, y: event.clientY })
            if (pos !== null) {
              event.preventDefault()
              clearCmdHoverLink()
              suppressCursorInspect = true
              try {
                editorView.dispatch({ selection: { anchor: pos } })
              } finally {
                suppressCursorInspect = false
              }
              if (event.altKey) {
                void runImplementations(pos)
              } else {
                void runSmartNavigation(pos)
              }
              return true
            }
          }
          return false
        },
        contextmenu(event: MouseEvent, editorView: any) {
          event.preventDefault()
          clearCmdHoverLink()
          const pos = editorView.posAtCoords({ x: event.clientX, y: event.clientY })
          if (pos !== null) {
            const sel = editorView.state.selection.main
            const insideSelection = !sel.empty && pos >= sel.from && pos <= sel.to
            if (!insideSelection) {
              editorView.dispatch({ selection: { anchor: pos } })
            }
          }
          openContextMenu(event.clientX, event.clientY, pos)
          return true
        }
      })
    ]
  })

  view = new EditorView({ state, parent: editorHost })

  // Cursor pointer & IntelliJ-style blue underline feedback when holding Cmd / Ctrl
  window.addEventListener('keydown', (e) => {
    const modPressed = isMac ? e.metaKey && !e.ctrlKey : e.ctrlKey && !e.metaKey
    const keyLower = e.key.toLowerCase()
    if (modPressed && !e.shiftKey && !e.altKey && keyLower === 'f') {
      e.preventDefault()
      openSearchBar({ expandReplace: false })
      return
    }
    if (
      (modPressed && !e.shiftKey && !e.altKey && keyLower === 'r') ||
      (isMac && e.metaKey && e.altKey && !e.ctrlKey && !e.shiftKey && keyLower === 'f') ||
      (!isMac && e.ctrlKey && !e.metaKey && !e.altKey && !e.shiftKey && keyLower === 'h')
    ) {
      e.preventDefault()
      openSearchBar({ expandReplace: true })
      return
    }
    if (searchState.open && ((modPressed && !e.altKey && keyLower === 'g') || (!e.metaKey && !e.ctrlKey && !e.altKey && e.key === 'F3'))) {
      e.preventDefault()
      navigateSearchMatch(e.shiftKey ? -1 : 1)
      return
    }
    if (e.key === 'Escape' && refactorModalEl.classList.contains('open')) {
      e.preventDefault()
      closeRefactorModal()
      return
    }
    if (refactorPopupEl.classList.contains('open')) {
      if (e.key === 'Escape') {
        e.preventDefault()
        closeRefactorPopup()
        view?.focus()
        return
      }
      if (e.key === 'ArrowDown') {
        e.preventDefault()
        updateRefactorPopupSelection(refactorPopupSelectedIdx + 1)
        return
      }
      if (e.key === 'ArrowUp') {
        e.preventDefault()
        updateRefactorPopupSelection(refactorPopupSelectedIdx - 1)
        return
      }
      if (e.key === 'Enter' && refactorPopupItems[refactorPopupSelectedIdx]) {
        e.preventDefault()
        const act = refactorPopupItems[refactorPopupSelectedIdx].action
        closeRefactorPopup()
        act()
        return
      }
      if (/^[1-9]$/.test(e.key) && !e.metaKey && !e.ctrlKey && !e.altKey) {
        const match = refactorPopupItems.find((it) => it.numKey === e.key)
        if (match) {
          e.preventDefault()
          closeRefactorPopup()
          match.action()
          return
        }
      }
    }
    if (e.key === 'Escape' && contextMenuEl.classList.contains('open')) {
      e.preventDefault()
      closeContextMenu()
      view?.focus()
      return
    }
    if (e.key === 'Escape' && searchState.open) {
      e.preventDefault()
      closeSearchBar()
      return
    }
    if (contextMenuEl.classList.contains('open') && (e.key === 'ArrowDown' || e.key === 'ArrowUp')) {
      e.preventDefault()
      const items = Array.from(
        contextMenuEl.querySelectorAll<HTMLButtonElement>('.context-menu-item:not(:disabled)')
      )
      if (items.length > 0) {
        const idx = items.indexOf(document.activeElement as HTMLButtonElement)
        const nextIdx =
          e.key === 'ArrowDown'
            ? (idx + 1) % items.length
            : (idx - 1 + items.length) % items.length
        items[nextIdx].focus()
      }
      return
    }
    if (e.metaKey || e.ctrlKey) {
      cmdKeyHeld = true
      view?.dom?.classList.add('cmd-held')
      updateCmdHoverLink(lastMouseCoords)
    }
  })
  window.addEventListener('keyup', (e) => {
    if (!e.metaKey && !e.ctrlKey) {
      cmdKeyHeld = false
      view?.dom?.classList.remove('cmd-held')
      clearCmdHoverLink()
    }
  })
  window.addEventListener('mousedown', (e) => {
    if (contextMenuEl.classList.contains('open') && !contextMenuEl.contains(e.target as Node)) {
      closeContextMenu()
    }
    if (refactorPopupEl.classList.contains('open') && !refactorPopupEl.contains(e.target as Node)) {
      closeRefactorPopup()
    }
  })
  refactorModalEl.addEventListener('mousedown', (e) => {
    if (e.target === refactorModalEl) {
      closeRefactorModal()
    }
  })
  modalCloseBtn.addEventListener('click', () => closeRefactorModal())
  window.addEventListener('resize', () => {
    closeContextMenu()
    closeRefactorPopup()
  })
  view.scrollDOM.addEventListener(
    'scroll',
    () => {
      closeContextMenu()
      closeRefactorPopup()
    },
    { passive: true }
  )
  window.addEventListener('blur', () => {
    cmdKeyHeld = false
    lastMouseCoords = null
    view?.dom?.classList.remove('cmd-held')
    clearCmdHoverLink()
    closeContextMenu()
    closeRefactorPopup()
  })

  // External file changes (e.g. an AI agent edited this file)
  docSession.onReplace((nextText) => {
    if (!view || nextText === view.state.doc.toString()) return
    suppressEditorChange = true
    try {
      view.dispatch({
        changes: { from: 0, to: view.state.doc.length, insert: nextText }
      })
    } finally {
      suppressEditorChange = false
    }
    if (currentPath) {
      void orca.plugin.request('lsp.syncDocument', { path: currentPath, text: nextText }).catch(() => {})
    }
  })

  // Top Search & Replace bar
  bindSearchBarEvents()

  // Topbar Refactor & Back / Forward navigation buttons
  btnRefactor.addEventListener('click', () => {
    const rect = btnRefactor.getBoundingClientRect()
    void openRefactorThisPopup(undefined, { x: rect.left, y: rect.bottom + 6 })
  })
  btnNavBack.addEventListener('click', () => void runNavigateBack())
  btnNavForward.addEventListener('click', () => void runNavigateForward())

  // Bottom result pane pill tabs
  btnDef.addEventListener('click', () => void onPillClick('definitions'))
  btnRefs.addEventListener('click', () => void onPillClick('references'))
  btnCalls.addEventListener('click', () => void onPillClick('callers'))
  btnImpl.addEventListener('click', () => void onPillClick('implementations'))
  peekClose.addEventListener('click', () => closePeek())
  renderPills()

  // Worker events
  orca.plugin.on('lsp.statusChanged', (status) => updateStatusUi(status))
  orca.plugin.on('lsp.diagnosticsUpdated', (payload) => {
    if (currentPath && payload.path === currentPath) {
      applyDiagnostics(payload.diagnostics)
    }
  })
  orca.plugin.on('lsp.filesUpdated', (payload: FilesUpdatedEvent) => {
    if (!currentPath) return
    for (const file of payload.files) {
      if (file.path === currentPath) {
        if (file.renamedTo) {
          currentPath = file.renamedTo
        }
        if (file.text !== undefined) {
          applyExternalDocumentText(file.text)
        }
      }
    }
  })
  orca.plugin.on('lsp.navigate', (nav: PendingNavigation) => {
    if (currentPath && nav.path === currentPath) {
      scrollToNavigation(nav)
      if (view) {
        lastScheduledKey = null
        void inspectSymbolAt(view.state.selection.main.head, { force: true })
      }
    } else {
      void resumePendingNavigation()
    }
  })
  window.addEventListener('focus', () => void resumePendingNavigation())
  document.addEventListener('visibilitychange', () => {
    if (!document.hidden) void resumePendingNavigation()
  })

  // Initial status + resolve file path in focused workspace
  void orca.plugin.request('lsp.status').then(updateStatusUi).catch(() => {})
  await ensureDocumentResolved()
  await resumePendingNavigation()
}

void bootstrap()

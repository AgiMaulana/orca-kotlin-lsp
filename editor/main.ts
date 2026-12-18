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
  searchKeymap,
  setDiagnostics,
  StateEffect,
  StateField,
  StreamLanguage,
  syntaxHighlighting,
  tags
} from './vendor/codemirror.js'
import type {
  DiagnosticItem,
  LocationItem,
  LspStatusSnapshot,
  PendingNavigation
} from '../src/protocol.ts'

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

function showToast(msg: string): void {
  toastEl.textContent = msg
  toastEl.classList.add('show')
  if (toastTimer !== null) window.clearTimeout(toastTimer)
  toastTimer = window.setTimeout(() => toastEl.classList.remove('show'), 2600)
}

function updateStatusUi(status: LspStatusSnapshot): void {
  const becameReady = lastLspState !== 'ready' && status.state === 'ready'
  lastLspState = status.state
  statusDot.className = `status-dot ${status.state}`
  statusDot.title = status.error ? `Error: ${status.error}` : `${status.state}: ${status.detail}`
  if (becameReady && view && currentPath) {
    lastScheduledKey = null
    void inspectSymbolAt(view.state.selection.main.head, { force: true })
  }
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

function offsetToLspPosition(offset: number): {
  line: number
  character: number
  word: string
  wordStart: number
} {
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
    wordStart: start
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
  if (!view || !currentPath) {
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

async function navigateToLocation(
  loc: LocationItem,
  opts?: { suppressInspect?: boolean }
): Promise<void> {
  if (currentPath && loc.path === currentPath) {
    jumpToLine(loc.line, loc.character, opts)
    return
  }
  await orca.plugin.request('lsp.openLocation', {
    path: loc.path,
    line: loc.line,
    character: loc.character
  })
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

async function runDefinition(offset?: number, forcePeek = false): Promise<void> {
  if (!view || !currentPath) {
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
  if (!view || !currentPath) {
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

async function runImplementations(offset?: number, forcePeek = false): Promise<void> {
  if (!view || !currentPath) {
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
  if (!view || !currentPath) {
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

async function bootstrap(): Promise<void> {
  const docSession = await orca.document!.session<string>()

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
      cmdHoverField,
      StreamLanguage.define(kotlin),
      themeCompartment.of(syntaxHighlighting(buildHighlightStyle(isDarkMode()))),
      readOnlyCompartment.of(EditorState.readOnly.of(docSession.readOnly)),
      lspHover,
      keymap.of([
        ...defaultKeymap,
        ...historyKeymap,
        ...searchKeymap,
        ...foldKeymap,
        indentWithTab,
        { key: 'F12', run: () => { void runDefinition(); return true } },
        { key: 'Mod-b', run: () => { void runDefinition(); return true } },
        { key: 'Shift-F12', run: () => { void runReferences(); return true } },
        { key: 'Alt-F7', run: () => { void runReferences(); return true } },
        { key: 'Mod-Alt-b', run: () => { void runImplementations(); return true } },
        { key: 'Ctrl-Alt-h', run: () => { void runCallHierarchy(); return true } }
      ]),
      EditorView.updateListener.of((update: any) => {
        if (update.docChanged && !suppressEditorChange) {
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
              void runDefinition(pos)
              return true
            }
          }
          return false
        }
      })
    ]
  })

  view = new EditorView({ state, parent: editorHost })

  // Cursor pointer & IntelliJ-style blue underline feedback when holding Cmd / Ctrl
  window.addEventListener('keydown', (e) => {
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
  window.addEventListener('blur', () => {
    cmdKeyHeld = false
    lastMouseCoords = null
    view?.dom?.classList.remove('cmd-held')
    clearCmdHoverLink()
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
  orca.plugin.on('lsp.navigate', (nav: PendingNavigation) => {
    if (currentPath && nav.path === currentPath) {
      jumpToLine(nav.line, nav.character)
      if (view) {
        lastScheduledKey = null
        void inspectSymbolAt(view.state.selection.main.head, { force: true })
      }
    }
  })

  // Initial status + resolve file path in focused workspace
  void orca.plugin.request('lsp.status').then(updateStatusUi).catch(() => {})
  try {
    const resolved = await orca.plugin.request('lsp.resolveDocument', {
      text: docSession.value
    })
    currentPath = resolved.path
    currentRelPath = resolved.relativePath
    filePathEl.textContent = resolved.relativePath || 'Unresolved Kotlin file (unsaved or outside workspace)'
    filePathEl.title = resolved.path || ''
    if (resolved.diagnostics.length > 0) {
      applyDiagnostics(resolved.diagnostics)
    }
    if (resolved.pendingNav) {
      jumpToLine(resolved.pendingNav.line, resolved.pendingNav.character)
    }
    if (currentPath) {
      scheduleCursorInspect()
    }
  } catch (err) {
    filePathEl.textContent = `Kotlin LSP unavailable: ${err instanceof Error ? err.message : String(err)}`
  }
}

void bootstrap()

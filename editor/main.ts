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

const statusDot = document.getElementById('status-dot') as HTMLElement
const filePathEl = document.getElementById('file-path') as HTMLElement
const editorHost = document.getElementById('editor') as HTMLElement
const toastEl = document.getElementById('toast') as HTMLElement
const peekDrawer = document.getElementById('peek') as HTMLElement
const peekTitle = document.getElementById('peek-title') as HTMLElement
const peekList = document.getElementById('peek-list') as HTMLElement
const peekClose = document.getElementById('peek-close') as HTMLButtonElement
const btnDef = document.getElementById('btn-def') as HTMLButtonElement
const btnRefs = document.getElementById('btn-refs') as HTMLButtonElement
const btnCalls = document.getElementById('btn-calls') as HTMLButtonElement
const btnImpl = document.getElementById('btn-impl') as HTMLButtonElement

let currentPath: string | null = null
let currentRelPath: string | null = null
let view: any = null
let suppressEditorChange = false
let syncTimer: number | null = null
let toastTimer: number | null = null

const themeCompartment = new Compartment()
const readOnlyCompartment = new Compartment()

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
  statusDot.className = `status-dot ${status.state}`
  statusDot.title = status.error ? `Error: ${status.error}` : `${status.state}: ${status.detail}`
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

function offsetToLspPosition(offset: number): { line: number; character: number; word: string } {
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
    word: text.slice(start, end)
  }
}

function jumpToLine(lineZeroBased: number, charZeroBased = 0): void {
  if (!view) return
  const lineNum = Math.min(Math.max(1, lineZeroBased + 1), view.state.doc.lines)
  const lineObj = view.state.doc.line(lineNum)
  const pos = Math.min(lineObj.from + Math.max(0, charZeroBased), lineObj.to)
  view.dispatch({
    selection: { anchor: pos },
    effects: [EditorView.scrollIntoView(pos, { y: 'center' }), setJumpLine.of(lineZeroBased)]
  })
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

function openPeek(title: string, locations: LocationItem[]): void {
  peekTitle.textContent = `${title} (${locations.length})`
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
      btn.addEventListener('click', () => void navigateToLocation(loc))
      peekList.appendChild(btn)
    }
  }
  peekDrawer.classList.add('open')
}

async function navigateToLocation(loc: LocationItem): Promise<void> {
  if (currentPath && loc.path === currentPath) {
    jumpToLine(loc.line, loc.character)
    return
  }
  await orca.plugin.request('lsp.openLocation', {
    path: loc.path,
    line: loc.line,
    character: loc.character
  })
}

async function runDefinition(offset?: number): Promise<void> {
  if (!view || !currentPath) {
    showToast('File path not resolved in workspace yet')
    return
  }
  const pos = offsetToLspPosition(offset ?? view.state.selection.main.head)
  try {
    const res = await orca.plugin.request('lsp.definition', {
      path: currentPath,
      line: pos.line,
      character: pos.character,
      text: view.state.doc.toString()
    })
    if (res.locations.length === 0) {
      showToast(res.indexing ? 'Kotlin LSP is still indexing…' : `No definition found for "${pos.word || 'symbol'}"`)
      return
    }
    if (res.locations.length === 1) {
      await navigateToLocation(res.locations[0])
    } else {
      openPeek(`Definitions of ${pos.word || 'symbol'}`, res.locations)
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
  const pos = offsetToLspPosition(offset ?? view.state.selection.main.head)
  try {
    const res = await orca.plugin.request('lsp.references', {
      path: currentPath,
      line: pos.line,
      character: pos.character,
      symbolLabel: pos.word || currentRelPath || 'symbol',
      includeDeclaration: false,
      text: view.state.doc.toString()
    })
    openPeek(`Usages of ${pos.word || 'symbol'}`, res.locations)
    if (res.indexing && res.locations.length === 0) {
      showToast('Kotlin LSP is still indexing…')
    }
  } catch (err) {
    showToast(`Find Usages failed: ${err instanceof Error ? err.message : String(err)}`)
  }
}

async function runImplementations(offset?: number): Promise<void> {
  if (!view || !currentPath) {
    showToast('File path not resolved in workspace yet')
    return
  }
  const pos = offsetToLspPosition(offset ?? view.state.selection.main.head)
  try {
    const res = await orca.plugin.request('lsp.implementation', {
      path: currentPath,
      line: pos.line,
      character: pos.character,
      text: view.state.doc.toString()
    })
    if (res.locations.length === 1) {
      await navigateToLocation(res.locations[0])
    } else {
      openPeek(`Implementations of ${pos.word || 'symbol'}`, res.locations)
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
  const pos = offsetToLspPosition(offset ?? view.state.selection.main.head)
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
    openPeek(`Callers of ${res.item?.name || pos.word || 'symbol'}`, locs)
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
        if (!update.docChanged || suppressEditorChange) return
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
      }),
      EditorView.domEventHandlers({
        mousedown(event: MouseEvent, editorView: any) {
          if ((event.metaKey || event.ctrlKey) && event.button === 0) {
            const pos = editorView.posAtCoords({ x: event.clientX, y: event.clientY })
            if (pos !== null) {
              event.preventDefault()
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

  // Cursor pointer visual feedback when holding Cmd / Ctrl
  window.addEventListener('keydown', (e) => {
    if (e.metaKey || e.ctrlKey) view?.dom?.classList.add('cmd-held')
  })
  window.addEventListener('keyup', (e) => {
    if (!e.metaKey && !e.ctrlKey) view?.dom?.classList.remove('cmd-held')
  })
  window.addEventListener('blur', () => view?.dom?.classList.remove('cmd-held'))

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

  // Toolbar buttons
  btnDef.addEventListener('click', () => void runDefinition())
  btnRefs.addEventListener('click', () => void runReferences())
  btnCalls.addEventListener('click', () => void runCallHierarchy())
  btnImpl.addEventListener('click', () => void runImplementations())
  peekClose.addEventListener('click', () => peekDrawer.classList.remove('open'))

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
  } catch (err) {
    filePathEl.textContent = `Kotlin LSP unavailable: ${err instanceof Error ? err.message : String(err)}`
  }
}

void bootstrap()

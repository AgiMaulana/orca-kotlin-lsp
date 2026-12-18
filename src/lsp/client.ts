import fs from 'node:fs'
import net from 'node:net'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

export interface LspPosition {
  line: number
  character: number
}

export interface LspRange {
  start: LspPosition
  end: LspPosition
}

export interface LspLocation {
  uri: string
  range: LspRange
}

export interface LspLocationLink {
  originSelectionRange?: LspRange
  targetUri: string
  targetRange: LspRange
  targetSelectionRange: LspRange
}

export interface NormalizedLocation {
  path: string
  relativePath: string
  uri: string
  line: number // 0-based
  character: number // 0-based
  endLine: number
  endCharacter: number
  preview?: string
}

export interface LspDiagnostic {
  range: LspRange
  severity?: number // 1=Error, 2=Warning, 3=Info, 4=Hint
  code?: string | number
  source?: string
  message: string
}

export interface LspTextEdit {
  range: LspRange
  newText: string
}

export interface LspTextDocumentEdit {
  textDocument: { uri: string; version?: number | null }
  edits: LspTextEdit[]
}

export interface LspCreateFile {
  kind: 'create'
  uri: string
  options?: { overwrite?: boolean; ignoreIfExists?: boolean }
}

export interface LspRenameFile {
  kind: 'rename'
  oldUri: string
  newUri: string
  options?: { overwrite?: boolean; ignoreIfExists?: boolean }
}

export interface LspDeleteFile {
  kind: 'delete'
  uri: string
  options?: { recursive?: boolean; ignoreIfNotExists?: boolean }
}

export type LspDocumentChange =
  | LspTextDocumentEdit
  | LspCreateFile
  | LspRenameFile
  | LspDeleteFile

export interface LspWorkspaceEdit {
  changes?: Record<string, LspTextEdit[]>
  documentChanges?: LspDocumentChange[]
}

export interface LspPrepareRenameResult {
  range: LspRange
  placeholder?: string
  defaultBehavior?: boolean
}

export interface LspCodeAction {
  title: string
  kind?: string
  isPreferred?: boolean
  edit?: LspWorkspaceEdit
  command?: { title?: string; command: string; arguments?: unknown[] }
  data?: unknown
}

export interface LspDocumentSymbolTree {
  name: string
  kind: number
  detail?: string
  range: LspRange
  selectionRange: LspRange
  children?: LspDocumentSymbolTree[]
}

export interface LspSymbol {
  name: string
  kind: number
  detail?: string
  containerName?: string
  path: string
  relativePath: string
  line: number
  character: number
  endLine: number
  endCharacter: number
}

export interface LspCallHierarchyItem {
  name: string
  kind: number
  detail?: string
  uri: string
  range: LspRange
  selectionRange: LspRange
  data?: unknown
}

export interface CallHierarchyEntry {
  name: string
  detail?: string
  kind: number
  path: string
  relativePath: string
  line: number
  character: number
  callSites: { line: number; character: number; preview?: string }[]
}

export type IndexingState = 'idle' | 'starting' | 'indexing' | 'ready' | 'error'

export interface LspClientCallbacks {
  onStatusChange?: (state: IndexingState, detail?: string) => void
  onDiagnostics?: (filePath: string, diagnostics: LspDiagnostic[]) => void
  onLog?: (message: string) => void
  onClose?: () => void
}

interface PendingRequest {
  resolve: (value: unknown) => void
  reject: (err: Error) => void
  timer: NodeJS.Timeout
}

export class KotlinLspClient {
  readonly workspaceRoot: string
  private readonly port: number
  private readonly callbacks: LspClientCallbacks
  private socket: net.Socket | null = null
  private nextId = 1
  private pending = new Map<number, PendingRequest>()
  private buffer = Buffer.alloc(0)
  private openedDocs = new Map<string, { version: number; text: string }>()
  private diagnosticsByUri = new Map<string, LspDiagnostic[]>()
  private activeProgress = new Map<string | number, string>()
  private status: IndexingState = 'idle'
  private statusDetail = ''
  private initialized = false
  private closed = false

  constructor(workspaceRoot: string, port: number, callbacks: LspClientCallbacks = {}) {
    this.workspaceRoot = path.resolve(workspaceRoot)
    this.port = port
    this.callbacks = callbacks
  }

  getState(): { state: IndexingState; detail: string; activeTasks: string[] } {
    return {
      state: this.status,
      detail: this.statusDetail,
      activeTasks: [...this.activeProgress.values()]
    }
  }

  isConnected(): boolean {
    return !this.closed && this.initialized && this.socket !== null && !this.socket.destroyed
  }

  async connect(timeoutMs = 30_000): Promise<void> {
    this.setStatus('starting', 'Connecting to kotlin-lsp...')

    const socket = await new Promise<net.Socket>((resolve, reject) => {
      const s = net.connect({ host: '127.0.0.1', port: this.port })
      const timer = setTimeout(() => {
        s.destroy()
        reject(new Error(`Timed out connecting to kotlin-lsp on port ${this.port}`))
      }, 10_000)
      s.once('connect', () => {
        clearTimeout(timer)
        resolve(s)
      })
      s.once('error', (err) => {
        clearTimeout(timer)
        reject(err)
      })
    })

    this.socket = socket
    socket.on('data', (chunk) => this.handleData(chunk))
    socket.on('close', () => {
      this.closed = true
      this.initialized = false
      for (const [, p] of this.pending) {
        clearTimeout(p.timer)
        p.reject(new Error('LSP connection closed'))
      }
      this.pending.clear()
      this.callbacks.onClose?.()
    })
    socket.on('error', (err) => {
      this.callbacks.onLog?.(`Socket error: ${err.message}`)
    })

    const rootUri = pathToFileURL(this.workspaceRoot).href
    await this.request(
      'initialize',
      {
        processId: process.pid,
        clientInfo: { name: 'orca-kotlin-lsp', version: '0.1.0' },
        rootUri,
        workspaceFolders: [{ uri: rootUri, name: path.basename(this.workspaceRoot) }],
        capabilities: {
          window: { workDoneProgress: true },
          workspace: {
            applyEdit: true,
            workspaceEdit: {
              documentChanges: true,
              resourceOperations: ['create', 'rename', 'delete']
            },
            symbol: { symbolKind: { valueSet: Array.from({ length: 26 }, (_, i) => i + 1) } }
          },
          textDocument: {
            synchronization: { didSave: true, dynamicRegistration: false },
            definition: { linkSupport: true },
            typeDefinition: { linkSupport: true },
            implementation: { linkSupport: true },
            references: {},
            rename: { prepareSupport: true },
            codeAction: {
              codeActionLiteralSupport: {
                codeActionKind: {
                  valueSet: [
                    'quickfix',
                    'refactor',
                    'refactor.extract',
                    'refactor.inline',
                    'refactor.rewrite'
                  ]
                }
              },
              resolveSupport: { properties: ['edit'] }
            },
            hover: { contentFormat: ['markdown', 'plaintext'] },
            documentSymbol: { hierarchicalDocumentSymbolSupport: true },
            callHierarchy: {},
            publishDiagnostics: { relatedInformation: true }
          }
        }
      },
      timeoutMs
    )

    this.notify('initialized', {})
    this.initialized = true
    if (this.activeProgress.size > 0) {
      this.setStatus('indexing', [...this.activeProgress.values()][0])
    } else {
      this.setStatus('ready', 'Ready')
    }
  }

  async ensureOpen(filePath: string, text?: string): Promise<string> {
    const absPath = path.isAbsolute(filePath)
      ? filePath
      : path.resolve(this.workspaceRoot, filePath)
    const uri = pathToFileURL(absPath).href
    const content = text ?? fs.readFileSync(absPath, 'utf8')
    const existing = this.openedDocs.get(uri)

    if (!existing) {
      this.openedDocs.set(uri, { version: 1, text: content })
      this.notify('textDocument/didOpen', {
        textDocument: {
          uri,
          languageId: 'kotlin',
          version: 1,
          text: content
        }
      })
    } else if (existing.text !== content) {
      const nextVersion = existing.version + 1
      this.openedDocs.set(uri, { version: nextVersion, text: content })
      this.notify('textDocument/didChange', {
        textDocument: { uri, version: nextVersion },
        contentChanges: [{ text: content }]
      })
    }
    return uri
  }

  async definition(filePath: string, line: number, character: number, text?: string): Promise<NormalizedLocation[]> {
    const uri = await this.ensureOpen(filePath, text)
    const result = await this.request('textDocument/definition', {
      textDocument: { uri },
      position: { line, character }
    })
    return this.normalizeLocations(result)
  }

  async typeDefinition(filePath: string, line: number, character: number, text?: string): Promise<NormalizedLocation[]> {
    const uri = await this.ensureOpen(filePath, text)
    const result = await this.request('textDocument/typeDefinition', {
      textDocument: { uri },
      position: { line, character }
    })
    return this.normalizeLocations(result)
  }

  async implementation(filePath: string, line: number, character: number, text?: string): Promise<NormalizedLocation[]> {
    const uri = await this.ensureOpen(filePath, text)
    const result = await this.request('textDocument/implementation', {
      textDocument: { uri },
      position: { line, character }
    })
    return this.normalizeLocations(result)
  }

  async references(
    filePath: string,
    line: number,
    character: number,
    includeDeclaration = false,
    text?: string
  ): Promise<NormalizedLocation[]> {
    const uri = await this.ensureOpen(filePath, text)
    const result = await this.request('textDocument/references', {
      textDocument: { uri },
      position: { line, character },
      context: { includeDeclaration }
    })
    return this.normalizeLocations(result)
  }

  async hover(
    filePath: string,
    line: number,
    character: number,
    text?: string
  ): Promise<{ markdown: string; range?: LspRange } | null> {
    const uri = await this.ensureOpen(filePath, text)
    const result = (await this.request('textDocument/hover', {
      textDocument: { uri },
      position: { line, character }
    })) as { contents?: unknown; range?: LspRange } | null

    if (!result || !result.contents) return null
    const markdown = extractHoverMarkdown(result.contents)
    if (!markdown) return null
    return { markdown, range: result.range }
  }

  async callHierarchy(
    filePath: string,
    line: number,
    character: number,
    direction: 'incoming' | 'outgoing' = 'incoming',
    text?: string
  ): Promise<{ item: CallHierarchyEntry | null; calls: CallHierarchyEntry[] }> {
    const uri = await this.ensureOpen(filePath, text)
    const prepared = (await this.request('textDocument/prepareCallHierarchy', {
      textDocument: { uri },
      position: { line, character }
    })) as LspCallHierarchyItem[] | null

    if (!prepared || prepared.length === 0) {
      return { item: null, calls: [] }
    }

    const root = prepared[0]
    const method =
      direction === 'incoming' ? 'callHierarchy/incomingCalls' : 'callHierarchy/outgoingCalls'
    const rawCalls = (await this.request(method, { item: root })) as Array<{
      from?: LspCallHierarchyItem
      to?: LspCallHierarchyItem
      fromRanges?: LspRange[]
    }> | null

    const calls: CallHierarchyEntry[] = []
    for (const c of rawCalls || []) {
      const target = direction === 'incoming' ? c.from : c.to
      if (!target) continue
      const targetPath = safeUriToPath(target.uri)
      const callSites = (c.fromRanges || []).map((r) => ({
        line: r.start.line,
        character: r.start.character,
        preview: readLinePreview(direction === 'incoming' ? targetPath : safeUriToPath(root.uri), r.start.line)
      }))
      calls.push({
        name: target.name,
        detail: target.detail,
        kind: target.kind,
        path: targetPath,
        relativePath: this.toRelative(targetPath),
        line: target.selectionRange.start.line,
        character: target.selectionRange.start.character,
        callSites
      })
    }

    const rootPath = safeUriToPath(root.uri)
    return {
      item: {
        name: root.name,
        detail: root.detail,
        kind: root.kind,
        path: rootPath,
        relativePath: this.toRelative(rootPath),
        line: root.selectionRange.start.line,
        character: root.selectionRange.start.character,
        callSites: []
      },
      calls
    }
  }

  async prepareRename(
    filePath: string,
    line: number,
    character: number,
    text?: string
  ): Promise<LspPrepareRenameResult | null> {
    const uri = await this.ensureOpen(filePath, text)
    const raw = (await this.request('textDocument/prepareRename', {
      textDocument: { uri },
      position: { line, character }
    })) as Record<string, unknown> | null
    if (!raw || typeof raw !== 'object') return null
    if ('defaultBehavior' in raw && raw.defaultBehavior === true) {
      return {
        range: { start: { line, character }, end: { line, character } },
        defaultBehavior: true
      }
    }
    if ('range' in raw && raw.range && typeof raw.range === 'object') {
      return {
        range: raw.range as LspRange,
        placeholder: typeof raw.placeholder === 'string' ? raw.placeholder : undefined
      }
    }
    if ('start' in raw && 'end' in raw) {
      return {
        range: raw as unknown as LspRange
      }
    }
    return null
  }

  async rename(
    filePath: string,
    line: number,
    character: number,
    newName: string,
    text?: string
  ): Promise<LspWorkspaceEdit | null> {
    const uri = await this.ensureOpen(filePath, text)
    const raw = (await this.request('textDocument/rename', {
      textDocument: { uri },
      position: { line, character },
      newName
    })) as LspWorkspaceEdit | null
    return raw ?? null
  }

  async codeActions(
    filePath: string,
    range: LspRange,
    only?: string[],
    text?: string
  ): Promise<LspCodeAction[]> {
    const uri = await this.ensureOpen(filePath, text)
    const diagnostics = (this.diagnosticsByUri.get(uri) || []).filter(
      (d) => d.range.end.line >= range.start.line && d.range.start.line <= range.end.line
    )
    const raw = (await this.request('textDocument/codeAction', {
      textDocument: { uri },
      range,
      context: {
        diagnostics,
        ...(only && only.length > 0 ? { only } : {})
      }
    })) as unknown[] | null
    if (!Array.isArray(raw)) return []
    const out: LspCodeAction[] = []
    for (const item of raw) {
      if (!item || typeof item !== 'object') continue
      const obj = item as Record<string, unknown>
      if (typeof obj.title !== 'string') continue
      // Skip bare Command objects without edit/kind unless they look like refactorings
      if ('edit' in obj || 'kind' in obj || 'data' in obj) {
        out.push(obj as unknown as LspCodeAction)
      }
    }
    return out
  }

  async resolveCodeAction(action: LspCodeAction): Promise<LspCodeAction> {
    if (action.edit) return action
    try {
      const resolved = (await this.request('codeAction/resolve', action)) as LspCodeAction | null
      return resolved ?? action
    } catch {
      return action
    }
  }

  async documentSymbolTree(filePath: string, text?: string): Promise<LspDocumentSymbolTree[]> {
    const uri = await this.ensureOpen(filePath, text)
    const raw = (await this.request('textDocument/documentSymbol', {
      textDocument: { uri }
    })) as unknown[] | null
    if (!Array.isArray(raw)) return []
    const convert = (items: unknown[]): LspDocumentSymbolTree[] => {
      const out: LspDocumentSymbolTree[] = []
      for (const item of items) {
        if (!item || typeof item !== 'object') continue
        const s = item as Record<string, unknown>
        if (s.range && s.selectionRange) {
          out.push({
            name: String(s.name || ''),
            kind: Number(s.kind || 0),
            detail: typeof s.detail === 'string' ? s.detail : undefined,
            range: s.range as LspRange,
            selectionRange: s.selectionRange as LspRange,
            children: Array.isArray(s.children) ? convert(s.children) : undefined
          })
        } else if (s.location && typeof s.location === 'object') {
          const loc = s.location as LspLocation
          out.push({
            name: String(s.name || ''),
            kind: Number(s.kind || 0),
            range: loc.range,
            selectionRange: loc.range
          })
        }
      }
      return out
    }
    return convert(raw)
  }

  closeDocument(filePath: string): void {
    const absPath = path.isAbsolute(filePath)
      ? filePath
      : path.resolve(this.workspaceRoot, filePath)
    const uri = pathToFileURL(absPath).href
    if (!this.openedDocs.has(uri)) return
    this.openedDocs.delete(uri)
    try {
      this.notify('textDocument/didClose', { textDocument: { uri } })
    } catch {
      // ignore if disconnected
    }
  }

  async documentSymbols(filePath: string, text?: string): Promise<LspSymbol[]> {
    const uri = await this.ensureOpen(filePath, text)
    const raw = (await this.request('textDocument/documentSymbol', {
      textDocument: { uri }
    })) as unknown[] | null
    const absPath = safeUriToPath(uri)
    const relPath = this.toRelative(absPath)
    const out: LspSymbol[] = []
    const walk = (items: unknown[], container?: string) => {
      for (const item of items) {
        if (!item || typeof item !== 'object') continue
        const s = item as Record<string, unknown>
        if (s.selectionRange || s.range) {
          const range = (s.selectionRange || s.range) as LspRange
          out.push({
            name: String(s.name || ''),
            kind: Number(s.kind || 0),
            detail: typeof s.detail === 'string' ? s.detail : undefined,
            containerName: container,
            path: absPath,
            relativePath: relPath,
            line: range.start.line,
            character: range.start.character,
            endLine: range.end.line,
            endCharacter: range.end.character
          })
          if (Array.isArray(s.children)) {
            walk(s.children, String(s.name || ''))
          }
        } else if (s.location) {
          const loc = s.location as LspLocation
          const locPath = safeUriToPath(loc.uri)
          out.push({
            name: String(s.name || ''),
            kind: Number(s.kind || 0),
            containerName: typeof s.containerName === 'string' ? s.containerName : undefined,
            path: locPath,
            relativePath: this.toRelative(locPath),
            line: loc.range.start.line,
            character: loc.range.start.character,
            endLine: loc.range.end.line,
            endCharacter: loc.range.end.character
          })
        }
      }
    }
    walk(raw || [])
    return out
  }

  async workspaceSymbols(query: string, limit = 50): Promise<LspSymbol[]> {
    const raw = (await this.request('workspace/symbol', { query })) as Array<{
      name: string
      kind: number
      containerName?: string
      location: LspLocation | { uri: string }
    }> | null

    const out: LspSymbol[] = []
    for (const s of (raw || []).slice(0, limit)) {
      const locPath = safeUriToPath(s.location.uri)
      const range = 'range' in s.location ? s.location.range : { start: { line: 0, character: 0 }, end: { line: 0, character: 0 } }
      out.push({
        name: s.name,
        kind: s.kind,
        containerName: s.containerName,
        path: locPath,
        relativePath: this.toRelative(locPath),
        line: range.start.line,
        character: range.start.character,
        endLine: range.end.line,
        endCharacter: range.end.character
      })
    }
    return out
  }

  getDiagnostics(filePath?: string): { path: string; relativePath: string; diagnostics: LspDiagnostic[] }[] {
    if (filePath) {
      const absPath = path.isAbsolute(filePath)
        ? filePath
        : path.resolve(this.workspaceRoot, filePath)
      const uri = pathToFileURL(absPath).href
      const list = this.diagnosticsByUri.get(uri) || []
      return list.length > 0
        ? [{ path: absPath, relativePath: this.toRelative(absPath), diagnostics: list }]
        : []
    }
    const all: { path: string; relativePath: string; diagnostics: LspDiagnostic[] }[] = []
    for (const [uri, diagnostics] of this.diagnosticsByUri.entries()) {
      if (diagnostics.length === 0) continue
      const p = safeUriToPath(uri)
      all.push({ path: p, relativePath: this.toRelative(p), diagnostics })
    }
    return all
  }

  async disconnect(): Promise<void> {
    if (this.closed) return
    this.closed = true
    try {
      // Do NOT send `exit` so the shared `--multi-client` daemon stays warm for other clients!
      await this.request('shutdown', null, 2000).catch(() => {})
    } finally {
      this.socket?.destroy()
      this.socket = null
    }
  }

  private setStatus(state: IndexingState, detail: string): void {
    if (this.status === state && this.statusDetail === detail) return
    this.status = state
    this.statusDetail = detail
    this.callbacks.onStatusChange?.(state, detail)
  }

  private toRelative(absPath: string): string {
    const rel = path.relative(this.workspaceRoot, absPath)
    return rel && !rel.startsWith('..') ? rel : absPath
  }

  private normalizeLocations(raw: unknown): NormalizedLocation[] {
    if (!raw) return []
    const arr = Array.isArray(raw) ? raw : [raw]
    const out: NormalizedLocation[] = []

    for (const item of arr) {
      if (!item || typeof item !== 'object') continue
      const obj = item as Partial<LspLocation & LspLocationLink>
      const uri = obj.targetUri || obj.uri
      const range = obj.targetSelectionRange || obj.targetRange || obj.range
      if (!uri || !range) continue
      const absPath = safeUriToPath(uri)
      out.push({
        path: absPath,
        relativePath: this.toRelative(absPath),
        uri,
        line: range.start.line,
        character: range.start.character,
        endLine: range.end.line,
        endCharacter: range.end.character,
        preview: readLinePreview(absPath, range.start.line)
      })
    }
    return out
  }

  private send(msg: Record<string, unknown>): void {
    if (!this.socket || this.socket.destroyed) {
      throw new Error('LSP socket is not connected')
    }
    const json = JSON.stringify(msg)
    const header = `Content-Length: ${Buffer.byteLength(json, 'utf8')}\r\n\r\n`
    this.socket.write(header + json)
  }

  private request(method: string, params: unknown, timeoutMs = 30_000): Promise<unknown> {
    const id = this.nextId++
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id)
        reject(new Error(`LSP request ${method} timed out after ${timeoutMs}ms`))
      }, timeoutMs)
      this.pending.set(id, { resolve, reject, timer })
      try {
        this.send({ jsonrpc: '2.0', id, method, params })
      } catch (err) {
        clearTimeout(timer)
        this.pending.delete(id)
        reject(err instanceof Error ? err : new Error(String(err)))
      }
    })
  }

  private notify(method: string, params: unknown): void {
    this.send({ jsonrpc: '2.0', method, params })
  }

  private handleData(chunk: Buffer): void {
    this.buffer = Buffer.concat([this.buffer, chunk])
    while (true) {
      const headerEnd = this.buffer.indexOf('\r\n\r\n')
      if (headerEnd === -1) return
      const headerStr = this.buffer.slice(0, headerEnd).toString('ascii')
      const match = headerStr.match(/Content-Length:\s*(\d+)/i)
      if (!match) {
        this.buffer = this.buffer.slice(headerEnd + 4)
        continue
      }
      const contentLen = Number(match[1])
      if (this.buffer.length < headerEnd + 4 + contentLen) return
      const bodyStr = this.buffer.slice(headerEnd + 4, headerEnd + 4 + contentLen).toString('utf8')
      this.buffer = this.buffer.slice(headerEnd + 4 + contentLen)

      let msg: Record<string, unknown>
      try {
        msg = JSON.parse(bodyStr) as Record<string, unknown>
      } catch {
        continue
      }
      this.dispatchMessage(msg)
    }
  }

  private dispatchMessage(msg: Record<string, unknown>): void {
    const id = msg.id as number | undefined
    const method = msg.method as string | undefined

    if (id !== undefined && !method) {
      const pending = this.pending.get(id)
      if (pending) {
        clearTimeout(pending.timer)
        this.pending.delete(id)
        if (msg.error) {
          const errObj = msg.error as { message?: string; code?: number }
          pending.reject(new Error(errObj.message || JSON.stringify(msg.error)))
        } else {
          pending.resolve(msg.result)
        }
      }
      return
    }

    // Server -> client request (ack with null)
    if (id !== undefined && method) {
      try {
        this.send({ jsonrpc: '2.0', id, result: null })
      } catch {
        // ignore
      }
      return
    }

    if (method === '$/progress') {
      const params = msg.params as {
        token: string | number
        value?: { kind?: string; title?: string; message?: string }
      }
      const val = params?.value
      if (val?.kind === 'begin') {
        const label = [val.title, val.message].filter(Boolean).join(': ') || 'Indexing'
        this.activeProgress.set(params.token, label)
        this.setStatus('indexing', label)
      } else if (val?.kind === 'report') {
        const prev = this.activeProgress.get(params.token) || 'Indexing'
        const label = val.message ? `${prev.split(':')[0]}: ${val.message}` : prev
        this.activeProgress.set(params.token, label)
        this.setStatus('indexing', label)
      } else if (val?.kind === 'end') {
        this.activeProgress.delete(params.token)
        if (this.activeProgress.size === 0 && this.initialized) {
          this.setStatus('ready', 'Ready')
        } else if (this.activeProgress.size > 0) {
          this.setStatus('indexing', [...this.activeProgress.values()][0])
        }
      }
    } else if (method === 'textDocument/publishDiagnostics') {
      const params = msg.params as { uri?: string; diagnostics?: LspDiagnostic[] }
      if (params?.uri) {
        const diagnostics = params.diagnostics || []
        this.diagnosticsByUri.set(params.uri, diagnostics)
        this.callbacks.onDiagnostics?.(safeUriToPath(params.uri), diagnostics)
      }
    }
  }
}

export function safeUriToPath(uri: string): string {
  try {
    if (uri.startsWith('file://')) return fileURLToPath(uri)
  } catch {
    // fallback
  }
  return uri
}

function readLinePreview(filePath: string, line: number): string | undefined {
  try {
    if (!fs.existsSync(filePath)) return undefined
    const text = fs.readFileSync(filePath, 'utf8')
    const lines = text.split(/\r?\n/)
    return lines[line]?.trim().slice(0, 160)
  } catch {
    return undefined
  }
}

function extractHoverMarkdown(contents: unknown): string {
  if (typeof contents === 'string') return contents
  if (Array.isArray(contents)) {
    return contents.map(extractHoverMarkdown).filter(Boolean).join('\n\n')
  }
  if (contents && typeof contents === 'object') {
    const obj = contents as { value?: string; language?: string }
    if (typeof obj.value === 'string') {
      if (obj.language) return `\`\`\`${obj.language}\n${obj.value}\n\`\`\``
      return obj.value
    }
  }
  return ''
}

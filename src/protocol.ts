// Typed contract between the Orca worker (src/worker.ts), sidebar panel (src/panel.tsx),
// and custom Kotlin editor (editor/main.ts).
export {}

export interface LocationItem {
  path: string
  relativePath: string
  line: number // 0-based
  character: number // 0-based
  endLine: number
  endCharacter: number
  preview?: string
}

export interface DiagnosticItem {
  line: number // 0-based
  character: number
  endLine: number
  endCharacter: number
  severity: number // 1=Error, 2=Warning, 3=Info, 4=Hint
  message: string
  source?: string
}

export interface FileDiagnostics {
  path: string
  relativePath: string
  diagnostics: DiagnosticItem[]
}

export interface SymbolItem {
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
  source?: 'symbol' | 'text'
  preview?: string
}

export interface CallHierarchyNode {
  name: string
  detail?: string
  kind: number
  path: string
  relativePath: string
  line: number
  character: number
  callSites: { line: number; character: number; preview?: string }[]
}

export interface LspStatusSnapshot {
  workspaceId: string | null
  workspaceName: string | null
  workspaceRoot: string | null
  state: 'idle' | 'starting' | 'indexing' | 'ready' | 'error'
  detail: string
  port: number | null
  pid: number | null
  buildVersion: string | null
  error?: string
}

export interface ReferencesSnapshot {
  symbolLabel: string
  originPath: string
  originRelativePath: string
  originLine: number
  originCharacter: number
  kind: 'references' | 'implementations' | 'callHierarchy'
  locations: LocationItem[]
  calls?: CallHierarchyNode[]
  direction?: 'incoming' | 'outgoing'
}

export interface PendingNavigation {
  path: string
  line: number
  character: number
  nonce: number
}

export interface SymbolInspectResult {
  ready: boolean
  indexing: boolean
  definitions: LocationItem[]
  references: LocationItem[]
  callers: LocationItem[]
  implementations: LocationItem[]
  callersSymbol?: string
}

export interface RefactorOccurrencePreview {
  line: number
  character: number
  endLine: number
  endCharacter: number
  before: string
  after: string
}

export interface RefactorFileChangePreview {
  path: string
  relativePath: string
  editCount: number
  occurrences: RefactorOccurrencePreview[]
}

export interface RefactorFileOpPreview {
  kind: 'create' | 'rename' | 'delete'
  path: string
  relativePath: string
  newPath?: string
  newRelativePath?: string
}

export interface RefactorPreview {
  files: RefactorFileChangePreview[]
  fileOps: RefactorFileOpPreview[]
  totalEdits: number
  affectedFiles: number
}

export interface SafeDeleteUsageItem {
  id: string
  path: string
  relativePath: string
  line: number
  character: number
  kind: 'import' | 'statement' | 'expression'
  safeToAutoDelete: boolean
  deleteRange: {
    start: { line: number; character: number }
    end: { line: number; character: number }
  }
  preview: string
}

export interface SafeDeletePlanResponse {
  ok: boolean
  error?: string
  indexing: boolean
  symbolName?: string
  declaration?: {
    path: string
    relativePath: string
    line: number
    character: number
    endLine: number
    endCharacter: number
    preview: string
  }
  usages: SafeDeleteUsageItem[]
}

export interface RefactorActionItem {
  id: string
  title: string
  kind?: string
}

export interface RefactorApplyResult {
  ok: boolean
  error?: string
  indexing?: boolean
  totalEdits: number
  affectedFiles: number
  description?: string
  canUndo: boolean
  updatedCurrentText?: string
  renamedCurrentTo?: string
}

export interface FilesUpdatedEvent {
  files: Array<{
    path: string
    text?: string
    deleted?: boolean
    renamedTo?: string
  }>
}

declare module 'orca' {
  interface PluginRequests {
    'lsp.status': {
      output: LspStatusSnapshot
    }
    'lsp.start': {
      input?: { workspaceRoot?: string }
      output: LspStatusSnapshot
    }
    'lsp.restart': {
      output: LspStatusSnapshot
    }
    'lsp.resolveDocument': {
      input: { text: string; previousPath?: string; refreshIndex?: boolean }
      output: {
        path: string | null
        relativePath: string | null
        workspaceRoot: string | null
        confidence?: 'exact' | 'symbol' | 'package'
        pendingNav?: PendingNavigation | null
        diagnostics: DiagnosticItem[]
      }
    }
    'lsp.syncDocument': {
      input: { path: string; text: string }
      output: { ok: boolean }
    }
    'lsp.pendingNavigation': {
      input: { path: string }
      output: { navigation: PendingNavigation | null }
    }
    'lsp.matchNavigation': {
      input: { text: string; path?: string }
      output: { navigation: PendingNavigation | null }
    }
    'lsp.ackNavigation': {
      input: { path: string; nonce: number }
      output: { ok: boolean }
    }
    'lsp.definition': {
      input: { path: string; line: number; character: number; text?: string }
      output: { locations: LocationItem[]; indexing: boolean }
    }
    'lsp.typeDefinition': {
      input: { path: string; line: number; character: number; text?: string }
      output: { locations: LocationItem[]; indexing: boolean }
    }
    'lsp.implementation': {
      input: { path: string; line: number; character: number; text?: string }
      output: { locations: LocationItem[]; indexing: boolean }
    }
    'lsp.references': {
      input: {
        path: string
        line: number
        character: number
        symbolLabel?: string
        includeDeclaration?: boolean
        text?: string
      }
      output: { locations: LocationItem[]; indexing: boolean }
    }
    'lsp.callHierarchy': {
      input: {
        path: string
        line: number
        character: number
        direction?: 'incoming' | 'outgoing'
        text?: string
      }
      output: { item: CallHierarchyNode | null; calls: CallHierarchyNode[]; indexing: boolean }
    }
    'lsp.inspectSymbol': {
      input: {
        path: string
        line: number
        character: number
        text?: string
      }
      output: SymbolInspectResult
    }
    'lsp.hover': {
      input: { path: string; line: number; character: number; text?: string }
      output: { markdown: string | null; indexing: boolean }
    }
    'lsp.workspaceSymbols': {
      input: { query: string; limit?: number; includeText?: boolean }
      output: { symbols: SymbolItem[]; indexing: boolean; textSearched?: boolean }
    }
    'lsp.diagnostics': {
      input?: { path?: string }
      output: { files: FileDiagnostics[] }
    }
    'lsp.openLocation': {
      input: {
        path: string
        line: number
        character: number
        focusEditor?: boolean
        from?: { path: string; line: number; character: number }
      }
      output: { opened: boolean }
    }
    'lsp.navBack': {
      input?: { current?: { path: string; line: number; character: number } }
      output: { navigated: boolean; location?: { path: string; line: number; character: number } }
    }
    'lsp.navForward': {
      input?: { current?: { path: string; line: number; character: number } }
      output: { navigated: boolean; location?: { path: string; line: number; character: number } }
    }
    'lsp.getLastReferences': {
      output: ReferencesSnapshot | null
    }
    'lsp.prepareRename': {
      input: { path: string; line: number; character: number; text?: string }
      output: {
        canRename: boolean
        placeholder?: string
        range?: {
          start: { line: number; character: number }
          end: { line: number; character: number }
        }
        indexing: boolean
        reason?: string
      }
    }
    'lsp.renamePreview': {
      input: { path: string; line: number; character: number; newName: string; text?: string }
      output: {
        ok: boolean
        error?: string
        indexing: boolean
        preview?: RefactorPreview
      }
    }
    'lsp.renameApply': {
      input: { path: string; line: number; character: number; newName: string; text?: string }
      output: RefactorApplyResult
    }
    'lsp.safeDeleteInspect': {
      input: {
        path: string
        line: number
        character: number
        symbolLabel?: string
        text?: string
      }
      output: SafeDeletePlanResponse
    }
    'lsp.safeDeleteApply': {
      input: {
        path: string
        line: number
        character: number
        mode: 'declarationOnly' | 'declarationAndUsages'
        selectedUsageIds?: string[]
        text?: string
      }
      output: RefactorApplyResult
    }
    'lsp.refactorActions': {
      input: {
        path: string
        startLine: number
        startCharacter: number
        endLine: number
        endCharacter: number
        text?: string
      }
      output: { actions: RefactorActionItem[]; indexing: boolean }
    }
    'lsp.applyRefactorAction': {
      input: { actionId: string; currentPath?: string }
      output: RefactorApplyResult
    }
    'lsp.undoRefactor': {
      input?: { currentPath?: string }
      output: {
        ok: boolean
        description?: string
        restoredFiles: number
        updatedCurrentText?: string
        error?: string
      }
    }
  }

  interface PluginPanelEvents {
    'lsp.statusChanged': LspStatusSnapshot
    'lsp.referencesUpdated': ReferencesSnapshot
    'lsp.diagnosticsUpdated': { path: string; relativePath: string; diagnostics: DiagnosticItem[] }
    'lsp.navigate': PendingNavigation
    'lsp.filesUpdated': FilesUpdatedEvent
  }
}

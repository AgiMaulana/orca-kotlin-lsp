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
      input: { query: string; limit?: number }
      output: { symbols: SymbolItem[]; indexing: boolean }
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
  }

  interface PluginPanelEvents {
    'lsp.statusChanged': LspStatusSnapshot
    'lsp.referencesUpdated': ReferencesSnapshot
    'lsp.diagnosticsUpdated': { path: string; relativePath: string; diagnostics: DiagnosticItem[] }
    'lsp.navigate': PendingNavigation
  }
}

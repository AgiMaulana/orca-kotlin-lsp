import path from 'node:path'
import type { OrcaWorkerApi } from 'orca/worker'
import type {
  DiagnosticItem,
  LspStatusSnapshot,
  PendingNavigation,
  ReferencesSnapshot
} from './protocol.ts'
import { KotlinLspClient, type IndexingState } from './lsp/client.ts'
import { ensureDaemon, KotlinLspError, stopDaemon, type DaemonEndpoint } from './lsp/daemon.ts'
import { invalidateWorkspaceIndex, resolveKotlinFile } from './lsp/resolver.ts'

interface ActiveWorkspace {
  id: string
  name: string
  root: string
}

interface WorkspaceSession {
  workspace: ActiveWorkspace
  endpoint: DaemonEndpoint
  client: KotlinLspClient
  lastUsedAt: number
}

const MAX_LIVE_SESSIONS = 2

let orcaApi: OrcaWorkerApi | null = null
const sessions = new Map<string, WorkspaceSession>()
const connectingSessions = new Map<string, Promise<WorkspaceSession>>()
let currentWorkspace: ActiveWorkspace | null = null
let currentStatus: LspStatusSnapshot = {
  workspaceId: null,
  workspaceName: null,
  workspaceRoot: null,
  state: 'idle',
  detail: 'Open a Kotlin file or click Start to launch kotlin-lsp',
  port: null,
  pid: null,
  buildVersion: null
}
let lastReferences: ReferencesSnapshot | null = null
const pendingNavByPath = new Map<string, PendingNavigation>()
let navNonce = 1

interface NavPoint {
  path: string
  line: number
  character: number
}
const MAX_NAV_HISTORY = 100
const navBackStack: NavPoint[] = []
const navForwardStack: NavPoint[] = []

function pushNavBack(point: NavPoint): void {
  const top = navBackStack[navBackStack.length - 1]
  if (top && top.path === point.path && top.line === point.line) return
  navBackStack.push(point)
  if (navBackStack.length > MAX_NAV_HISTORY) {
    navBackStack.shift()
  }
}

async function resolveFocusedWorkspace(orca: OrcaWorkerApi): Promise<ActiveWorkspace | null> {
  try {
    const ctx = await orca.host.call('workspace.readContext')
    if (!ctx?.workspaceId) return null
    const list = await orca.host.call('workspace.list')
    const match = list.workspaces.find((w) => w.id === ctx.workspaceId)
    if (!match?.path) return null
    return {
      id: match.id,
      name: match.name || ctx.displayName || path.basename(match.path),
      root: match.path
    }
  } catch (err) {
    orca.log(`Failed to read focused workspace: ${String(err)}`)
    return null
  }
}

const STATUS_THROTTLE_MS = 500
const DIAGNOSTICS_FLUSH_MS = 400
const MAX_DIAGNOSTIC_POSTS_PER_FLUSH = 15

let lastStatusPostAt = 0
let lastPostedState: LspStatusSnapshot['state'] | null = null
let pendingStatusTimer: NodeJS.Timeout | null = null
let pendingStatusPayload: LspStatusSnapshot | null = null

const pendingDiagnostics = new Map<
  string,
  { path: string; relativePath: string; diagnostics: DiagnosticItem[] }
>()
let diagnosticsFlushTimer: NodeJS.Timeout | null = null

function flushStatus(orca: OrcaWorkerApi, next: LspStatusSnapshot): void {
  lastStatusPostAt = Date.now()
  lastPostedState = next.state
  pendingStatusPayload = null
  orca.panels.post('lsp.statusChanged', next)
  void updateStatusBar(orca, next)
}

function broadcastStatus(orca: OrcaWorkerApi, next: LspStatusSnapshot): void {
  currentStatus = next
  const stateChanged = lastPostedState !== next.state
  const elapsed = Date.now() - lastStatusPostAt

  // Always emit real state transitions (idle/starting/indexing/ready/error) immediately;
  // throttle intra-state progress text updates to stay well under Orca's 200 posts / 10s limit.
  if (stateChanged || elapsed >= STATUS_THROTTLE_MS) {
    if (pendingStatusTimer) {
      clearTimeout(pendingStatusTimer)
      pendingStatusTimer = null
    }
    flushStatus(orca, next)
    return
  }

  pendingStatusPayload = next
  if (!pendingStatusTimer) {
    pendingStatusTimer = setTimeout(() => {
      pendingStatusTimer = null
      if (pendingStatusPayload) {
        flushStatus(orca, pendingStatusPayload)
      }
    }, STATUS_THROTTLE_MS - elapsed)
  }
}

function scheduleDiagnosticsPost(
  orca: OrcaWorkerApi,
  payload: { path: string; relativePath: string; diagnostics: DiagnosticItem[] }
): void {
  pendingDiagnostics.set(payload.path, payload)
  if (diagnosticsFlushTimer) return

  diagnosticsFlushTimer = setTimeout(() => {
    diagnosticsFlushTimer = null
    let sent = 0
    for (const [key, item] of pendingDiagnostics.entries()) {
      pendingDiagnostics.delete(key)
      orca.panels.post('lsp.diagnosticsUpdated', item)
      sent++
      if (sent >= MAX_DIAGNOSTIC_POSTS_PER_FLUSH) break
    }
    if (pendingDiagnostics.size > 0) {
      // Drain remaining coalesced updates in the next window without hitting rate limits
      const nextEntry = pendingDiagnostics.values().next().value
      if (nextEntry) scheduleDiagnosticsPost(orca, nextEntry)
    }
  }, DIAGNOSTICS_FLUSH_MS)
}

async function updateStatusBar(orca: OrcaWorkerApi, status: LspStatusSnapshot): Promise<void> {
  const map: Record<
    LspStatusSnapshot['state'],
    { text: string; tone: 'neutral' | 'accent' | 'success' | 'warning' | 'danger'; icon: 'code' | 'refresh' | 'check' | 'warning' }
  > = {
    idle: { text: 'Kotlin LSP', tone: 'neutral', icon: 'code' },
    starting: { text: 'Kotlin LSP: Starting…', tone: 'accent', icon: 'refresh' },
    indexing: { text: 'Kotlin LSP: Indexing…', tone: 'accent', icon: 'refresh' },
    ready: { text: 'Kotlin LSP: Ready', tone: 'success', icon: 'check' },
    error: { text: 'Kotlin LSP: Error', tone: 'danger', icon: 'warning' }
  }
  const view = map[status.state]
  const tooltip = status.error
    ? `Kotlin LSP Error: ${status.error}`
    : `${status.workspaceName || 'No workspace'} — ${status.detail}`
  try {
    await orca.host.call('statusBar.update', {
      id: 'kotlin-lsp-status',
      text: view.text,
      tone: view.tone,
      icon: view.icon,
      tooltip
    })
  } catch {
    // statusBar.update may be unavailable in headless tests
  }
}

async function evictOldSessionsIfNeeded(keepRoot: string): Promise<void> {
  if (sessions.size < MAX_LIVE_SESSIONS) return
  const entries = [...sessions.entries()]
    .filter(([root]) => root !== keepRoot)
    .sort((a, b) => a[1].lastUsedAt - b[1].lastUsedAt)

  while (sessions.size >= MAX_LIVE_SESSIONS && entries.length > 0) {
    const [root, session] = entries.shift()!
    sessions.delete(root)
    await session.client.disconnect().catch(() => {})
  }
}

async function getPluginSettings(orca: OrcaWorkerApi): Promise<{
  kotlinLspPath?: string
  jdkHome?: string
  idleTimeout?: string
  jvmOptions?: string
}> {
  try {
    const all = await orca.settings.get()
    return {
      kotlinLspPath: typeof all.kotlinLspPath === 'string' && all.kotlinLspPath ? all.kotlinLspPath : undefined,
      jdkHome: typeof all.jdkHome === 'string' && all.jdkHome ? all.jdkHome : undefined,
      idleTimeout: typeof all.idleTimeout === 'string' && all.idleTimeout ? all.idleTimeout : '10m',
      jvmOptions: typeof all.jvmOptions === 'string' && all.jvmOptions ? all.jvmOptions : undefined
    }
  } catch {
    return {}
  }
}

async function ensureSession(
  orca: OrcaWorkerApi,
  overrideRoot?: string
): Promise<WorkspaceSession> {
  let ws = currentWorkspace
  if (!ws || overrideRoot) {
    const focused = await resolveFocusedWorkspace(orca)
    if (overrideRoot) {
      ws = {
        id: focused?.id || 'manual',
        name: path.basename(overrideRoot),
        root: overrideRoot
      }
    } else if (focused) {
      ws = focused
    }
  }

  if (!ws) {
    throw new Error('No active Orca workspace detected')
  }
  currentWorkspace = ws

  const existing = sessions.get(ws.root)
  if (existing && existing.client.isConnected()) {
    existing.lastUsedAt = Date.now()
    return existing
  }

  // Single-flight: never open multiple concurrent TCP/initialize connections for the same workspace
  const inflight = connectingSessions.get(ws.root)
  if (inflight) {
    return inflight
  }

  const workspace = ws
  const connectPromise = (async (): Promise<WorkspaceSession> => {
    await evictOldSessionsIfNeeded(workspace.root)

    broadcastStatus(orca, {
      workspaceId: workspace.id,
      workspaceName: workspace.name,
      workspaceRoot: workspace.root,
      state: 'starting',
      detail: 'Starting kotlin-lsp daemon…',
      port: null,
      pid: null,
      buildVersion: null
    })

    try {
      const settings = await getPluginSettings(orca)
      const endpoint = await ensureDaemon({
        workspaceRoot: workspace.root,
        kotlinLspPath: settings.kotlinLspPath,
        jdkHome: settings.jdkHome,
        idleTimeout: settings.idleTimeout,
        jvmOptions: settings.jvmOptions,
        onLog: (line) => orca.log(line)
      })

      const client = new KotlinLspClient(workspace.root, endpoint.port, {
        onStatusChange: (state: IndexingState, detail?: string) => {
          if (currentWorkspace?.root !== workspace.root) return
          broadcastStatus(orca, {
            workspaceId: workspace.id,
            workspaceName: workspace.name,
            workspaceRoot: workspace.root,
            state,
            detail: detail || (state === 'ready' ? 'Ready' : 'Working…'),
            port: endpoint.port,
            pid: endpoint.pid,
            buildVersion: endpoint.buildVersion
          })
        },
        onDiagnostics: (filePath, diagnostics) => {
          const rel = path.relative(workspace.root, filePath)
          scheduleDiagnosticsPost(orca, {
            path: filePath,
            relativePath: rel && !rel.startsWith('..') ? rel : filePath,
            diagnostics: mapDiagnostics(diagnostics)
          })
        },
        onLog: (line) => orca.log(line),
        onClose: () => {
          sessions.delete(workspace.root)
          if (currentWorkspace?.root === workspace.root && currentStatus.state !== 'error') {
            broadcastStatus(orca, {
              workspaceId: workspace.id,
              workspaceName: workspace.name,
              workspaceRoot: workspace.root,
              state: 'idle',
              detail: 'Disconnected — open a .kt file or press Start to reconnect',
              port: null,
              pid: null,
              buildVersion: null
            })
          }
        }
      })

      await client.connect(60_000)
      const session: WorkspaceSession = {
        workspace,
        endpoint,
        client,
        lastUsedAt: Date.now()
      }
      sessions.set(workspace.root, session)

      const st = client.getState()
      broadcastStatus(orca, {
        workspaceId: workspace.id,
        workspaceName: workspace.name,
        workspaceRoot: workspace.root,
        state: st.state,
        detail: st.detail,
        port: endpoint.port,
        pid: endpoint.pid,
        buildVersion: endpoint.buildVersion
      })
      return session
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err)
      broadcastStatus(orca, {
        workspaceId: workspace.id,
        workspaceName: workspace.name,
        workspaceRoot: workspace.root,
        state: 'error',
        detail:
          err instanceof KotlinLspError && err.code === 'eap_expired'
            ? 'EAP expired — run brew upgrade'
            : 'Failed to start kotlin-lsp',
        port: null,
        pid: null,
        buildVersion: null,
        error: message
      })
      throw err
    } finally {
      connectingSessions.delete(workspace.root)
    }
  })()

  connectingSessions.set(workspace.root, connectPromise)
  return connectPromise
}

function mapDiagnostics(raw: { range: { start: { line: number; character: number }; end: { line: number; character: number } }; severity?: number; message: string; source?: string }[]): DiagnosticItem[] {
  return raw.map((d) => ({
    line: d.range.start.line,
    character: d.range.start.character,
    endLine: d.range.end.line,
    endCharacter: d.range.end.character,
    severity: d.severity ?? 1,
    message: d.message,
    ...(d.source !== undefined ? { source: d.source } : {})
  }))
}

export default function activate(orca: OrcaWorkerApi): void {
  orcaApi = orca
  void updateStatusBar(orca, currentStatus)

  // Track focused workspace changes
  orca.events.on('workspace.changed', async () => {
    const ws = await resolveFocusedWorkspace(orca)
    currentWorkspace = ws
    if (!ws) {
      broadcastStatus(orca, {
        workspaceId: null,
        workspaceName: null,
        workspaceRoot: null,
        state: 'idle',
        detail: 'No workspace focused',
        port: null,
        pid: null,
        buildVersion: null
      })
      return
    }
    const existing = sessions.get(ws.root)
    if (existing && existing.client.isConnected()) {
      const st = existing.client.getState()
      broadcastStatus(orca, {
        workspaceId: ws.id,
        workspaceName: ws.name,
        workspaceRoot: ws.root,
        state: st.state,
        detail: st.detail,
        port: existing.endpoint.port,
        pid: existing.endpoint.pid,
        buildVersion: existing.endpoint.buildVersion
      })
    } else {
      broadcastStatus(orca, {
        workspaceId: ws.id,
        workspaceName: ws.name,
        workspaceRoot: ws.root,
        state: 'idle',
        detail: 'Idle — open a .kt file or press Start',
        port: null,
        pid: null,
        buildVersion: null
      })
    }
  })

  // Commands
  orca.commands.register('kotlin-lsp.start', async () => {
    const s = await ensureSession(orca)
    return `Kotlin LSP running on port ${s.endpoint.port} (${s.workspace.name})`
  })

  orca.commands.register('kotlin-lsp.restart', async () => {
    const ws = currentWorkspace || (await resolveFocusedWorkspace(orca))
    if (!ws) return 'No active workspace'
    const existing = sessions.get(ws.root)
    if (existing) {
      sessions.delete(ws.root)
      await existing.client.disconnect().catch(() => {})
    }
    stopDaemon(ws.root)
    const next = await ensureSession(orca, ws.root)
    return `Restarted Kotlin LSP on port ${next.endpoint.port}`
  })

  // Panel / Editor RPC handlers
  orca.panels.handle('lsp.status', async () => {
    if (!currentWorkspace) {
      const ws = await resolveFocusedWorkspace(orca)
      if (ws) {
        currentWorkspace = ws
        currentStatus = {
          ...currentStatus,
          workspaceId: ws.id,
          workspaceName: ws.name,
          workspaceRoot: ws.root
        }
      }
    }
    return currentStatus
  })

  orca.panels.handle('lsp.start', async (input) => {
    await ensureSession(orca, input?.workspaceRoot)
    return currentStatus
  })

  orca.panels.handle('lsp.restart', async () => {
    const ws = currentWorkspace || (await resolveFocusedWorkspace(orca))
    if (ws) {
      const existing = sessions.get(ws.root)
      if (existing) {
        sessions.delete(ws.root)
        await existing.client.disconnect().catch(() => {})
      }
      stopDaemon(ws.root)
      await ensureSession(orca, ws.root)
    }
    return currentStatus
  })

  orca.panels.handle('lsp.resolveDocument', async ({ text, previousPath, refreshIndex }) => {
    const focused = await resolveFocusedWorkspace(orca)
    let ws = focused || currentWorkspace
    if (!ws) {
      return { path: null, relativePath: null, workspaceRoot: null, diagnostics: [] }
    }
    currentWorkspace = ws

    let resolvedPath = previousPath || null
    let relativePath: string | null = resolvedPath ? path.relative(ws.root, resolvedPath) : null
    let confidence: 'exact' | 'symbol' | 'package' | undefined

    if (!resolvedPath) {
      if (refreshIndex) {
        invalidateWorkspaceIndex(ws.root)
      }
      let match = resolveKotlinFile(ws.root, text)
      if (!match && !refreshIndex) {
        // Retry once with a fresh workspace scan in case the file was recently created
        invalidateWorkspaceIndex(ws.root)
        match = resolveKotlinFile(ws.root, text)
      }
      if (!match) {
        // Check other open workspaces in case the tab belongs to a non-focused workspace
        try {
          const list = await orca.host.call('workspace.list')
          for (const candidate of list.workspaces) {
            if (!candidate.path || candidate.path === ws.root) continue
            const otherMatch = resolveKotlinFile(candidate.path, text)
            if (otherMatch && otherMatch.confidence === 'exact') {
              ws = {
                id: candidate.id,
                name: candidate.name || path.basename(candidate.path),
                root: candidate.path
              }
              currentWorkspace = ws
              match = otherMatch
              break
            }
          }
        } catch {
          // ignore
        }
      }
      if (match) {
        resolvedPath = match.path
        relativePath = match.relativePath
        confidence = match.confidence
      }
    }

    let diagnostics: DiagnosticItem[] = []
    if (resolvedPath) {
      const existing = sessions.get(ws.root)
      if (existing && existing.client.isConnected()) {
        try {
          await existing.client.ensureOpen(resolvedPath, text)
          const fileDiags = existing.client.getDiagnostics(resolvedPath)
          diagnostics = fileDiags[0] ? mapDiagnostics(fileDiags[0].diagnostics) : []
        } catch (err) {
          orca.log(`LSP sync failed during resolveDocument: ${String(err)}`)
        }
      } else if (!connectingSessions.has(ws.root)) {
        // Start daemon in background so the editor renders and shows the resolved path immediately
        const targetPath = resolvedPath
        void ensureSession(orca, ws.root)
          .then((session) => session.client.ensureOpen(targetPath, text))
          .catch((err) => orca.log(`Background LSP start failed: ${String(err)}`))
      }
    }

    const pendingNav = resolvedPath ? pendingNavByPath.get(resolvedPath) ?? null : null
    if (resolvedPath && pendingNav) {
      pendingNavByPath.delete(resolvedPath)
    }

    if (!resolvedPath) {
      const firstLine = (text.split(/\r?\n/).find((l) => l.trim().length > 0) || '').slice(0, 80)
      orca.log(
        `resolveDocument miss in ${ws.root} (len=${text.length}, firstLine=${JSON.stringify(firstLine)})`
      )
    }

    return {
      path: resolvedPath,
      relativePath,
      workspaceRoot: ws.root,
      ...(confidence ? { confidence } : {}),
      pendingNav,
      diagnostics
    }
  })

  orca.panels.handle('lsp.syncDocument', async ({ path: filePath, text }) => {
    const ws = currentWorkspace
    const existing = ws ? sessions.get(ws.root) : undefined
    if (!existing || !existing.client.isConnected()) {
      return { ok: false }
    }
    await existing.client.ensureOpen(filePath, text)
    return { ok: true }
  })

  orca.panels.handle('lsp.definition', async ({ path: filePath, line, character, text }) => {
    const session = await ensureSession(orca)
    const locations = await session.client.definition(filePath, line, character, text)
    return { locations, indexing: session.client.getState().state === 'indexing' }
  })

  orca.panels.handle('lsp.typeDefinition', async ({ path: filePath, line, character, text }) => {
    const session = await ensureSession(orca)
    const locations = await session.client.typeDefinition(filePath, line, character, text)
    return { locations, indexing: session.client.getState().state === 'indexing' }
  })

  orca.panels.handle('lsp.implementation', async ({ path: filePath, line, character, text }) => {
    const session = await ensureSession(orca)
    const locations = await session.client.implementation(filePath, line, character, text)
    return { locations, indexing: session.client.getState().state === 'indexing' }
  })

  orca.panels.handle(
    'lsp.references',
    async ({ path: filePath, line, character, symbolLabel, includeDeclaration, text }) => {
      const session = await ensureSession(orca)
      const locations = await session.client.references(
        filePath,
        line,
        character,
        Boolean(includeDeclaration),
        text
      )
      const rel = path.relative(session.workspace.root, filePath)
      lastReferences = {
        symbolLabel: symbolLabel || path.basename(filePath),
        originPath: filePath,
        originRelativePath: rel && !rel.startsWith('..') ? rel : filePath,
        originLine: line,
        originCharacter: character,
        kind: 'references',
        locations
      }
      orca.panels.post('lsp.referencesUpdated', lastReferences)
      return { locations, indexing: session.client.getState().state === 'indexing' }
    }
  )

  orca.panels.handle(
    'lsp.callHierarchy',
    async ({ path: filePath, line, character, direction, text }) => {
      const session = await ensureSession(orca)
      const dir = direction === 'outgoing' ? 'outgoing' : 'incoming'
      const result = await session.client.callHierarchy(filePath, line, character, dir, text)
      const rel = path.relative(session.workspace.root, filePath)
      lastReferences = {
        symbolLabel: result.item?.name || path.basename(filePath),
        originPath: filePath,
        originRelativePath: rel && !rel.startsWith('..') ? rel : filePath,
        originLine: line,
        originCharacter: character,
        kind: 'callHierarchy',
        direction: dir,
        locations: result.calls.map((c) => ({
          path: c.path,
          relativePath: c.relativePath,
          line: c.callSites[0]?.line ?? c.line,
          character: c.callSites[0]?.character ?? c.character,
          endLine: c.callSites[0]?.line ?? c.line,
          endCharacter: c.callSites[0]?.character ?? c.character,
          preview: c.callSites[0]?.preview || `${c.name}${c.detail ? ` — ${c.detail}` : ''}`
        })),
        calls: result.calls
      }
      orca.panels.post('lsp.referencesUpdated', lastReferences)
      return { ...result, indexing: session.client.getState().state === 'indexing' }
    }
  )

  orca.panels.handle('lsp.inspectSymbol', async ({ path: filePath, line, character, text }) => {
    const ws = currentWorkspace
    const existing = ws ? sessions.get(ws.root) : undefined
    if (!existing || !existing.client.isConnected()) {
      return {
        ready: false,
        indexing: true,
        definitions: [],
        references: [],
        callers: [],
        implementations: []
      }
    }

    if (text !== undefined) {
      await existing.client.ensureOpen(filePath, text).catch(() => {})
    }

    const [defRes, refRes, callRes, implRes] = await Promise.allSettled([
      existing.client.definition(filePath, line, character),
      existing.client.references(filePath, line, character, false),
      existing.client.callHierarchy(filePath, line, character, 'incoming'),
      existing.client.implementation(filePath, line, character)
    ])

    const definitions = defRes.status === 'fulfilled' ? defRes.value : []
    const references = refRes.status === 'fulfilled' ? refRes.value : []
    const callData = callRes.status === 'fulfilled' ? callRes.value : { item: null, calls: [] }
    const callers = callData.calls.map((c) => ({
      path: c.path,
      relativePath: c.relativePath,
      line: c.callSites[0]?.line ?? c.line,
      character: c.callSites[0]?.character ?? c.character,
      endLine: c.callSites[0]?.line ?? c.line,
      endCharacter: c.callSites[0]?.character ?? c.character,
      preview: c.callSites[0]?.preview || `${c.name}${c.detail ? ` — ${c.detail}` : ''}`
    }))
    const implementations = implRes.status === 'fulfilled' ? implRes.value : []

    return {
      ready: true,
      indexing: existing.client.getState().state === 'indexing',
      definitions,
      references,
      callers,
      implementations,
      ...(callData.item?.name ? { callersSymbol: callData.item.name } : {})
    }
  })

  orca.panels.handle('lsp.hover', async ({ path: filePath, line, character, text }) => {
    const ws = currentWorkspace
    const existing = ws ? sessions.get(ws.root) : undefined
    if (!existing || !existing.client.isConnected()) {
      return { markdown: null, indexing: true }
    }
    const result = await existing.client.hover(filePath, line, character, text)
    return { markdown: result?.markdown ?? null, indexing: existing.client.getState().state === 'indexing' }
  })

  orca.panels.handle('lsp.workspaceSymbols', async ({ query, limit }) => {
    const session = await ensureSession(orca)
    const symbols = await session.client.workspaceSymbols(query, limit ?? 40)
    return { symbols, indexing: session.client.getState().state === 'indexing' }
  })

  orca.panels.handle('lsp.diagnostics', async (input) => {
    const ws = currentWorkspace || (await resolveFocusedWorkspace(orca))
    if (!ws) return { files: [] }
    const session = sessions.get(ws.root)
    if (!session || !session.client.isConnected()) return { files: [] }
    const raw = session.client.getDiagnostics(input?.path)
    return {
      files: raw.map((f) => ({
        path: f.path,
        relativePath: f.relativePath,
        diagnostics: mapDiagnostics(f.diagnostics)
      }))
    }
  })

  async function openTargetLocation(targetPath: string, line: number, character: number): Promise<boolean> {
    const ws = currentWorkspace || (await resolveFocusedWorkspace(orca))
    if (!ws) return false

    const nav: PendingNavigation = {
      path: targetPath,
      line,
      character,
      nonce: navNonce++
    }
    pendingNavByPath.set(targetPath, nav)

    // Broadcast immediately so an already-open custom editor tab jumps right away
    orca.panels.post('lsp.navigate', nav)

    const relPath = path.relative(ws.root, targetPath)
    if (relPath && !relPath.startsWith('..') && !path.isAbsolute(relPath)) {
      await orca.host.call('editor.open', {
        workspaceId: ws.id,
        path: relPath
      })
      return true
    }
    return false
  }

  orca.panels.handle('lsp.openLocation', async ({ path: targetPath, line, character, from }) => {
    if (from) {
      pushNavBack(from)
      navForwardStack.length = 0
    }
    const opened = await openTargetLocation(targetPath, line, character)
    return { opened }
  })

  orca.panels.handle('lsp.navBack', async (input) => {
    const target = navBackStack.pop()
    if (!target) {
      return { navigated: false }
    }
    if (input?.current) {
      navForwardStack.push(input.current)
      if (navForwardStack.length > MAX_NAV_HISTORY) {
        navForwardStack.shift()
      }
    }
    await openTargetLocation(target.path, target.line, target.character)
    return { navigated: true, location: target }
  })

  orca.panels.handle('lsp.navForward', async (input) => {
    const target = navForwardStack.pop()
    if (!target) {
      return { navigated: false }
    }
    if (input?.current) {
      pushNavBack(input.current)
    }
    await openTargetLocation(target.path, target.line, target.character)
    return { navigated: true, location: target }
  })

  orca.panels.handle('lsp.getLastReferences', async () => lastReferences)
}

export async function deactivate(): Promise<void> {
  if (pendingStatusTimer) {
    clearTimeout(pendingStatusTimer)
    pendingStatusTimer = null
  }
  if (diagnosticsFlushTimer) {
    clearTimeout(diagnosticsFlushTimer)
    diagnosticsFlushTimer = null
  }
  pendingDiagnostics.clear()
  // Disconnect LSP clients cleanly, leaving the shared --multi-client daemon warm for MCP agents
  for (const [, session] of sessions) {
    await session.client.disconnect().catch(() => {})
  }
  sessions.clear()
  orcaApi = null
}

import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { fileURLToPath } from 'node:url'
import type { OrcaWorkerApi } from 'orca/worker'
import type {
  DiagnosticItem,
  LspStatusSnapshot,
  PendingNavigation,
  ReferencesSnapshot,
  SafeDeleteUsageItem,
  SymbolItem
} from './protocol.ts'
import {
  KotlinLspClient,
  type IndexingState,
  type LspCodeAction,
  type LspRange
} from './lsp/client.ts'
import { ensureDaemon, KotlinLspError, stopDaemon, type DaemonEndpoint } from './lsp/daemon.ts'
import {
  invalidateWorkspaceIndex,
  mergeSymbolAndTextResults,
  resolveKotlinFile,
  searchWorkspaceSymbolsFallback,
  searchWorkspaceText
} from './lsp/resolver.ts'
import {
  buildRefactorPreview,
  buildSafeDeleteWorkspaceEdit,
  classifyUsageForSafeDelete,
  executeWorkspaceEdit,
  expandDeclarationDeletionRange,
  fallbackDeclarationRange,
  findDeclarationSymbol,
  isValidKotlinIdentifier,
  undoWorkspaceEdit,
  type AppliedFileUpdate,
  type RefactorUndoSnapshot
} from './refactor.ts'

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
const execFileAsync = promisify(execFile)

function orcaCli(): string {
  const bundledCli = '/Applications/Orca.app/Contents/Resources/bin/orca'
  return process.env.ORCA_CLI_COMMAND ||
    (process.platform === 'darwin' && fs.existsSync(bundledCli) ? bundledCli : 'orca')
}

let kotlinPluginKey: Promise<string> | undefined

async function openKotlinEditor(filePath: string): Promise<void> {
  kotlinPluginKey ??= (async () => {
    const { stdout } = await execFileAsync(orcaCli(), ['plugin', 'list', '--json'], { timeout: 15_000 })
    const plugins = JSON.parse(stdout).result?.plugins as Array<{
      pluginKey: string; customEditors?: Array<{ id: string }>
    }> | undefined
    const plugin = plugins?.find((p) => p.pluginKey.endsWith('.kotlin-lsp') &&
      p.customEditors?.some((editor) => editor.id === 'kotlin-editor'))
    if (!plugin) throw new Error('Kotlin LSP custom editor is unavailable')
    return plugin.pluginKey
  })().catch((err) => {
    kotlinPluginKey = undefined
    throw err
  })
  await execFileAsync(orcaCli(), ['plugin', 'open', await kotlinPluginKey, '--editor', filePath, '--json'],
    { timeout: 15_000, windowsHide: true })
}

/** Orca's CLI can position native editors. */
async function openNativeAtLocation(root: string, filePath: string, line: number, character: number): Promise<void> {
  await execFileAsync(orcaCli(), [
    'file', 'open', filePath,
    '--worktree', `path:${root}`,
    '--line', String(Math.max(0, Math.trunc(line)) + 1),
    '--column', String(Math.max(0, Math.trunc(character)) + 1),
    '--focus', '--json'
  ], { timeout: 15_000, windowsHide: true })
}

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

const MAX_UNDO_HISTORY = 20
const refactorUndoStack: RefactorUndoSnapshot[] = []
let cachedCodeActions = new Map<string, LspCodeAction>()
let codeActionSeq = 1

interface CachedSafeDeletePlan {
  symbolName: string
  declarationPath: string
  declarationRange: LspRange
  usages: SafeDeleteUsageItem[]
}
let lastSafeDeletePlan: CachedSafeDeletePlan | null = null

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

export function getStagedMcpServerPath(cacheBaseDir?: string): string {
  const base =
    cacheBaseDir ||
    process.env.ORCA_KOTLIN_LSP_CACHE ||
    path.join(os.homedir(), '.cache', 'orca-kotlin-lsp')
  return path.join(base, 'mcp-server.mjs')
}

export function stageMcpServer(cacheBaseDir?: string): string | null {
  const sourcePath = path.resolve(
    path.dirname(fileURLToPath(import.meta.url)),
    '..',
    'mcp',
    'server.mjs'
  )
  if (!fs.existsSync(sourcePath)) return null

  const destPath = getStagedMcpServerPath(cacheBaseDir)
  const destDir = path.dirname(destPath)
  fs.mkdirSync(destDir, { recursive: true })

  const sourceBytes = fs.readFileSync(sourcePath)
  let needsWrite = true
  try {
    const existing = fs.readFileSync(destPath)
    if (existing.equals(sourceBytes)) needsWrite = false
  } catch {
    needsWrite = true
  }

  if (needsWrite) {
    const tmpPath = `${destPath}.${process.pid}.${Date.now()}.tmp`
    fs.writeFileSync(tmpPath, sourceBytes, { mode: 0o755 })
    fs.renameSync(tmpPath, destPath)
  }
  return destPath
}

export default function activate(orca: OrcaWorkerApi): void {
  orcaApi = orca
  try {
    const staged = stageMcpServer()
    if (staged) orca.log(`Staged MCP server at ${staged}`)
  } catch (err) {
    orca.log(`Failed to stage MCP server: ${err instanceof Error ? err.message : String(err)}`)
  }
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
    const requested = [...pendingNavByPath.values()].reverse().find((nav) => {
      try {
        return fs.readFileSync(nav.path, 'utf8').replace(/\r\n/g, '\n') === text.replace(/\r\n/g, '\n')
      } catch {
        return false
      }
    })
    if (requested && !previousPath) {
      const owner = await resolveWorkspaceForPath(requested.path)
      if (owner) ws = owner.workspace
    }
    if (!ws) {
      return { path: null, relativePath: null, workspaceRoot: null, diagnostics: [] }
    }
    currentWorkspace = ws

    let resolvedPath = previousPath || null
    let relativePath: string | null = resolvedPath ? path.relative(ws.root, resolvedPath) : null
    let confidence: 'exact' | 'symbol' | 'package' | undefined

    if (!resolvedPath) {
      // Prefer the requested file when multiple Kotlin files have identical contents.
      const pending = requested && relativePathWithin(ws.root, requested.path) ? requested : null
      if (pending) {
        resolvedPath = pending.path
        relativePath = path.relative(ws.root, resolvedPath).split(path.sep).join('/')
        confidence = 'exact'
      }
    }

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

  orca.panels.handle('lsp.pendingNavigation', async ({ path: filePath }) => ({
    navigation: pendingNavByPath.get(path.resolve(filePath)) ?? null
  }))
  orca.panels.handle('lsp.matchNavigation', async ({ text, path: filePath }) => {
    const exact = filePath ? pendingNavByPath.get(path.resolve(filePath)) : null
    if (exact) return { navigation: exact }
    const normalized = text.replace(/\r\n/g, '\n')
    const navigation = [...pendingNavByPath.values()].reverse().find((nav) => {
      try {
        return fs.readFileSync(nav.path, 'utf8').replace(/\r\n/g, '\n') === normalized
      } catch {
        return false
      }
    })
    return { navigation: navigation ?? null }
  })
  orca.panels.handle('lsp.ackNavigation', async ({ path: filePath, nonce }) => {
    const key = path.resolve(filePath)
    if (pendingNavByPath.get(key)?.nonce === nonce) {
      pendingNavByPath.delete(key)
    }
    return { ok: true }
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

  orca.panels.handle('lsp.workspaceSymbols', async ({ query, limit, includeText }) => {
    const focused = await resolveFocusedWorkspace(orca)
    const ws = focused || currentWorkspace
    if (!ws) {
      return { symbols: [], indexing: false, textSearched: Boolean(includeText) }
    }
    currentWorkspace = ws

    const maxResults = limit ?? 40
    const wantText = Boolean(includeText)
    const existing = sessions.get(ws.root)

    if (existing && existing.client.isConnected()) {
      const indexing = existing.client.getState().state === 'indexing'
      const textPromise = wantText
        ? searchWorkspaceText(ws.root, query, maxResults)
        : Promise.resolve([])

      let symbolResults: SymbolItem[] = []
      try {
        symbolResults = await existing.client.workspaceSymbols(query, maxResults)
      } catch (err) {
        orca.log(
          `workspace/symbol failed (${err instanceof Error ? err.message : String(err)}); using local fallback`
        )
      }
      if (symbolResults.length === 0) {
        symbolResults = searchWorkspaceSymbolsFallback(ws.root, query, maxResults)
      }

      if (!wantText) {
        return { symbols: symbolResults, indexing, textSearched: false }
      }
      const textResults = await textPromise
      return {
        symbols: mergeSymbolAndTextResults(symbolResults, textResults),
        indexing,
        textSearched: true
      }
    }

    // Warm up kotlin-lsp in the background without blocking symbol search
    if (!connectingSessions.has(ws.root)) {
      void ensureSession(orca, ws.root).catch((err) =>
        orca.log(`Background LSP start failed during workspaceSymbols: ${String(err)}`)
      )
    }

    const fallback = searchWorkspaceSymbolsFallback(ws.root, query, maxResults)
    if (!wantText) {
      return { symbols: fallback, indexing: true, textSearched: false }
    }
    const textResults = await searchWorkspaceText(ws.root, query, maxResults)
    return {
      symbols: mergeSymbolAndTextResults(fallback, textResults),
      indexing: true,
      textSearched: true
    }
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

  function relativePathWithin(root: string, targetPath: string): string | null {
    const resolvedRoot = path.resolve(root)
    const resolvedTarget = path.isAbsolute(targetPath)
      ? path.resolve(targetPath)
      : path.resolve(resolvedRoot, targetPath)

    const rel = path.relative(resolvedRoot, resolvedTarget)
    if (rel && !rel.startsWith('..') && !path.isAbsolute(rel)) {
      return rel
    }

    try {
      const realRoot = fs.realpathSync(resolvedRoot)
      const realTarget = fs.realpathSync(resolvedTarget)
      const realRel = path.relative(realRoot, realTarget)
      if (realRel && !realRel.startsWith('..') && !path.isAbsolute(realRel)) {
        return realRel
      }
    } catch {
      // ignore if path does not exist on disk
    }

    return null
  }

  async function resolveWorkspaceForPath(
    targetPath: string
  ): Promise<{ workspace: ActiveWorkspace; relativePath: string } | null> {
    const candidates: ActiveWorkspace[] = []
    if (currentWorkspace) {
      candidates.push(currentWorkspace)
    }
    const focused = await resolveFocusedWorkspace(orca)
    if (focused && focused.root !== currentWorkspace?.root) {
      candidates.push(focused)
    }

    for (const ws of candidates) {
      const rel = relativePathWithin(ws.root, targetPath)
      if (rel) {
        return { workspace: ws, relativePath: rel }
      }
    }

    try {
      const list = await orca.host.call('workspace.list')
      let best: { workspace: ActiveWorkspace; relativePath: string; rootLen: number } | null = null
      for (const w of list.workspaces) {
        if (!w.path) continue
        const rel = relativePathWithin(w.path, targetPath)
        if (!rel) continue
        const rootLen = path.resolve(w.path).length
        if (!best || rootLen > best.rootLen) {
          best = {
            workspace: {
              id: w.id,
              name: w.name || path.basename(w.path),
              root: w.path
            },
            relativePath: rel,
            rootLen
          }
        }
      }
      if (best) {
        return { workspace: best.workspace, relativePath: best.relativePath }
      }
    } catch (err) {
      orca.log(`Failed to list workspaces while resolving ${targetPath}: ${String(err)}`)
    }

    return null
  }

  async function openTargetLocation(
    targetPath: string,
    line: number,
    character: number,
    options?: { ensureWorkspaceVisible?: boolean; focusEditor?: boolean }
  ): Promise<boolean> {
    const resolved = await resolveWorkspaceForPath(targetPath)
    if (!resolved) {
      orca.log(`openTargetLocation: could not match workspace for ${targetPath}`)
      return false
    }

    const { workspace: ws, relativePath: relPath } = resolved
    const normalizedPath = path.isAbsolute(targetPath)
      ? path.resolve(targetPath)
      : path.resolve(ws.root, relPath)

    const isKotlinEditor = /\.kts?$/i.test(normalizedPath)
    let navigation: PendingNavigation | null = null
    if (isKotlinEditor) {
      navigation = {
        path: normalizedPath,
        line,
        character,
        nonce: navNonce++
      }
      pendingNavByPath.set(normalizedPath, navigation)
    }

    // `editor.open` opens the tab inside the workspace, while `workspace.open` shows/wakes the
    // workspace in Orca's window (required when Orca is on the welcome screen, the workspace is
    // sleeping, or another workspace is currently focused).
    const focused = await resolveFocusedWorkspace(orca)
    const shouldShowWorkspace =
      Boolean(options?.ensureWorkspaceVisible) || !focused || focused.id !== ws.id

    if (shouldShowWorkspace && orca.host.has('workspace.open')) {
      try {
        await orca.host.call('workspace.open', { workspaceId: ws.id })
      } catch (err) {
        orca.log(
          `workspace.open failed for ${ws.id}: ${err instanceof Error ? err.message : String(err)}`
        )
      }
    }

    if (isKotlinEditor && options?.focusEditor) {
      await openKotlinEditor(normalizedPath)
    } else if (isKotlinEditor) {
      await orca.host.call('editor.open', { workspaceId: ws.id, path: relPath })
    } else {
      await openNativeAtLocation(ws.root, normalizedPath, line, character)
    }
    // Send after opening so an existing tab can scroll once it is selected.
    if (navigation) orca.panels.post('lsp.navigate', navigation)
    currentWorkspace = ws
    return true
  }

  orca.panels.handle('lsp.openLocation', async ({ path: targetPath, line, character, from, focusEditor }) => {
    if (from) {
      pushNavBack(from)
      navForwardStack.length = 0
    }
    const opened = await openTargetLocation(targetPath, line, character, {
      ensureWorkspaceVisible: !from,
      focusEditor
    })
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

  async function syncAppliedUpdates(
    session: WorkspaceSession,
    updates: AppliedFileUpdate[]
  ): Promise<void> {
    let structureChanged = false
    for (const u of updates) {
      if (u.deleted) {
        session.client.closeDocument(u.path)
        structureChanged = true
      } else if (u.renamedTo) {
        session.client.closeDocument(u.path)
        if (u.text !== undefined) {
          await session.client.ensureOpen(u.renamedTo, u.text).catch(() => {})
        }
        structureChanged = true
      } else if (u.text !== undefined) {
        await session.client.ensureOpen(u.path, u.text).catch(() => {})
      }
    }
    if (structureChanged) {
      invalidateWorkspaceIndex(session.workspace.root)
    }
    if (updates.length > 0) {
      orca.panels.post('lsp.filesUpdated', { files: updates })
    }
  }

  function pushUndoSnapshot(snapshot: RefactorUndoSnapshot): void {
    refactorUndoStack.push(snapshot)
    if (refactorUndoStack.length > MAX_UNDO_HISTORY) {
      refactorUndoStack.shift()
    }
  }

  orca.panels.handle('lsp.prepareRename', async ({ path: filePath, line, character, text }) => {
    const session = await ensureSession(orca)
    const indexing = session.client.getState().state === 'indexing'
    try {
      const prepared = await session.client.prepareRename(filePath, line, character, text)
      if (!prepared) {
        return {
          canRename: false,
          indexing,
          reason: indexing
            ? 'Kotlin LSP is still indexing…'
            : 'This symbol cannot be renamed here'
        }
      }
      return {
        canRename: true,
        placeholder: prepared.placeholder,
        range: prepared.range,
        indexing
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      // Some kotlin-lsp versions don't implement prepareRename; fall back gracefully
      if (/method not found|unsupported|not supported/i.test(msg)) {
        return { canRename: true, indexing }
      }
      return {
        canRename: false,
        indexing,
        reason: msg
      }
    }
  })

  orca.panels.handle('lsp.renamePreview', async ({ path: filePath, line, character, newName, text }) => {
    const check = isValidKotlinIdentifier(newName)
    if (!check.valid) {
      return { ok: false, error: check.reason, indexing: false }
    }
    const session = await ensureSession(orca)
    const indexing = session.client.getState().state === 'indexing'
    try {
      const edit = await session.client.rename(filePath, line, character, newName.trim(), text)
      if (!edit) {
        return {
          ok: false,
          error: indexing
            ? 'Kotlin LSP is still indexing…'
            : 'Kotlin LSP returned no rename edits for this symbol',
          indexing
        }
      }
      const overrides = text !== undefined ? new Map([[filePath, text]]) : undefined
      const preview = buildRefactorPreview(session.workspace.root, edit, overrides)
      if (preview.totalEdits === 0 && preview.fileOps.length === 0) {
        return {
          ok: false,
          error: 'No occurrences found to rename',
          indexing
        }
      }
      return { ok: true, indexing, preview }
    } catch (err) {
      return {
        ok: false,
        error: err instanceof Error ? err.message : String(err),
        indexing
      }
    }
  })

  orca.panels.handle('lsp.renameApply', async ({ path: filePath, line, character, newName, text }) => {
    const check = isValidKotlinIdentifier(newName)
    if (!check.valid) {
      return {
        ok: false,
        error: check.reason,
        indexing: false,
        totalEdits: 0,
        affectedFiles: 0,
        canUndo: refactorUndoStack.length > 0
      }
    }
    const session = await ensureSession(orca)
    const indexing = session.client.getState().state === 'indexing'
    try {
      const trimmedName = newName.trim()
      const edit = await session.client.rename(filePath, line, character, trimmedName, text)
      if (!edit) {
        return {
          ok: false,
          error: indexing
            ? 'Kotlin LSP is still indexing…'
            : 'Kotlin LSP returned no rename edits for this symbol',
          indexing,
          totalEdits: 0,
          affectedFiles: 0,
          canUndo: refactorUndoStack.length > 0
        }
      }
      const overrides = text !== undefined ? new Map([[filePath, text]]) : undefined
      const preview = buildRefactorPreview(session.workspace.root, edit, overrides)
      if (preview.totalEdits === 0 && preview.fileOps.length === 0) {
        return {
          ok: false,
          error: 'No occurrences found to rename',
          indexing,
          totalEdits: 0,
          affectedFiles: 0,
          canUndo: refactorUndoStack.length > 0
        }
      }

      const description = `Rename to '${trimmedName}' (${preview.totalEdits} ${preview.totalEdits === 1 ? 'edit' : 'edits'} in ${preview.affectedFiles} ${preview.affectedFiles === 1 ? 'file' : 'files'})`
      const applied = executeWorkspaceEdit(edit, description, overrides)
      pushUndoSnapshot(applied.undo)
      await syncAppliedUpdates(session, applied.updatedFiles)

      const currentUpdate = applied.updatedFiles.find((u) => u.path === filePath)
      if (currentUpdate?.renamedTo) {
        const relNew = path.relative(session.workspace.root, currentUpdate.renamedTo)
        if (relNew && !relNew.startsWith('..') && !path.isAbsolute(relNew)) {
          void orca.host
            .call('editor.open', { workspaceId: session.workspace.id, path: relNew })
            .catch(() => {})
        }
      }

      return {
        ok: true,
        indexing,
        totalEdits: applied.totalEdits,
        affectedFiles: applied.affectedFiles,
        description,
        canUndo: true,
        ...(currentUpdate?.text !== undefined ? { updatedCurrentText: currentUpdate.text } : {}),
        ...(currentUpdate?.renamedTo ? { renamedCurrentTo: currentUpdate.renamedTo } : {})
      }
    } catch (err) {
      return {
        ok: false,
        error: err instanceof Error ? err.message : String(err),
        indexing,
        totalEdits: 0,
        affectedFiles: 0,
        canUndo: refactorUndoStack.length > 0
      }
    }
  })

  async function computeSafeDeletePlan(
    session: WorkspaceSession,
    filePath: string,
    line: number,
    character: number,
    symbolLabel?: string,
    text?: string
  ): Promise<{
    plan?: CachedSafeDeletePlan & { declarationPreview: string; declarationRelPath: string }
    error?: string
  }> {
    if (text !== undefined) {
      await session.client.ensureOpen(filePath, text).catch(() => {})
    }

    // 1. Resolve declaration location (works whether cursor is on declaration or on a usage)
    let declPath = filePath
    let declLine = line
    let declChar = character
    try {
      const defs = await session.client.definition(filePath, line, character)
      if (defs.length > 0) {
        const first = defs[0]
        const rel = path.relative(session.workspace.root, first.path)
        if (rel && !rel.startsWith('..') && !path.isAbsolute(rel)) {
          declPath = first.path
          declLine = first.line
          declChar = first.character
        } else {
          return { error: 'Cannot Safe Delete a symbol declared outside this workspace' }
        }
      }
    } catch {
      // fall back to cursor position
    }

    const declText =
      declPath === filePath && text !== undefined
        ? text
        : fs.existsSync(declPath)
          ? fs.readFileSync(declPath, 'utf8')
          : ''
    if (!declText) {
      return { error: 'Could not read declaration file' }
    }

    // 2. Find exact declaration range via documentSymbol tree (with fallback)
    let symbolName = symbolLabel || path.basename(declPath)
    let declarationRange: LspRange
    try {
      const tree = await session.client.documentSymbolTree(declPath, declText)
      const matched = findDeclarationSymbol(tree, declLine, declChar)
      if (matched) {
        symbolName = matched.name || symbolName
        declarationRange = expandDeclarationDeletionRange(declText, matched.range)
      } else {
        declarationRange = fallbackDeclarationRange(declText, declLine)
      }
    } catch {
      declarationRange = fallbackDeclarationRange(declText, declLine)
    }

    // 3. Collect all usages + incoming callers across workspace
    const [refRes, callRes] = await Promise.allSettled([
      session.client.references(declPath, declLine, declChar, false, declText),
      session.client.callHierarchy(declPath, declLine, declChar, 'incoming', declText)
    ])

    const rawLocations = refRes.status === 'fulfilled' ? [...refRes.value] : []
    if (callRes.status === 'fulfilled') {
      for (const caller of callRes.value.calls) {
        for (const site of caller.callSites) {
          rawLocations.push({
            path: caller.path,
            relativePath: caller.relativePath,
            uri: '',
            line: site.line,
            character: site.character,
            endLine: site.line,
            endCharacter: site.character,
            preview: site.preview
          })
        }
      }
    }

    // Filter out anything inside the declaration range itself and deduplicate by file+line
    const seenLineKeys = new Set<string>()
    const fileContentCache = new Map<string, string>()
    fileContentCache.set(declPath, declText)
    if (text !== undefined) fileContentCache.set(filePath, text)

    const usages: SafeDeleteUsageItem[] = []
    let idx = 0
    for (const loc of rawLocations) {
      if (
        loc.path === declPath &&
        loc.line >= declarationRange.start.line &&
        loc.line <= declarationRange.end.line
      ) {
        continue
      }
      const lineKey = `${loc.path}:${loc.line}`
      if (seenLineKeys.has(lineKey)) continue
      seenLineKeys.add(lineKey)

      let content = fileContentCache.get(loc.path)
      if (content === undefined) {
        content = fs.existsSync(loc.path) ? fs.readFileSync(loc.path, 'utf8') : ''
        fileContentCache.set(loc.path, content)
      }
      if (!content) continue

      usages.push(classifyUsageForSafeDelete(content, loc, idx++))
    }

    usages.sort((a, b) => a.relativePath.localeCompare(b.relativePath) || a.line - b.line)

    const declLines = declText.split(/\r?\n/)
    const declarationPreview = (declLines[declLine] || declLines[declarationRange.start.line] || '')
      .trim()
      .slice(0, 160)
    const relDecl = path.relative(session.workspace.root, declPath)

    return {
      plan: {
        symbolName,
        declarationPath: declPath,
        declarationRange,
        declarationPreview,
        declarationRelPath: relDecl && !relDecl.startsWith('..') ? relDecl : declPath,
        usages
      }
    }
  }

  orca.panels.handle(
    'lsp.safeDeleteInspect',
    async ({ path: filePath, line, character, symbolLabel, text }) => {
      const session = await ensureSession(orca)
      const indexing = session.client.getState().state === 'indexing'
      try {
        const result = await computeSafeDeletePlan(session, filePath, line, character, symbolLabel, text)
        if (!result.plan) {
          return { ok: false, error: result.error, indexing, usages: [] }
        }
        lastSafeDeletePlan = {
          symbolName: result.plan.symbolName,
          declarationPath: result.plan.declarationPath,
          declarationRange: result.plan.declarationRange,
          usages: result.plan.usages
        }
        // Also publish usages to the sidebar References view if any exist
        if (result.plan.usages.length > 0) {
          lastReferences = {
            symbolLabel: `${result.plan.symbolName} (Safe Delete usages)`,
            originPath: result.plan.declarationPath,
            originRelativePath: result.plan.declarationRelPath,
            originLine: result.plan.declarationRange.start.line,
            originCharacter: result.plan.declarationRange.start.character,
            kind: 'references',
            locations: result.plan.usages.map((u) => ({
              path: u.path,
              relativePath: u.relativePath,
              line: u.line,
              character: u.character,
              endLine: u.line,
              endCharacter: u.character,
              preview: u.preview
            }))
          }
          orca.panels.post('lsp.referencesUpdated', lastReferences)
        }
        return {
          ok: true,
          indexing,
          symbolName: result.plan.symbolName,
          declaration: {
            path: result.plan.declarationPath,
            relativePath: result.plan.declarationRelPath,
            line: result.plan.declarationRange.start.line,
            character: result.plan.declarationRange.start.character,
            endLine: result.plan.declarationRange.end.line,
            endCharacter: result.plan.declarationRange.end.character,
            preview: result.plan.declarationPreview
          },
          usages: result.plan.usages
        }
      } catch (err) {
        return {
          ok: false,
          error: err instanceof Error ? err.message : String(err),
          indexing,
          usages: []
        }
      }
    }
  )

  orca.panels.handle(
    'lsp.safeDeleteApply',
    async ({ path: filePath, line, character, mode, selectedUsageIds, text }) => {
      const session = await ensureSession(orca)
      try {
        let plan = lastSafeDeletePlan
        if (!plan) {
          const computed = await computeSafeDeletePlan(session, filePath, line, character, undefined, text)
          if (!computed.plan) {
            return {
              ok: false,
              error: computed.error || 'Could not resolve symbol for Safe Delete',
              totalEdits: 0,
              affectedFiles: 0,
              canUndo: refactorUndoStack.length > 0
            }
          }
          plan = {
            symbolName: computed.plan.symbolName,
            declarationPath: computed.plan.declarationPath,
            declarationRange: computed.plan.declarationRange,
            usages: computed.plan.usages
          }
        }

        const edit = buildSafeDeleteWorkspaceEdit({
          declarationPath: plan.declarationPath,
          declarationRange: plan.declarationRange,
          usages: plan.usages,
          mode,
          selectedUsageIds
        })

        const overrides = text !== undefined ? new Map([[filePath, text]]) : undefined
        const deletedUsagesCount =
          mode === 'declarationAndUsages'
            ? selectedUsageIds
              ? selectedUsageIds.length
              : plan.usages.length
            : 0
        const description =
          deletedUsagesCount > 0
            ? `Safe Delete '${plan.symbolName}' (declaration + ${deletedUsagesCount} ${deletedUsagesCount === 1 ? 'usage' : 'usages'})`
            : `Safe Delete '${plan.symbolName}'`

        const applied = executeWorkspaceEdit(edit, description, overrides)
        pushUndoSnapshot(applied.undo)
        lastSafeDeletePlan = null
        await syncAppliedUpdates(session, applied.updatedFiles)

        const currentUpdate = applied.updatedFiles.find((u) => u.path === filePath)
        return {
          ok: true,
          totalEdits: applied.totalEdits,
          affectedFiles: applied.affectedFiles,
          description,
          canUndo: true,
          ...(currentUpdate?.text !== undefined ? { updatedCurrentText: currentUpdate.text } : {})
        }
      } catch (err) {
        return {
          ok: false,
          error: err instanceof Error ? err.message : String(err),
          totalEdits: 0,
          affectedFiles: 0,
          canUndo: refactorUndoStack.length > 0
        }
      }
    }
  )

  orca.panels.handle(
    'lsp.refactorActions',
    async ({ path: filePath, startLine, startCharacter, endLine, endCharacter, text }) => {
      const ws = currentWorkspace
      const existing = ws ? sessions.get(ws.root) : undefined
      if (!existing || !existing.client.isConnected()) {
        return { actions: [], indexing: true }
      }
      const indexing = existing.client.getState().state === 'indexing'
      try {
        const raw = await existing.client.codeActions(
          filePath,
          {
            start: { line: startLine, character: startCharacter },
            end: { line: endLine, character: endCharacter }
          },
          ['refactor'],
          text
        )
        cachedCodeActions = new Map()
        const actions = raw
          .filter((a) => !/^rename\b/i.test(a.title) && !/^safe delete\b/i.test(a.title))
          .slice(0, 8)
          .map((a) => {
            const id = `ca-${codeActionSeq++}`
            cachedCodeActions.set(id, a)
            return { id, title: a.title, kind: a.kind }
          })
        return { actions, indexing }
      } catch {
        return { actions: [], indexing }
      }
    }
  )

  orca.panels.handle('lsp.applyRefactorAction', async ({ actionId, currentPath }) => {
    const action = cachedCodeActions.get(actionId)
    if (!action) {
      return {
        ok: false,
        error: 'Refactor action expired — reopen Refactor This',
        totalEdits: 0,
        affectedFiles: 0,
        canUndo: refactorUndoStack.length > 0
      }
    }
    const session = await ensureSession(orca)
    try {
      const resolved = await session.client.resolveCodeAction(action)
      if (!resolved.edit) {
        return {
          ok: false,
          error: `"${action.title}" did not return workspace edits`,
          totalEdits: 0,
          affectedFiles: 0,
          canUndo: refactorUndoStack.length > 0
        }
      }
      const applied = executeWorkspaceEdit(resolved.edit, action.title)
      pushUndoSnapshot(applied.undo)
      await syncAppliedUpdates(session, applied.updatedFiles)
      const currentUpdate = currentPath
        ? applied.updatedFiles.find((u) => u.path === currentPath)
        : undefined
      return {
        ok: true,
        totalEdits: applied.totalEdits,
        affectedFiles: applied.affectedFiles,
        description: action.title,
        canUndo: true,
        ...(currentUpdate?.text !== undefined ? { updatedCurrentText: currentUpdate.text } : {})
      }
    } catch (err) {
      return {
        ok: false,
        error: err instanceof Error ? err.message : String(err),
        totalEdits: 0,
        affectedFiles: 0,
        canUndo: refactorUndoStack.length > 0
      }
    }
  })

  orca.panels.handle('lsp.undoRefactor', async (input) => {
    const snapshot = refactorUndoStack.pop()
    if (!snapshot) {
      return { ok: false, restoredFiles: 0, error: 'Nothing to undo' }
    }
    try {
      const restored = undoWorkspaceEdit(snapshot)
      const ws = currentWorkspace
      const session = ws ? sessions.get(ws.root) : undefined
      if (session && session.client.isConnected()) {
        await syncAppliedUpdates(session, restored)
      } else if (restored.length > 0) {
        orca.panels.post('lsp.filesUpdated', { files: restored })
      }
      const currentUpdate = input?.currentPath
        ? restored.find((u) => u.path === input.currentPath)
        : undefined
      return {
        ok: true,
        description: snapshot.description,
        restoredFiles: restored.length,
        ...(currentUpdate?.text !== undefined ? { updatedCurrentText: currentUpdate.text } : {})
      }
    } catch (err) {
      return {
        ok: false,
        restoredFiles: 0,
        error: err instanceof Error ? err.message : String(err)
      }
    }
  })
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

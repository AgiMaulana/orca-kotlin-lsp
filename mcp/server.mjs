#!/usr/bin/env node
/**
 * Standalone, zero-dependency MCP server for JetBrains Kotlin LSP.
 *
 * Connects to the same shared `kotlin-lsp --multi-client` daemon per workspace
 * as the Orca plugin (`~/.cache/orca-kotlin-lsp/<workspaceHash>/port`), so agents
 * and the Orca editor share a single warm Gradle/Kotlin index.
 *
 * Speaks MCP over stdio (JSON-RPC 2.0, newline-delimited JSON per MCP spec).
 */
import { spawn } from 'node:child_process'
import crypto from 'node:crypto'
import fs from 'node:fs'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'
import readline from 'node:readline'
import { fileURLToPath, pathToFileURL } from 'node:url'

const SERVER_NAME = 'kotlin-lsp'
const SERVER_VERSION = '0.1.0'
const PROTOCOL_VERSION = '2024-11-05'

// ---------------------------------------------------------------------------
// Workspace & Daemon Discovery (mirrors src/lsp/daemon.ts)
// ---------------------------------------------------------------------------

function safeRealpath(p) {
  try {
    return fs.realpathSync(p)
  } catch {
    return path.resolve(p)
  }
}

function findWorkspaceRoot(filePath, explicitRoot) {
  if (explicitRoot) return safeRealpath(explicitRoot)
  let dir = filePath ? path.dirname(path.resolve(filePath)) : process.cwd()
  const markers = ['settings.gradle.kts', 'settings.gradle', 'pom.xml', '.git']
  let current = dir
  while (true) {
    for (const marker of markers) {
      if (fs.existsSync(path.join(current, marker))) {
        return safeRealpath(current)
      }
    }
    const parent = path.dirname(current)
    if (parent === current) break
    current = parent
  }
  return safeRealpath(process.cwd())
}

function getStateDir(workspaceRoot) {
  const realRoot = safeRealpath(workspaceRoot)
  const hash = crypto.createHash('sha256').update(realRoot).digest('hex').slice(0, 16)
  const base = process.env.ORCA_KOTLIN_LSP_CACHE || path.join(os.homedir(), '.cache', 'orca-kotlin-lsp')
  return path.join(base, hash)
}

function readPortFile(portFile) {
  try {
    if (!fs.existsSync(portFile)) return null
    const lines = fs.readFileSync(portFile, 'utf8').trim().split(/\r?\n/).map((l) => l.trim())
    const port = Number(lines[0])
    const pid = Number(lines[1])
    const buildVersion = lines[2] || 'unknown'
    if (!Number.isInteger(port) || port <= 0 || !Number.isInteger(pid) || pid <= 0) return null
    return { port, pid, buildVersion }
  } catch {
    return null
  }
}

function isAlive(pid) {
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}

function canConnectTcp(port, timeoutMs = 1500) {
  return new Promise((resolve) => {
    const s = net.connect({ host: '127.0.0.1', port })
    const t = setTimeout(() => {
      s.destroy()
      resolve(false)
    }, timeoutMs)
    s.once('connect', () => {
      clearTimeout(t)
      s.destroy()
      resolve(true)
    })
    s.once('error', () => {
      clearTimeout(t)
      s.destroy()
      resolve(false)
    })
  })
}

function detectFullJdk() {
  const candidates = [
    process.env.ORCA_KOTLIN_LSP_JDK,
    process.env.JAVA_HOME,
    '/opt/homebrew/opt/openjdk@21/libexec/openjdk.jdk/Contents/Home',
    '/opt/homebrew/opt/openjdk@17/libexec/openjdk.jdk/Contents/Home',
    '/opt/homebrew/opt/openjdk/libexec/openjdk.jdk/Contents/Home',
    '/Applications/Android Studio.app/Contents/jbr/Contents/Home',
    '/usr/local/opt/openjdk@21/libexec/openjdk.jdk/Contents/Home',
    '/usr/lib/jvm/java-21-openjdk-amd64',
    '/usr/lib/jvm/java-21-openjdk-arm64',
    '/usr/lib/jvm/java-17-openjdk-amd64'
  ].filter(Boolean)

  const exe = process.platform === 'win32' ? 'jlink.exe' : 'jlink'
  for (const dir of candidates) {
    try {
      if (fs.existsSync(path.join(dir, 'bin', exe))) return dir
    } catch {}
  }
  return null
}

function detectKotlinLspBinary() {
  const candidates = [
    process.env.KOTLIN_LSP_BIN,
    '/opt/homebrew/bin/kotlin-lsp',
    '/usr/local/bin/kotlin-lsp',
    '/usr/bin/kotlin-lsp'
  ].filter(Boolean)
  for (const bin of candidates) {
    try {
      if (fs.existsSync(bin)) return bin
    } catch {}
  }
  for (const dir of (process.env.PATH || '').split(path.delimiter)) {
    const full = path.join(dir, 'kotlin-lsp')
    try {
      if (fs.existsSync(full)) return full
    } catch {}
  }
  return null
}

async function ensureDaemon(workspaceRoot) {
  const realRoot = safeRealpath(workspaceRoot)
  const stateDir = getStateDir(realRoot)
  const portFile = path.join(stateDir, 'port')
  const systemPath = path.join(stateDir, 'system')
  fs.mkdirSync(stateDir, { recursive: true })

  const existing = readPortFile(portFile)
  if (existing && isAlive(existing.pid) && (await canConnectTcp(existing.port))) {
    return { ...existing, workspaceRoot: realRoot, reused: true, stateDir }
  }

  try {
    fs.unlinkSync(portFile)
  } catch {}

  const binary = detectKotlinLspBinary()
  if (!binary) {
    throw new Error('kotlin-lsp binary not found. Install via: brew install JetBrains/utils/kotlin-lsp')
  }

  const jdkHome = detectFullJdk()
  const env = { ...process.env }
  const gradleOpts = env.GRADLE_OPTS ? [env.GRADLE_OPTS] : []
  if (jdkHome) {
    env.JAVA_HOME = jdkHome
    gradleOpts.push(`-Dorg.gradle.java.home=${jdkHome}`)
  }
  if (!gradleOpts.join(' ').includes('kotlin.daemon.jvmargs')) {
    gradleOpts.push('-Dkotlin.daemon.jvmargs=-Xmx3g')
  }
  env.GRADLE_OPTS = gradleOpts.join(' ').trim()

  const idleTimeout = process.env.ORCA_KOTLIN_LSP_IDLE_TIMEOUT || '10m'
  const logFile = path.join(stateDir, 'daemon.log')
  const logFd = fs.openSync(logFile, 'w')

  const child = spawn(
    binary,
    [
      '--multi-client',
      '--socket=127.0.0.1:0',
      `--port-file=${portFile}`,
      `--system-path=${systemPath}`,
      `--idle-timeout=${idleTimeout}`
    ],
    { detached: true, stdio: ['ignore', logFd, logFd], env }
  )

  let exitCode = null
  child.on('exit', (code) => {
    exitCode = code
  })

  const deadline = Date.now() + 45_000
  while (Date.now() < deadline) {
    if (exitCode !== null) {
      fs.closeSync(logFd)
      const tail = fs.existsSync(logFile) ? fs.readFileSync(logFile, 'utf8').slice(-1000) : ''
      if (exitCode === 7 || /expired/i.test(tail)) {
        throw new Error('kotlin-lsp EAP build has expired. Upgrade with: brew upgrade --formula jetbrains/utils/kotlin-lsp')
      }
      throw new Error(`kotlin-lsp exited with code ${exitCode}: ${tail.slice(-300)}`)
    }
    const info = readPortFile(portFile)
    if (info && (await canConnectTcp(info.port, 500))) {
      child.unref()
      fs.closeSync(logFd)
      return { ...info, workspaceRoot: realRoot, reused: false, stateDir }
    }
    await new Promise((r) => setTimeout(r, 250))
  }

  try {
    child.kill()
  } catch {}
  fs.closeSync(logFd)
  throw new Error('Timed out waiting for kotlin-lsp to start')
}

// ---------------------------------------------------------------------------
// Minimal LSP Client over TCP
// ---------------------------------------------------------------------------

class TcpLspClient {
  constructor(workspaceRoot, port) {
    this.workspaceRoot = workspaceRoot
    this.port = port
    this.socket = null
    this.nextId = 1
    this.pending = new Map()
    this.buf = Buffer.alloc(0)
    this.opened = new Map()
    this.diagnostics = new Map()
    this.activeProgress = new Map()
    this.connected = false
  }

  async connect() {
    this.socket = await new Promise((resolve, reject) => {
      const s = net.connect({ host: '127.0.0.1', port: this.port })
      s.once('connect', () => resolve(s))
      s.once('error', reject)
    })
    this.socket.on('data', (chunk) => this.onData(chunk))
    this.socket.on('close', () => {
      this.connected = false
      for (const [, p] of this.pending) {
        clearTimeout(p.timer)
        p.reject(new Error('LSP socket closed'))
      }
      this.pending.clear()
    })

    const rootUri = pathToFileURL(this.workspaceRoot).href
    await this.request('initialize', {
      processId: process.pid,
      clientInfo: { name: 'orca-kotlin-lsp-mcp', version: SERVER_VERSION },
      rootUri,
      workspaceFolders: [{ uri: rootUri, name: path.basename(this.workspaceRoot) }],
      capabilities: {
        window: { workDoneProgress: true },
        workspace: { symbol: {} },
        textDocument: {
          definition: { linkSupport: true },
          typeDefinition: { linkSupport: true },
          implementation: { linkSupport: true },
          references: {},
          hover: { contentFormat: ['markdown', 'plaintext'] },
          documentSymbol: { hierarchicalDocumentSymbolSupport: true },
          callHierarchy: {},
          publishDiagnostics: {}
        }
      }
    })
    this.notify('initialized', {})
    this.connected = true
  }

  send(obj) {
    const json = JSON.stringify(obj)
    this.socket.write(`Content-Length: ${Buffer.byteLength(json, 'utf8')}\r\n\r\n${json}`)
  }

  request(method, params, timeoutMs = 45_000) {
    const id = this.nextId++
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id)
        reject(new Error(`LSP ${method} timed out after ${timeoutMs}ms`))
      }, timeoutMs)
      this.pending.set(id, { resolve, reject, timer })
      this.send({ jsonrpc: '2.0', id, method, params })
    })
  }

  notify(method, params) {
    this.send({ jsonrpc: '2.0', method, params })
  }

  onData(chunk) {
    this.buf = Buffer.concat([this.buf, chunk])
    while (true) {
      const idx = this.buf.indexOf('\r\n\r\n')
      if (idx === -1) return
      const header = this.buf.slice(0, idx).toString('ascii')
      const m = header.match(/Content-Length:\s*(\d+)/i)
      if (!m) {
        this.buf = this.buf.slice(idx + 4)
        continue
      }
      const len = Number(m[1])
      if (this.buf.length < idx + 4 + len) return
      const body = this.buf.slice(idx + 4, idx + 4 + len).toString('utf8')
      this.buf = this.buf.slice(idx + 4 + len)
      let msg
      try {
        msg = JSON.parse(body)
      } catch {
        continue
      }
      if (msg.id !== undefined && !msg.method) {
        const p = this.pending.get(msg.id)
        if (p) {
          clearTimeout(p.timer)
          this.pending.delete(msg.id)
          if (msg.error) p.reject(new Error(msg.error.message || JSON.stringify(msg.error)))
          else p.resolve(msg.result)
        }
      } else if (msg.id !== undefined && msg.method) {
        try {
          this.send({ jsonrpc: '2.0', id: msg.id, result: null })
        } catch {}
      } else if (msg.method === '$/progress') {
        const { token, value } = msg.params || {}
        if (value?.kind === 'begin') this.activeProgress.set(token, value.title || 'Indexing')
        else if (value?.kind === 'end') this.activeProgress.delete(token)
      } else if (msg.method === 'textDocument/publishDiagnostics') {
        if (msg.params?.uri) this.diagnostics.set(msg.params.uri, msg.params.diagnostics || [])
      }
    }
  }

  ensureOpen(filePath) {
    const absPath = path.isAbsolute(filePath) ? filePath : path.resolve(this.workspaceRoot, filePath)
    const text = fs.readFileSync(absPath, 'utf8')
    const uri = pathToFileURL(absPath).href
    const prev = this.opened.get(uri)
    if (!prev) {
      this.opened.set(uri, { version: 1, text })
      this.notify('textDocument/didOpen', {
        textDocument: { uri, languageId: 'kotlin', version: 1, text }
      })
    } else if (prev.text !== text) {
      const version = prev.version + 1
      this.opened.set(uri, { version, text })
      this.notify('textDocument/didChange', {
        textDocument: { uri, version },
        contentChanges: [{ text }]
      })
    }
    return uri
  }

  toRelative(absPath) {
    const rel = path.relative(this.workspaceRoot, absPath)
    return rel && !rel.startsWith('..') ? rel : absPath
  }

  normalizeLocations(raw) {
    if (!raw) return []
    const list = Array.isArray(raw) ? raw : [raw]
    const out = []
    for (const item of list) {
      const uri = item?.targetUri || item?.uri
      const range = item?.targetSelectionRange || item?.targetRange || item?.range
      if (!uri || !range) continue
      const absPath = uri.startsWith('file://') ? fileURLToPath(uri) : uri
      let preview
      try {
        const lines = fs.readFileSync(absPath, 'utf8').split(/\r?\n/)
        preview = lines[range.start.line]?.trim().slice(0, 160)
      } catch {}
      out.push({
        path: absPath,
        relativePath: this.toRelative(absPath),
        line: range.start.line + 1,
        column: range.start.character + 1,
        preview
      })
    }
    return out
  }
}

const clients = new Map()
const connectingClients = new Map()

async function getClient(workspaceRoot) {
  const realRoot = safeRealpath(workspaceRoot)
  const existing = clients.get(realRoot)
  if (existing && existing.connected) return existing

  const inflight = connectingClients.get(realRoot)
  if (inflight) return inflight

  const promise = (async () => {
    const endpoint = await ensureDaemon(realRoot)
    const client = new TcpLspClient(realRoot, endpoint.port)
    await client.connect()
    clients.set(realRoot, client)
    return client
  })().finally(() => {
    connectingClients.delete(realRoot)
  })

  connectingClients.set(realRoot, promise)
  return promise
}

// ---------------------------------------------------------------------------
// MCP Tool Definitions
// ---------------------------------------------------------------------------

const TOOLS = [
  {
    name: 'kotlin_definition',
    description:
      'Jump to the definition of a Kotlin symbol at a given 1-based line and column using JetBrains Kotlin LSP.',
    inputSchema: {
      type: 'object',
      properties: {
        file_path: { type: 'string', description: 'Absolute path to the .kt/.kts file' },
        line: { type: 'integer', description: '1-based line number' },
        character: { type: 'integer', description: '1-based column number' },
        workspace_root: { type: 'string', description: 'Optional Gradle/project root path' }
      },
      required: ['file_path', 'line', 'character']
    }
  },
  {
    name: 'kotlin_references',
    description:
      'Find all semantic references / usages of a Kotlin symbol across the project using JetBrains Kotlin LSP.',
    inputSchema: {
      type: 'object',
      properties: {
        file_path: { type: 'string', description: 'Absolute path to the .kt/.kts file' },
        line: { type: 'integer', description: '1-based line number' },
        character: { type: 'integer', description: '1-based column number' },
        include_declaration: { type: 'boolean', description: 'Include the declaration itself (default false)' },
        workspace_root: { type: 'string', description: 'Optional Gradle/project root path' }
      },
      required: ['file_path', 'line', 'character']
    }
  },
  {
    name: 'kotlin_implementations',
    description:
      'Find implementations of a Kotlin interface or abstract method using JetBrains Kotlin LSP.',
    inputSchema: {
      type: 'object',
      properties: {
        file_path: { type: 'string', description: 'Absolute path to the .kt/.kts file' },
        line: { type: 'integer', description: '1-based line number' },
        character: { type: 'integer', description: '1-based column number' },
        workspace_root: { type: 'string', description: 'Optional Gradle/project root path' }
      },
      required: ['file_path', 'line', 'character']
    }
  },
  {
    name: 'kotlin_call_hierarchy',
    description:
      'Inspect incoming callers or outgoing callees of a Kotlin function/method using JetBrains Kotlin LSP.',
    inputSchema: {
      type: 'object',
      properties: {
        file_path: { type: 'string', description: 'Absolute path to the .kt/.kts file' },
        line: { type: 'integer', description: '1-based line number' },
        character: { type: 'integer', description: '1-based column number' },
        direction: { type: 'string', enum: ['incoming', 'outgoing'], description: 'Call direction (default incoming)' },
        workspace_root: { type: 'string', description: 'Optional Gradle/project root path' }
      },
      required: ['file_path', 'line', 'character']
    }
  },
  {
    name: 'kotlin_hover',
    description:
      'Get inferred Kotlin type signature and KDoc hover info at a 1-based line and column.',
    inputSchema: {
      type: 'object',
      properties: {
        file_path: { type: 'string', description: 'Absolute path to the .kt/.kts file' },
        line: { type: 'integer', description: '1-based line number' },
        character: { type: 'integer', description: '1-based column number' },
        workspace_root: { type: 'string', description: 'Optional Gradle/project root path' }
      },
      required: ['file_path', 'line', 'character']
    }
  },
  {
    name: 'kotlin_document_symbols',
    description:
      'List all classes, interfaces, methods, and properties declared in a Kotlin file.',
    inputSchema: {
      type: 'object',
      properties: {
        file_path: { type: 'string', description: 'Absolute path to the .kt/.kts file' },
        workspace_root: { type: 'string', description: 'Optional Gradle/project root path' }
      },
      required: ['file_path']
    }
  },
  {
    name: 'kotlin_workspace_symbols',
    description:
      'Search Kotlin classes, interfaces, and functions across the entire workspace by name.',
    inputSchema: {
      type: 'object',
      properties: {
        query: { type: 'string', description: 'Symbol name or prefix to search' },
        workspace_root: { type: 'string', description: 'Gradle/project root path (defaults to cwd)' },
        limit: { type: 'integer', description: 'Maximum results to return (default 30)' }
      },
      required: ['query']
    }
  },
  {
    name: 'kotlin_diagnostics',
    description:
      'Return current Kotlin LSP compiler diagnostics (errors/warnings) for a file or workspace.',
    inputSchema: {
      type: 'object',
      properties: {
        file_path: { type: 'string', description: 'Optional absolute path to a .kt/.kts file' },
        workspace_root: { type: 'string', description: 'Optional Gradle/project root path' }
      }
    }
  },
  {
    name: 'kotlin_lsp_status',
    description:
      'Check whether the shared Kotlin LSP daemon is running and whether indexing is still in progress.',
    inputSchema: {
      type: 'object',
      properties: {
        workspace_root: { type: 'string', description: 'Optional Gradle/project root path' }
      }
    }
  }
]

async function handleToolCall(name, args = {}) {
  const root = findWorkspaceRoot(args.file_path, args.workspace_root)

  if (name === 'kotlin_lsp_status') {
    const stateDir = getStateDir(root)
    const portInfo = readPortFile(path.join(stateDir, 'port'))
    const running = Boolean(portInfo && isAlive(portInfo.pid))
    const client = clients.get(root)
    return {
      workspaceRoot: root,
      daemonRunning: running,
      port: portInfo?.port ?? null,
      pid: portInfo?.pid ?? null,
      buildVersion: portInfo?.buildVersion ?? null,
      activeTasks: client ? [...client.activeProgress.values()] : []
    }
  }

  const client = await getClient(root)
  const pos = () => ({
    line: Math.max(0, Number(args.line) - 1),
    character: Math.max(0, Number(args.character) - 1)
  })

  switch (name) {
    case 'kotlin_definition': {
      const uri = client.ensureOpen(args.file_path)
      const res = await client.request('textDocument/definition', {
        textDocument: { uri },
        position: pos()
      })
      return { locations: client.normalizeLocations(res), indexing: client.activeProgress.size > 0 }
    }
    case 'kotlin_references': {
      const uri = client.ensureOpen(args.file_path)
      const res = await client.request('textDocument/references', {
        textDocument: { uri },
        position: pos(),
        context: { includeDeclaration: Boolean(args.include_declaration) }
      })
      return { locations: client.normalizeLocations(res), indexing: client.activeProgress.size > 0 }
    }
    case 'kotlin_implementations': {
      const uri = client.ensureOpen(args.file_path)
      const res = await client.request('textDocument/implementation', {
        textDocument: { uri },
        position: pos()
      })
      return { locations: client.normalizeLocations(res), indexing: client.activeProgress.size > 0 }
    }
    case 'kotlin_call_hierarchy': {
      const uri = client.ensureOpen(args.file_path)
      const prepared = await client.request('textDocument/prepareCallHierarchy', {
        textDocument: { uri },
        position: pos()
      })
      if (!Array.isArray(prepared) || prepared.length === 0) {
        return { item: null, calls: [] }
      }
      const item = prepared[0]
      const direction = args.direction === 'outgoing' ? 'outgoing' : 'incoming'
      const method =
        direction === 'incoming' ? 'callHierarchy/incomingCalls' : 'callHierarchy/outgoingCalls'
      const calls = (await client.request(method, { item })) || []
      return {
        direction,
        item: {
          name: item.name,
          detail: item.detail,
          path: item.uri.startsWith('file://') ? fileURLToPath(item.uri) : item.uri,
          line: item.selectionRange.start.line + 1,
          column: item.selectionRange.start.character + 1
        },
        calls: calls.map((c) => {
          const target = direction === 'incoming' ? c.from : c.to
          const p = target.uri.startsWith('file://') ? fileURLToPath(target.uri) : target.uri
          return {
            name: target.name,
            detail: target.detail,
            path: p,
            relativePath: client.toRelative(p),
            line: target.selectionRange.start.line + 1,
            column: target.selectionRange.start.character + 1,
            callSites: (c.fromRanges || []).map((r) => ({
              line: r.start.line + 1,
              column: r.start.character + 1
            }))
          }
        })
      }
    }
    case 'kotlin_hover': {
      const uri = client.ensureOpen(args.file_path)
      const res = await client.request('textDocument/hover', {
        textDocument: { uri },
        position: pos()
      })
      if (!res || !res.contents) return { hover: null }
      const raw = res.contents
      const text =
        typeof raw === 'string'
          ? raw
          : Array.isArray(raw)
            ? raw.map((x) => (typeof x === 'string' ? x : x?.value || '')).join('\n\n')
            : raw.value || ''
      return { hover: text }
    }
    case 'kotlin_document_symbols': {
      const uri = client.ensureOpen(args.file_path)
      const res = (await client.request('textDocument/documentSymbol', {
        textDocument: { uri }
      })) || []
      const flat = []
      const walk = (items, container) => {
        for (const s of items) {
          const range = s.selectionRange || s.range || s.location?.range
          if (range) {
            flat.push({
              name: s.name,
              kind: s.kind,
              detail: s.detail,
              container,
              line: range.start.line + 1,
              column: range.start.character + 1
            })
          }
          if (Array.isArray(s.children)) walk(s.children, s.name)
        }
      }
      walk(res, undefined)
      return { symbols: flat }
    }
    case 'kotlin_workspace_symbols': {
      const limit = Number(args.limit) || 30
      const res = (await client.request('workspace/symbol', { query: String(args.query || '') })) || []
      return {
        symbols: res.slice(0, limit).map((s) => {
          const p = s.location.uri.startsWith('file://')
            ? fileURLToPath(s.location.uri)
            : s.location.uri
          const range = s.location.range
          return {
            name: s.name,
            kind: s.kind,
            containerName: s.containerName,
            path: p,
            relativePath: client.toRelative(p),
            line: range ? range.start.line + 1 : 1,
            column: range ? range.start.character + 1 : 1
          }
        })
      }
    }
    case 'kotlin_diagnostics': {
      if (args.file_path) {
        const uri = client.ensureOpen(args.file_path)
        const list = client.diagnostics.get(uri) || []
        return {
          file: args.file_path,
          diagnostics: list.map((d) => ({
            severity: d.severity,
            message: d.message,
            line: d.range.start.line + 1,
            column: d.range.start.character + 1
          }))
        }
      }
      const files = []
      for (const [uri, list] of client.diagnostics.entries()) {
        if (!list.length) continue
        const p = uri.startsWith('file://') ? fileURLToPath(uri) : uri
        files.push({
          path: p,
          relativePath: client.toRelative(p),
          diagnostics: list.map((d) => ({
            severity: d.severity,
            message: d.message,
            line: d.range.start.line + 1,
            column: d.range.start.character + 1
          }))
        })
      }
      return { files }
    }
    default:
      throw new Error(`Unknown tool: ${name}`)
  }
}

// ---------------------------------------------------------------------------
// MCP JSON-RPC 2.0 Stdio Loop
// ---------------------------------------------------------------------------

function writeMessage(msg) {
  process.stdout.write(JSON.stringify(msg) + '\n')
}

async function handleJsonRpc(msg) {
  const { id, method, params } = msg
  if (!method) return

  if (method === 'initialize') {
    writeMessage({
      jsonrpc: '2.0',
      id,
      result: {
        protocolVersion: PROTOCOL_VERSION,
        capabilities: { tools: {} },
        serverInfo: { name: SERVER_NAME, version: SERVER_VERSION }
      }
    })
    return
  }

  if (method === 'notifications/initialized' || method === 'notifications/cancelled') {
    return
  }

  if (method === 'ping') {
    writeMessage({ jsonrpc: '2.0', id, result: {} })
    return
  }

  if (method === 'tools/list') {
    writeMessage({ jsonrpc: '2.0', id, result: { tools: TOOLS } })
    return
  }

  if (method === 'tools/call') {
    try {
      const data = await handleToolCall(params?.name, params?.arguments || {})
      writeMessage({
        jsonrpc: '2.0',
        id,
        result: {
          content: [{ type: 'text', text: JSON.stringify(data, null, 2) }]
        }
      })
    } catch (err) {
      writeMessage({
        jsonrpc: '2.0',
        id,
        result: {
          isError: true,
          content: [{ type: 'text', text: err instanceof Error ? err.message : String(err) }]
        }
      })
    }
    return
  }

  if (id !== undefined) {
    writeMessage({
      jsonrpc: '2.0',
      id,
      error: { code: -32601, message: `Method not found: ${method}` }
    })
  }
}

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity })
rl.on('line', (line) => {
  const trimmed = line.trim()
  if (!trimmed) return
  try {
    const msg = JSON.parse(trimmed)
    void handleJsonRpc(msg)
  } catch {
    // ignore malformed lines
  }
})

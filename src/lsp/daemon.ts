import { spawn } from 'node:child_process'
import crypto from 'node:crypto'
import fs from 'node:fs'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'
import { detectFullJdk, detectKotlinLspBinary } from './jdk.ts'

export interface DaemonOptions {
  workspaceRoot: string
  kotlinLspPath?: string
  jdkHome?: string
  idleTimeout?: string
  cacheBaseDir?: string
  jvmOptions?: string
  onLog?: (line: string) => void
}

export interface DaemonEndpoint {
  workspaceRoot: string
  port: number
  pid: number
  buildVersion: string
  reused: boolean
  stateDir: string
}

export class KotlinLspError extends Error {
  code: 'binary_not_found' | 'eap_expired' | 'startup_failed' | 'startup_timeout'
  constructor(
    code: 'binary_not_found' | 'eap_expired' | 'startup_failed' | 'startup_timeout',
    message: string
  ) {
    super(message)
    this.name = 'KotlinLspError'
    this.code = code
  }
}

export function getWorkspaceStateDir(workspaceRoot: string, cacheBaseDir?: string): string {
  const realRoot = safeRealpath(workspaceRoot)
  const hash = crypto.createHash('sha256').update(realRoot).digest('hex').slice(0, 16)
  const base = cacheBaseDir || path.join(os.homedir(), '.cache', 'orca-kotlin-lsp')
  return path.join(base, hash)
}

function safeRealpath(p: string): string {
  try {
    return fs.realpathSync(p)
  } catch {
    return path.resolve(p)
  }
}

export interface PortFileInfo {
  port: number
  pid: number
  buildVersion: string
}

export function readPortFile(portFile: string): PortFileInfo | null {
  try {
    if (!fs.existsSync(portFile)) return null
    const lines = fs
      .readFileSync(portFile, 'utf8')
      .trim()
      .split(/\r?\n/)
      .map((l) => l.trim())
    const port = Number(lines[0])
    const pid = Number(lines[1])
    const buildVersion = lines[2] || 'unknown'
    if (!Number.isInteger(port) || port <= 0) return null
    if (!Number.isInteger(pid) || pid <= 0) return null
    return { port, pid, buildVersion }
  } catch {
    return null
  }
}

export function isProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}

async function canConnectTcp(port: number, timeoutMs = 1500): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = net.connect({ host: '127.0.0.1', port })
    const timer = setTimeout(() => {
      socket.destroy()
      resolve(false)
    }, timeoutMs)
    socket.once('connect', () => {
      clearTimeout(timer)
      socket.destroy()
      resolve(true)
    })
    socket.once('error', () => {
      clearTimeout(timer)
      socket.destroy()
      resolve(false)
    })
  })
}

/**
 * Ensures a shared `kotlin-lsp --multi-client` daemon is running for `workspaceRoot`.
 * Reuses an already-running daemon if its port file is valid and its TCP socket responds.
 */
export async function ensureDaemon(options: DaemonOptions): Promise<DaemonEndpoint> {
  const realRoot = safeRealpath(options.workspaceRoot)
  const stateDir = getWorkspaceStateDir(realRoot, options.cacheBaseDir)
  const portFile = path.join(stateDir, 'port')
  const systemPath = path.join(stateDir, 'system')
  const metaFile = path.join(stateDir, 'meta.json')

  fs.mkdirSync(stateDir, { recursive: true })

  // 1. Reuse existing healthy daemon if present
  const existing = readPortFile(portFile)
  if (existing && isProcessAlive(existing.pid) && (await canConnectTcp(existing.port))) {
    options.onLog?.(
      `Reusing kotlin-lsp daemon pid=${existing.pid} port=${existing.port} (${existing.buildVersion})`
    )
    return {
      workspaceRoot: realRoot,
      port: existing.port,
      pid: existing.pid,
      buildVersion: existing.buildVersion,
      reused: true,
      stateDir
    }
  }

  // Clean stale port file
  try {
    fs.unlinkSync(portFile)
  } catch {
    // ignore
  }

  // 2. Locate kotlin-lsp binary
  const binary = detectKotlinLspBinary(options.kotlinLspPath)
  if (!binary) {
    throw new KotlinLspError(
      'binary_not_found',
      'kotlin-lsp binary not found. Install it with: brew install JetBrains/utils/kotlin-lsp'
    )
  }

  // 3. Locate full JDK with jlink (required by Android Gradle Plugin)
  const jdkHome = detectFullJdk(options.jdkHome)
  const env: NodeJS.ProcessEnv = { ...process.env }
  const gradleOpts: string[] = env.GRADLE_OPTS ? [env.GRADLE_OPTS] : []
  if (jdkHome) {
    env.JAVA_HOME = jdkHome
    gradleOpts.push(`-Dorg.gradle.java.home=${jdkHome}`)
  }
  if (!gradleOpts.join(' ').includes('kotlin.daemon.jvmargs')) {
    gradleOpts.push('-Dkotlin.daemon.jvmargs=-Xmx3g')
  }
  env.GRADLE_OPTS = gradleOpts.join(' ').trim()
  if (options.jvmOptions) {
    env.IJ_JAVA_OPTIONS = options.jvmOptions
  }

  const idleTimeout = options.idleTimeout || '10m'
  const args = [
    '--multi-client',
    '--socket=127.0.0.1:0',
    `--port-file=${portFile}`,
    `--system-path=${systemPath}`,
    `--idle-timeout=${idleTimeout}`
  ]

  options.onLog?.(`Starting kotlin-lsp (${binary}) for ${realRoot} with JDK=${jdkHome || 'default'}`)

  fs.writeFileSync(
    metaFile,
    JSON.stringify({ workspaceRoot: realRoot, startedAt: Date.now(), jdkHome }, null, 2)
  )

  const logFile = path.join(stateDir, 'daemon.log')
  const logFd = fs.openSync(logFile, 'w')

  const child = spawn(binary, args, {
    detached: true,
    stdio: ['ignore', logFd, logFd],
    env
  })

  let exitCode: number | null = null
  child.on('exit', (code) => {
    exitCode = code
  })

  // Wait up to 45s for port file to appear
  const deadline = Date.now() + 45_000
  while (Date.now() < deadline) {
    if (exitCode !== null) {
      fs.closeSync(logFd)
      const tail = readTail(logFile, 2000)
      if (exitCode === 7 || /expired/i.test(tail)) {
        throw new KotlinLspError(
          'eap_expired',
          'kotlin-lsp EAP build has expired. Upgrade with: brew upgrade --formula jetbrains/utils/kotlin-lsp'
        )
      }
      throw new KotlinLspError(
        'startup_failed',
        `kotlin-lsp exited early with code ${exitCode}. Log: ${tail.slice(-400)}`
      )
    }

    const info = readPortFile(portFile)
    if (info && (await canConnectTcp(info.port, 500))) {
      child.unref()
      fs.closeSync(logFd)
      options.onLog?.(
        `kotlin-lsp ready pid=${info.pid} port=${info.port} (${info.buildVersion})`
      )
      return {
        workspaceRoot: realRoot,
        port: info.port,
        pid: info.pid,
        buildVersion: info.buildVersion,
        reused: false,
        stateDir
      }
    }

    await new Promise((r) => setTimeout(r, 250))
  }

  try {
    child.kill()
  } catch {
    // ignore
  }
  fs.closeSync(logFd)
  throw new KotlinLspError('startup_timeout', 'Timed out waiting for kotlin-lsp to bind a port')
}

export function stopDaemon(workspaceRoot: string, cacheBaseDir?: string): boolean {
  const stateDir = getWorkspaceStateDir(workspaceRoot, cacheBaseDir)
  const portFile = path.join(stateDir, 'port')
  const info = readPortFile(portFile)
  if (!info) return false
  try {
    process.kill(info.pid, 'SIGTERM')
  } catch {
    // already dead
  }
  try {
    fs.unlinkSync(portFile)
  } catch {
    // ignore
  }
  return true
}

function readTail(filePath: string, maxBytes: number): string {
  try {
    const stat = fs.statSync(filePath)
    const start = Math.max(0, stat.size - maxBytes)
    const fd = fs.openSync(filePath, 'r')
    const buf = Buffer.alloc(stat.size - start)
    fs.readSync(fd, buf, 0, buf.length, start)
    fs.closeSync(fd)
    return buf.toString('utf8')
  } catch {
    return ''
  }
}

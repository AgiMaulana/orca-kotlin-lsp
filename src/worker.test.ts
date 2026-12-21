import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { assert, mockHost, mountWorker, test } from 'orca/testing'
import * as workerModule from './worker.ts'
import {
  invalidateWorkspaceIndex,
  mergeSymbolAndTextResults,
  resolveKotlinFile,
  searchWorkspaceSymbolsFallback,
  searchWorkspaceText,
  searchWorkspaceTextFallback
} from './lsp/resolver.ts'
import { readPortFile } from './lsp/daemon.ts'

test('resolveKotlinFile matches Kotlin file by package and exact content hash', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'orca-kt-resolver-'))
  try {
    const dir = path.join(tmp, 'feature', 'src', 'main', 'kotlin', 'com', 'example', 'api')
    fs.mkdirSync(dir, { recursive: true })
    const file = path.join(dir, 'ReverseGeocodingApi.kt')
    const content = [
      'package com.example.api',
      '',
      'interface ReverseGeocodingApi {',
      '    suspend fun getReverseGeocoding(lat: Double, lng: Double): String',
      '}',
      ''
    ].join('\n')
    fs.writeFileSync(file, content, 'utf8')

    const match = resolveKotlinFile(tmp, content)
    assert.ok(match)
    assert.equal(match.path, file)
    assert.equal(match.confidence, 'exact')

    // Also resolves slightly edited unsaved text via package + symbol fallback
    const edited = content.replace('String', 'Result<String>')
    const matchEdited = resolveKotlinFile(tmp, edited)
    assert.ok(matchEdited)
    assert.equal(matchEdited.path, file)

    // Resolves .kts scripts without a package or class declaration via full-workspace exact hash
    const gradleFile = path.join(tmp, 'feature', 'build.gradle.kts')
    const gradleContent = 'plugins {\n    kotlin("android")\n}\n'
    fs.writeFileSync(gradleFile, gradleContent, 'utf8')
    invalidateWorkspaceIndex(tmp)
    const matchGradle = resolveKotlinFile(tmp, gradleContent)
    assert.ok(matchGradle)
    assert.equal(matchGradle.path, gradleFile)
    assert.equal(matchGradle.confidence, 'exact')
  } finally {
    invalidateWorkspaceIndex(tmp)
    fs.rmSync(tmp, { recursive: true, force: true })
  }
})

test('readPortFile parses 3-line kotlin-lsp port file format', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'orca-kt-port-'))
  try {
    const portFile = path.join(tmp, 'port')
    fs.writeFileSync(portFile, '53021\n9704\nILS-271.3588.0\n', 'utf8')
    const parsed = readPortFile(portFile)
    assert.deepEqual(parsed, { port: 53021, pid: 9704, buildVersion: 'ILS-271.3588.0' })
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true })
  }
})

test('worker reports idle status and returns empty diagnostics when no session started', async () => {
  const host = mockHost({
    results: {
      'workspace.readContext': {
        workspaceId: 'ws-1',
        branch: 'main',
        displayName: 'DemoApp',
        terminals: []
      },
      'workspace.list': {
        workspaces: [
          {
            id: 'ws-1',
            kind: 'worktree',
            name: 'DemoApp',
            path: '/tmp/demo-app',
            branch: 'main',
            hostId: 'local'
          }
        ],
        truncated: false
      },
      'statusBar.update': { ok: true }
    }
  })

  const worker = await mountWorker(workerModule, { host })

  const status = await worker.request('lsp.status')
  assert.equal(status.state, 'idle')
  assert.equal(status.workspaceName, 'DemoApp')

  const diags = await worker.request('lsp.diagnostics')
  assert.deepEqual(diags.files, [])

  const inspected = await worker.request('lsp.inspectSymbol', {
    path: '/tmp/demo-app/Main.kt',
    line: 0,
    character: 0
  })
  assert.equal(inspected.ready, false)
  assert.equal(inspected.indexing, true)
  assert.deepEqual(inspected.definitions, [])
  assert.deepEqual(inspected.references, [])
  assert.deepEqual(inspected.callers, [])
  assert.deepEqual(inspected.implementations, [])

  await worker.deactivate()
})

test('openLocation wakes/shows the owning workspace before calling editor.open', async () => {
  const host = mockHost({
    results: {
      // Simulate Orca on the welcome screen / unfocused workspace
      'workspace.readContext': null,
      'workspace.list': {
        workspaces: [
          {
            id: 'ws-alpha',
            kind: 'worktree',
            name: 'Alpha',
            path: '/tmp/ws-alpha',
            branch: 'main',
            hostId: 'local'
          },
          {
            id: 'ws-beta',
            kind: 'worktree',
            name: 'Beta',
            path: '/tmp/ws-beta',
            branch: 'feature/profile',
            hostId: 'local'
          }
        ],
        truncated: false
      },
      'workspace.open': { opened: true },
      'editor.open': { opened: true },
      'statusBar.update': { ok: true }
    }
  })

  const worker = await mountWorker(workerModule, { host })

  const res = await worker.request('lsp.openLocation', {
    path: '/tmp/ws-beta/feature/profile/ProfileScreen.kt',
    line: 24,
    character: 4
  })
  assert.equal(res.opened, true)

  const openCalls = host.calls.filter(
    (c) => c.method === 'workspace.open' || c.method === 'editor.open'
  )
  assert.deepEqual(
    openCalls.map((c) => ({ method: c.method, params: c.params })),
    [
      { method: 'workspace.open', params: { workspaceId: 'ws-beta' } },
      {
        method: 'editor.open',
        params: { workspaceId: 'ws-beta', path: 'feature/profile/ProfileScreen.kt' }
      }
    ]
  )

  const filePath = '/tmp/ws-beta/feature/profile/ProfileScreen.kt'
  const { navigation } = await worker.request('lsp.pendingNavigation', { path: filePath })
  assert.ok(navigation)
  assert.equal(navigation.line, 24)
  await worker.request('lsp.ackNavigation', { path: filePath, nonce: navigation.nonce + 1 })
  assert.ok((await worker.request('lsp.pendingNavigation', { path: filePath })).navigation)
  await worker.request('lsp.ackNavigation', { path: filePath, nonce: navigation.nonce })
  assert.equal((await worker.request('lsp.pendingNavigation', { path: filePath })).navigation, null)

  await worker.deactivate()
})

test('searchWorkspaceSymbolsFallback finds Kotlin classes and functions without LSP', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'orca-kt-symbols-'))
  try {
    const dir = path.join(tmp, 'feature', 'profile', 'src', 'main', 'java', 'com', 'example')
    fs.mkdirSync(dir, { recursive: true })
    const file = path.join(dir, 'ProfileScreen.kt')
    fs.writeFileSync(
      file,
      [
        'package com.example',
        '',
        'class ProfileScreenState',
        '',
        '@Composable',
        'fun ProfileScreen() {}',
        '',
        'fun NavGraphBuilder.navigateToProfileScreen() {}',
        ''
      ].join('\n'),
      'utf8'
    )

    const hits = searchWorkspaceSymbolsFallback(tmp, 'ProfileScreen', 20)
    assert.ok(hits.length >= 3)
    assert.equal(hits[0].name, 'ProfileScreen')
    assert.equal(hits[0].line, 5)
    assert.ok(hits.some((h) => h.name === 'ProfileScreenState' && h.line === 2))
    assert.ok(hits.some((h) => h.name === 'navigateToProfileScreen' && h.line === 7))

    // CamelCase query support
    const camelHits = searchWorkspaceSymbolsFallback(tmp, 'PS', 20)
    assert.ok(camelHits.some((h) => h.name === 'ProfileScreen'))
  } finally {
    invalidateWorkspaceIndex(tmp)
    fs.rmSync(tmp, { recursive: true, force: true })
  }
})

test('searchWorkspaceText finds flag-like literals across files and skips binaries/ignored dirs', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'orca-kt-text-'))
  try {
    const wfDir = path.join(tmp, '.github', 'workflows')
    const buildDir = path.join(tmp, 'build')
    fs.mkdirSync(wfDir, { recursive: true })
    fs.mkdirSync(buildDir, { recursive: true })

    fs.writeFileSync(
      path.join(tmp, 'README.md'),
      'Run `./gradlew dependencies --write-locks` to refresh lockfiles.\n',
      'utf8'
    )
    fs.writeFileSync(
      path.join(wfDir, 'ci.yml'),
      '      - run: ./gradlew test --WRITE-LOCKS\n',
      'utf8'
    )
    fs.writeFileSync(
      path.join(tmp, 'build.gradle.kts'),
      '// see --write-locks docs\n',
      'utf8'
    )
    fs.writeFileSync(
      path.join(buildDir, 'ignored.txt'),
      '--write-locks should be ignored in build/\n',
      'utf8'
    )
    fs.writeFileSync(
      path.join(tmp, 'binary.png'),
      Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0x2d, 0x2d, ...Buffer.from('write-locks')])
    )

    // Verify both primary backend (rg / git grep / fallback) and pure Node fallback
    for (const hits of [
      await searchWorkspaceText(tmp, '--write-locks', 20),
      searchWorkspaceTextFallback(tmp, '--write-locks', 20)
    ]) {
      const rels = hits.map((h) => h.relativePath).sort()
      assert.deepEqual(rels, ['.github/workflows/ci.yml', 'README.md', 'build.gradle.kts'])
      assert.ok(hits.every((h) => h.source === 'text'))
      assert.ok(hits.every((h) => h.preview && h.preview.toLowerCase().includes('--write-locks')))
      const readmeHit = hits.find((h) => h.relativePath === 'README.md')
      assert.ok(readmeHit)
      assert.equal(readmeHit.line, 0)
      assert.equal(readmeHit.character, 28)
    }

    // Verify merge deduplicates symbol and text matches on the same file+line
    const symPath = path.join(tmp, 'build.gradle.kts')
    const merged = mergeSymbolAndTextResults(
      [
        {
          name: 'BuildConfig',
          kind: 5,
          path: symPath,
          relativePath: 'build.gradle.kts',
          line: 0,
          character: 0,
          endLine: 0,
          endCharacter: 11
        }
      ],
      [
        {
          name: 'build.gradle.kts',
          kind: 1,
          path: symPath,
          relativePath: 'build.gradle.kts',
          line: 0,
          character: 7,
          endLine: 0,
          endCharacter: 20,
          source: 'text',
          preview: '// see --write-locks docs'
        },
        {
          name: 'README.md',
          kind: 1,
          path: path.join(tmp, 'README.md'),
          relativePath: 'README.md',
          line: 0,
          character: 29,
          endLine: 0,
          endCharacter: 42,
          source: 'text',
          preview: 'Run `./gradlew dependencies --write-locks` to refresh lockfiles.'
        }
      ]
    )
    assert.equal(merged.length, 2)
    assert.equal(merged[0].source, 'symbol')
    assert.equal(merged[1].source, 'text')
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true })
  }
})

test('worker lsp.workspaceSymbols includes text matches only when includeText is true', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'orca-kt-worker-text-'))
  try {
    fs.writeFileSync(
      path.join(tmp, 'notes.md'),
      'Remember to pass --write-locks when updating dependencies.\n',
      'utf8'
    )
    const host = mockHost({
      settings: {
        // Prevent background warmup from spawning a real kotlin-lsp daemon for the temp dir
        kotlinLspPath: '/usr/bin/false'
      },
      results: {
        'workspace.readContext': {
          workspaceId: 'ws-1',
          branch: 'main',
          displayName: 'DemoApp',
          terminals: []
        },
        'workspace.list': {
          workspaces: [
            {
              id: 'ws-1',
              kind: 'worktree',
              name: 'DemoApp',
              path: tmp,
              branch: 'main',
              hostId: 'local'
            }
          ],
          truncated: false
        },
        'statusBar.update': { ok: true }
      }
    })

    const worker = await mountWorker(workerModule, { host })

    const symbolsOnly = await worker.request('lsp.workspaceSymbols', {
      query: '--write-locks',
      limit: 20
    })
    assert.equal(symbolsOnly.symbols.length, 0)
    assert.equal(symbolsOnly.textSearched, false)

    const withText = await worker.request('lsp.workspaceSymbols', {
      query: '--write-locks',
      limit: 20,
      includeText: true
    })
    assert.equal(withText.textSearched, true)
    assert.equal(withText.symbols.length, 1)
    assert.equal(withText.symbols[0].source, 'text')
    assert.equal(withText.symbols[0].relativePath, 'notes.md')

    await worker.deactivate()
  } finally {
    invalidateWorkspaceIndex(tmp)
    fs.rmSync(tmp, { recursive: true, force: true })
  }
})

test('staged MCP server boots from an arbitrary working directory using the manifest command', () => {
  const tmpCache = fs.mkdtempSync(path.join(os.tmpdir(), 'orca-kt-mcp-cache-'))
  try {
    const staged = workerModule.stageMcpServer(tmpCache)
    assert.ok(staged)
    assert.equal(fs.existsSync(staged), true)

    const pluginRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
    const manifest = JSON.parse(
      fs.readFileSync(path.join(pluginRoot, 'orca-plugin.json'), 'utf8')
    ) as {
      contributes: { mcpServers: Array<{ name: string; command: string; args: string[] }> }
    }
    const server = manifest.contributes.mcpServers[0]
    assert.equal(server.name, 'kotlin-lsp')

    const input =
      [
        JSON.stringify({
          jsonrpc: '2.0',
          id: 1,
          method: 'initialize',
          params: {
            protocolVersion: '2024-11-05',
            capabilities: {},
            clientInfo: { name: 'test', version: '1.0' }
          }
        }),
        JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} })
      ].join('\n') + '\n'

    const res = spawnSync(server.command, server.args, {
      cwd: os.tmpdir(),
      env: { ...process.env, ORCA_KOTLIN_LSP_CACHE: tmpCache },
      input,
      encoding: 'utf8',
      timeout: 10_000
    })

    assert.equal(res.status, 0, `MCP server exited with ${res.status}: ${res.stderr}`)
    const lines = res.stdout
      .trim()
      .split(/\r?\n/)
      .filter(Boolean)
      .map((l) => JSON.parse(l))
    assert.equal(lines.length, 2)
    assert.equal(lines[0].id, 1)
    assert.equal(lines[0].result.serverInfo.name, 'kotlin-lsp')
    assert.equal(lines[1].id, 2)
    assert.equal(lines[1].result.tools.length, 9)
  } finally {
    fs.rmSync(tmpCache, { recursive: true, force: true })
  }
})

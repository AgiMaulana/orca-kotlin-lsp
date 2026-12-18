import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { assert, mockHost, mountWorker, test } from 'orca/testing'
import * as workerModule from './worker.ts'
import { invalidateWorkspaceIndex, resolveKotlinFile } from './lsp/resolver.ts'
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

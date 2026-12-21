import { assert, mockHost, mount, test } from 'orca/testing'
import * as panelModule from './panel.tsx'

test('renders Kotlin LSP status and references', async () => {
  const host = mockHost({
    requests: {
      'lsp.status': {
        workspaceId: 'ws-1',
        workspaceName: 'MobileAppGDAndroid',
        workspaceRoot: '/tmp/project',
        state: 'ready',
        detail: 'Ready',
        port: 53021,
        pid: 12345,
        buildVersion: 'ILS-271.3588.0'
      },
      'lsp.getLastReferences': {
        symbolLabel: 'getReverseGeocoding',
        originPath: '/tmp/project/ReverseGeocodingApi.kt',
        originRelativePath: 'ReverseGeocodingApi.kt',
        originLine: 10,
        originCharacter: 16,
        kind: 'references',
        locations: [
          {
            path: '/tmp/project/AddressRepositoryImpl.kt',
            relativePath: 'AddressRepositoryImpl.kt',
            line: 42,
            character: 24,
            endLine: 42,
            endCharacter: 43,
            preview: 'reverseGeocodingApi.getReverseGeocoding(lat, lng)'
          }
        ]
      },
      'lsp.diagnostics': { files: [] }
    }
  })

  const panel = await mount(panelModule, { host })
  assert.equal(panel.errors.length, 0)
  assert.ok(panel.find({ text: /READY/ }))
  assert.ok(panel.find({ text: /getReverseGeocoding/ }))
  assert.ok(panel.find({ label: /AddressRepositoryImpl\.kt:43/ }))
  await panel.unmount()
})

test('symbols tab can toggle Find in text and display text matches', async () => {
  const requests: Array<{ query: string; includeText?: boolean }> = []
  const opened: unknown[] = []
  const host = mockHost({
    requests: {
      'lsp.status': {
        workspaceId: 'ws-1',
        workspaceName: 'MobileAppGDAndroid',
        workspaceRoot: '/tmp/project',
        state: 'ready',
        detail: 'Ready',
        port: 53021,
        pid: 12345,
        buildVersion: 'ILS-271.3588.0'
      },
      'lsp.getLastReferences': null,
      'lsp.diagnostics': { files: [] },
      'lsp.openLocation': (params) => {
        opened.push(params)
        return { opened: true }
      },
      'lsp.workspaceSymbols': (params) => {
        const input = params as { query: string; includeText?: boolean }
        requests.push({ query: input.query, includeText: input.includeText })
        if (!input.includeText) {
          return { symbols: [], indexing: false, textSearched: false }
        }
        return {
          symbols: [
            {
              name: 'ci.yml',
              kind: 1,
              path: '/tmp/project/.github/workflows/ci.yml',
              relativePath: '.github/workflows/ci.yml',
              line: 18,
              character: 19,
              endLine: 18,
              endCharacter: 32,
              source: 'text',
              preview: './gradlew test --write-locks'
            }
          ],
          indexing: false,
          textSearched: true
        }
      }
    }
  })

  const panel = await mount(panelModule, { host })
  assert.equal(panel.errors.length, 0)

  await panel.select({ type: 'Tabs' }, 'symbols')
  await panel.type({ label: 'Search Kotlin symbols' }, '--write-locks', { submit: true })

  assert.equal(requests.length, 1)
  assert.equal(requests[0].includeText, false)
  assert.ok(panel.find({ text: /No symbols found/ }))

  await panel.press({ text: 'Search in text instead' })

  assert.equal(requests.length, 2)
  assert.equal(requests[1].includeText, true)
  assert.ok(panel.find({ text: /Text matches/ }))
  assert.ok(panel.find({ label: /\.github\/workflows\/ci\.yml:19/ }))
  assert.ok(panel.find({ text: /\.\/gradlew test --write-locks/ }))
  await panel.press({ label: /\.github\/workflows\/ci\.yml:19/ })
  assert.deepEqual(opened, [{
    path: '/tmp/project/.github/workflows/ci.yml',
    line: 18,
    character: 19,
    focusEditor: true
  }])

  // Toggling Find in text off switches back to symbol-only search
  await panel.toggle({ label: 'Find in text' })
  assert.equal(requests.length, 3)
  assert.equal(requests[2].includeText, false)
  assert.ok(panel.find({ text: /No symbols found/ }))

  assert.equal(panel.errors.length, 0)
  await panel.unmount()
})

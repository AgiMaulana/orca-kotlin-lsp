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

import type { PanelCheck } from 'orca/testing'

const checks: PanelCheck[] = [
  {
    name: 'ready with references',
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
        originRelativePath: 'infrastructure/platform/ReverseGeocodingApi.kt',
        originLine: 10,
        originCharacter: 16,
        kind: 'references',
        locations: [
          {
            path: '/tmp/project/AddressRepositoryImpl.kt',
            relativePath: 'infrastructure/platform/AddressRepositoryImpl.kt',
            line: 42,
            character: 24,
            endLine: 42,
            endCharacter: 43,
            preview: 'val resp = reverseGeocodingApi.getReverseGeocoding(lat, lng)'
          }
        ]
      },
      'lsp.diagnostics': { files: [] }
    }
  }
]

export default checks

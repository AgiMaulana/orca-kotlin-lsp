import {
  atom,
  Badge,
  Button,
  Card,
  EmptyState,
  Heading,
  Input,
  List,
  ListItem,
  plugin,
  read,
  Row,
  Separator,
  set,
  Spinner,
  Stack,
  Tab,
  Tabs,
  Text,
  type PanelContext
} from 'orca'
import type {
  FileDiagnostics,
  LspStatusSnapshot,
  ReferencesSnapshot,
  SymbolItem
} from './protocol.ts'

const statusAtom = atom<LspStatusSnapshot>({
  workspaceId: null,
  workspaceName: null,
  workspaceRoot: null,
  state: 'idle',
  detail: 'Checking Kotlin LSP…',
  port: null,
  pid: null,
  buildVersion: null
})

const activeTab = atom<'references' | 'symbols' | 'diagnostics'>('activeTab', 'references', {
  persist: 'plugin'
})
const refsAtom = atom<ReferencesSnapshot | null>(null)
const symbolQuery = atom('symbolQuery', '', { persist: 'memory' })
const symbolsAtom = atom<SymbolItem[]>([])
const symbolsLoading = atom(false)
const diagnosticsAtom = atom<FileDiagnostics[]>([])

function statusTone(state: LspStatusSnapshot['state']): 'neutral' | 'accent' | 'success' | 'danger' {
  switch (state) {
    case 'ready':
      return 'success'
    case 'starting':
    case 'indexing':
      return 'accent'
    case 'error':
      return 'danger'
    default:
      return 'neutral'
  }
}

async function startLsp(): Promise<void> {
  try {
    const next = await plugin.request('lsp.start', {}, { timeoutMs: 60_000 })
    set(statusAtom, next)
  } catch (err) {
    set(statusAtom, {
      ...read(statusAtom),
      state: 'error',
      error: err instanceof Error ? err.message : String(err),
      detail: 'Failed to start'
    })
  }
}

async function restartLsp(): Promise<void> {
  try {
    const next = await plugin.request('lsp.restart', undefined, { timeoutMs: 60_000 })
    set(statusAtom, next)
  } catch (err) {
    set(statusAtom, {
      ...read(statusAtom),
      state: 'error',
      error: err instanceof Error ? err.message : String(err),
      detail: 'Failed to restart'
    })
  }
}

async function searchSymbols(query: string): Promise<void> {
  set(symbolQuery, query)
  const trimmed = query.trim()
  if (trimmed.length < 2) {
    set(symbolsAtom, [])
    return
  }
  set(symbolsLoading, true)
  try {
    const res = await plugin.request('lsp.workspaceSymbols', { query: trimmed, limit: 40 })
    set(symbolsAtom, res.symbols)
  } catch {
    set(symbolsAtom, [])
  } finally {
    set(symbolsLoading, false)
  }
}

async function openLocation(filePath: string, line: number, character: number): Promise<void> {
  await plugin.request('lsp.openLocation', { path: filePath, line, character })
}

async function refreshDiagnostics(): Promise<void> {
  try {
    const res = await plugin.request('lsp.diagnostics')
    set(diagnosticsAtom, res.files)
  } catch {
    // ignore
  }
}

let diagRefreshTimer: ReturnType<typeof setTimeout> | null = null

function scheduleDiagnosticsRefresh(): void {
  if (diagRefreshTimer) return
  diagRefreshTimer = setTimeout(() => {
    diagRefreshTimer = null
    void refreshDiagnostics()
  }, 500)
}

export function setup(ctx: PanelContext): void {
  ctx.subscriptions.push(
    plugin.on('lsp.statusChanged', (next) => set(statusAtom, next)),
    plugin.on('lsp.referencesUpdated', (next) => {
      set(refsAtom, next)
      set(activeTab, 'references')
    }),
    plugin.on('lsp.diagnosticsUpdated', () => {
      scheduleDiagnosticsRefresh()
    }),
    {
      dispose() {
        if (diagRefreshTimer) {
          clearTimeout(diagRefreshTimer)
          diagRefreshTimer = null
        }
      }
    }
  )

  void plugin.request('lsp.status').then((s) => set(statusAtom, s)).catch(() => {})
  void plugin.request('lsp.getLastReferences').then((r) => set(refsAtom, r)).catch(() => {})
  void refreshDiagnostics()
}

export default function KotlinLspPanel() {
  const status = read(statusAtom)
  const tab = read(activeTab)
  const refs = read(refsAtom)
  const query = read(symbolQuery)
  const symbols = read(symbolsAtom)
  const loadingSymbols = read(symbolsLoading)
  const diagFiles = read(diagnosticsAtom)
  const totalDiags = diagFiles.reduce((acc, f) => acc + f.diagnostics.length, 0)

  return (
    <Stack gap="md">
      <Card
        title={status.workspaceName ? `Kotlin LSP · ${status.workspaceName}` : 'Kotlin LSP'}
        description={status.error || status.detail}
      >
        <Stack gap="sm">
          <Row justify="between" align="center">
            <Row gap="xs" align="center">
              <Badge tone={statusTone(status.state)}>{status.state.toUpperCase()}</Badge>
              {status.port ? (
                <Text muted size="xs">
                  port {status.port} · {status.buildVersion || 'kotlin-lsp'}
                </Text>
              ) : null}
            </Row>
            <Row gap="xs">
              {status.state === 'idle' || status.state === 'error' ? (
                <Button size="xs" icon="play" onPress={startLsp}>
                  Start
                </Button>
              ) : (
                <Button size="xs" variant="outline" icon="refresh" onPress={restartLsp}>
                  Restart
                </Button>
              )}
            </Row>
          </Row>
          {status.state === 'starting' || status.state === 'indexing' ? (
            <Row gap="xs" align="center">
              <Spinner label="Indexing Kotlin workspace" />
              <Text muted size="xs">
                {status.detail}
              </Text>
            </Row>
          ) : null}
        </Stack>
      </Card>

      <Tabs
        label="Kotlin LSP Views"
        value={tab}
        onChange={(v) => set(activeTab, v as 'references' | 'symbols' | 'diagnostics')}
      >
        <Tab value="references" label="Usages" icon="search">
          <Stack gap="sm">
            {!refs ? (
              <EmptyState
                icon="search"
                title="No usages queried yet"
                description="Open a .kt file in the Kotlin LSP editor and press Shift+F12 (or click Usages / Callers)."
              />
            ) : (
              <Stack gap="xs">
                <Row justify="between" align="center">
                  <Heading level={3}>{refs.symbolLabel}</Heading>
                  <Badge tone="accent">{refs.locations.length}</Badge>
                </Row>
                <Text muted size="xs">
                  {refs.kind === 'callHierarchy'
                    ? `${refs.direction === 'outgoing' ? 'Outgoing callees' : 'Incoming callers'} of ${refs.originRelativePath}:${refs.originLine + 1}`
                    : `References from ${refs.originRelativePath}:${refs.originLine + 1}`}
                </Text>
                <Separator />
                {refs.locations.length === 0 ? (
                  <Text muted size="sm">
                    No usages found.
                  </Text>
                ) : (
                  <List label="Kotlin references">
                    {refs.locations.map((loc) => (
                      <ListItem
                        title={`${loc.relativePath}:${loc.line + 1}`}
                        description={loc.preview || `Line ${loc.line + 1}, Col ${loc.character + 1}`}
                        icon="file"
                        onPress={() => openLocation(loc.path, loc.line, loc.character)}
                      />
                    ))}
                  </List>
                )}
              </Stack>
            )}
          </Stack>
        </Tab>

        <Tab value="symbols" label="Symbols" icon="code">
          <Stack gap="sm">
            <Input
              label="Search Kotlin symbols"
              labelHidden
              type="search"
              value={query}
              placeholder="Search classes, interfaces, functions…"
              onChange={(val) => set(symbolQuery, val)}
              onSubmit={(val) => void searchSymbols(val)}
            />
            {loadingSymbols ? (
              <Row gap="xs" align="center">
                <Spinner label="Searching symbols" />
                <Text muted size="xs">
                  Searching workspace…
                </Text>
              </Row>
            ) : symbols.length === 0 ? (
              <EmptyState
                icon="code"
                title="Workspace symbol search"
                description="Type a Kotlin class or function name and press Enter."
              />
            ) : (
              <List label="Workspace symbols">
                {symbols.map((sym) => (
                  <ListItem
                    title={sym.name}
                    description={`${sym.relativePath}:${sym.line + 1}`}
                    icon="code"
                    onPress={() => openLocation(sym.path, sym.line, sym.character)}
                  />
                ))}
              </List>
            )}
          </Stack>
        </Tab>

        <Tab value="diagnostics" label={`Problems (${totalDiags})`} icon="warning">
          <Stack gap="sm">
            {diagFiles.length === 0 ? (
              <EmptyState
                icon="check"
                title="No Kotlin problems"
                description="Diagnostics reported by kotlin-lsp will appear here."
              />
            ) : (
              <List label="Kotlin diagnostics">
                {diagFiles.flatMap((file) =>
                  file.diagnostics.map((d) => (
                    <ListItem
                      title={`${file.relativePath}:${d.line + 1}`}
                      description={d.message}
                      icon={d.severity === 1 ? 'error' : 'warning'}
                      onPress={() => openLocation(file.path, d.line, d.character)}
                    />
                  ))
                )}
              </List>
            )}
          </Stack>
        </Tab>
      </Tabs>
    </Stack>
  )
}

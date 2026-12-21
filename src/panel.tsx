import {
  atom,
  Badge,
  Button,
  Card,
  Checkbox,
  Code,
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
const symbolIncludeText = atom('symbolIncludeText', false, { persist: 'plugin' })
const symbolsAtom = atom<SymbolItem[]>([])
const symbolsLoading = atom(false)
const symbolsSearched = atom(false)
const symbolsError = atom<string | null>(null)
const symbolsIndexing = atom(false)
const resultsQuery = atom('')
const diagnosticsAtom = atom<FileDiagnostics[]>([])
const openErrorAtom = atom<string | null>(null)

let symbolSearchTimer: ReturnType<typeof setTimeout> | null = null
let symbolSearchSeq = 0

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

async function searchSymbols(query: string, includeTextOverride?: boolean): Promise<void> {
  if (symbolSearchTimer) {
    clearTimeout(symbolSearchTimer)
    symbolSearchTimer = null
  }
  set(symbolQuery, query)
  const includeText = includeTextOverride ?? read(symbolIncludeText)
  const trimmed = query.trim()
  const seq = ++symbolSearchSeq
  if (trimmed.length < 2) {
    set(symbolsAtom, [])
    set(symbolsLoading, false)
    set(symbolsSearched, false)
    set(symbolsError, null)
    set(symbolsIndexing, false)
    return
  }
  set(symbolsLoading, true)
  set(symbolsError, null)
  try {
    const res = await plugin.request('lsp.workspaceSymbols', {
      query: trimmed,
      limit: 40,
      includeText
    })
    if (seq !== symbolSearchSeq) return
    set(symbolsAtom, res.symbols)
    set(resultsQuery, trimmed)
    set(symbolsIndexing, Boolean(res.indexing))
    set(symbolsSearched, true)
  } catch (err) {
    if (seq !== symbolSearchSeq) return
    set(symbolsAtom, [])
    set(symbolsError, err instanceof Error ? err.message : String(err))
    set(symbolsSearched, true)
  } finally {
    if (seq === symbolSearchSeq) {
      set(symbolsLoading, false)
    }
  }
}

function handleIncludeTextChange(next: boolean): void {
  set(symbolIncludeText, next)
  const currentQuery = read(symbolQuery)
  if (currentQuery.trim().length >= 2) {
    void searchSymbols(currentQuery, next)
  }
}

function handleSymbolQueryChange(query: string): void {
  set(symbolQuery, query)
  set(symbolsError, null)
  if (symbolSearchTimer) {
    clearTimeout(symbolSearchTimer)
    symbolSearchTimer = null
  }
  const trimmed = query.trim()
  if (trimmed.length < 2) {
    symbolSearchSeq++
    set(symbolsAtom, [])
    set(symbolsLoading, false)
    set(symbolsSearched, false)
    set(symbolsIndexing, false)
    return
  }
  symbolSearchTimer = setTimeout(() => {
    symbolSearchTimer = null
    void searchSymbols(query)
  }, 250)
}

async function openLocation(filePath: string, line: number, character: number): Promise<void> {
  set(openErrorAtom, null)
  try {
    const res = await plugin.request('lsp.openLocation', { path: filePath, line, character, focusEditor: true })
    if (!res.opened) {
      set(openErrorAtom, `Could not open ${filePath} in an Orca workspace.`)
    }
  } catch (err) {
    set(openErrorAtom, err instanceof Error ? err.message : String(err))
  }
}

function HighlightMatch({ text, query }: { text: string; query: string }) {
  const parts: Array<string | ReturnType<typeof Code>> = []
  const needle = query.toLowerCase()
  if (!needle) return <Text size="xs">{text}</Text>
  const lower = text.toLowerCase()
  let offset = 0
  for (let index = lower.indexOf(needle); index !== -1; index = lower.indexOf(needle, offset)) {
    if (index > offset) parts.push(text.slice(offset, index))
    parts.push(<Code key={index}>{text.slice(index, index + query.length)}</Code>)
    offset = index + query.length
  }
  if (offset < text.length) parts.push(text.slice(offset))
  return <Text size="xs">{parts}</Text>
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
    plugin.on('lsp.statusChanged', (next) => {
      const prev = read(statusAtom)
      set(statusAtom, next)
      const workspaceChanged = prev.workspaceRoot !== next.workspaceRoot
      const becameReady = prev.state !== 'ready' && next.state === 'ready'
      const currentQuery = read(symbolQuery).trim()
      if (workspaceChanged) {
        set(openErrorAtom, null)
        if (currentQuery.length >= 2 && next.workspaceRoot) {
          void searchSymbols(currentQuery)
        } else {
          set(symbolsAtom, [])
          set(symbolsSearched, false)
        }
      } else if (becameReady && currentQuery.length >= 2 && read(symbolsAtom).length === 0) {
        void searchSymbols(currentQuery)
      }
    }),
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
        if (symbolSearchTimer) {
          clearTimeout(symbolSearchTimer)
          symbolSearchTimer = null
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
  const includeText = read(symbolIncludeText)
  const symbols = read(symbolsAtom)
  const loadingSymbols = read(symbolsLoading)
  const hasSearchedSymbols = read(symbolsSearched)
  const symbolSearchError = read(symbolsError)
  const symbolSearchIndexing = read(symbolsIndexing)
  const diagFiles = read(diagnosticsAtom)
  const openError = read(openErrorAtom)
  const totalDiags = diagFiles.reduce((acc, f) => acc + f.diagnostics.length, 0)
  const symbolMatches = symbols.filter((s) => s.source !== 'text')
  const textMatches = symbols.filter((s) => s.source === 'text')
  const matchedFiles = new Set(textMatches.map((s) => s.path)).size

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

      {openError ? (
        <Text tone="danger" size="xs">
          {openError}
        </Text>
      ) : null}

      <Tabs
        label="Kotlin LSP Views"
        value={tab}
        onChange={(v) => {
          set(openErrorAtom, null)
          set(activeTab, v as 'references' | 'symbols' | 'diagnostics')
        }}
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
                    {refs.locations.map((loc, idx) => (
                      <ListItem
                        key={`${loc.path}:${loc.line}:${loc.character}:${idx}`}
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
              placeholder={
                includeText
                  ? 'Search symbols and file text…'
                  : 'Search classes, interfaces, functions…'
              }
              onChange={(val) => handleSymbolQueryChange(val)}
              onSubmit={(val) => void searchSymbols(val)}
            />
            <Row justify="between" align="center">
              <Checkbox
                label="Find in text"
                checked={includeText}
                onChange={handleIncludeTextChange}
              />
              {symbols.length > 0 ? (
                <Text muted size="xs">
                  {textMatches.length > 0
                    ? `${symbolMatches.length} ${symbolMatches.length === 1 ? 'symbol' : 'symbols'} · ${textMatches.length} text`
                    : `${symbolMatches.length} ${symbolMatches.length === 1 ? 'symbol' : 'symbols'}`}
                </Text>
              ) : null}
            </Row>
            {symbolSearchError ? (
              <Text tone="danger" size="xs">
                Search failed: {symbolSearchError}
              </Text>
            ) : null}
            {loadingSymbols ? (
              <Row gap="xs" align="center">
                <Spinner label="Searching symbols" />
                <Text muted size="xs">
                  {includeText ? 'Searching symbols and text…' : 'Searching workspace…'}
                </Text>
              </Row>
            ) : symbols.length === 0 ? (
              hasSearchedSymbols && query.trim().length >= 2 ? (
                <EmptyState
                  icon={includeText ? 'search' : 'code'}
                  title={includeText ? 'No matches found' : 'No symbols found'}
                  description={
                    includeText
                      ? `No symbols or file text matched "${query.trim()}".`
                      : symbolSearchIndexing
                        ? `No matches for "${query.trim()}" yet — Kotlin LSP is still indexing.`
                        : `No Kotlin symbols matched "${query.trim()}".`
                  }
                >
                  {!includeText ? (
                    <Button
                      size="xs"
                      variant="outline"
                      icon="search"
                      onPress={() => handleIncludeTextChange(true)}
                    >
                      Search in text instead
                    </Button>
                  ) : null}
                </EmptyState>
              ) : (
                <EmptyState
                  icon="code"
                  title="Workspace symbol search"
                  description={
                    includeText
                      ? 'Type at least 2 characters to search Kotlin symbols and text across workspace files.'
                      : 'Type at least 2 characters to search Kotlin classes, interfaces, and functions.'
                  }
                />
              )
            ) : (
              <Stack gap="sm">
                {symbolMatches.length > 0 ? (
                  <Stack gap="xs">
                    {textMatches.length > 0 ? (
                      <Row justify="between" align="center">
                        <Text muted size="xs" weight="medium">
                          Symbols
                        </Text>
                        <Badge tone="neutral">{symbolMatches.length}</Badge>
                      </Row>
                    ) : null}
                    <List label="Workspace symbols">
                      {symbolMatches.map((sym, idx) => (
                        <ListItem
                          key={`${sym.path}:${sym.line}:${sym.character}:${sym.name}:${idx}`}
                          title={sym.name}
                          description={`${sym.relativePath}:${sym.line + 1}`}
                          icon="code"
                          onPress={() => openLocation(sym.path, sym.line, sym.character)}
                        />
                      ))}
                    </List>
                  </Stack>
                ) : null}
                {textMatches.length > 0 ? (
                  <Stack gap="xs">
                    <Row justify="between" align="center">
                      <Text muted size="xs" weight="medium">
                        Text matches
                      </Text>
                          <Text muted size="xs">{`${textMatches.length} matches in ${matchedFiles} files`}</Text>
                    </Row>
                    <List label="Text matches">
                      {textMatches.map((match, idx) => (
                        <ListItem
                          key={`text:${match.path}:${match.line}:${match.character}:${idx}`}
                          title={`${match.relativePath}:${match.line + 1}`}
                          icon="file-text"
                          onPress={() => openLocation(match.path, match.line, match.character)}
                        >
                          <HighlightMatch text={match.preview || match.name} query={read(resultsQuery)} />
                        </ListItem>
                      ))}
                    </List>
                  </Stack>
                ) : null}
              </Stack>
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
                  file.diagnostics.map((d, idx) => (
                    <ListItem
                      key={`${file.path}:${d.line}:${d.character}:${idx}`}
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

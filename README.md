# Kotlin LSP for Orca

![Kotlin LSP for Orca](media/cover.png)

Built to help Android developers moving from Android Studio to [Orca](https://orca.dev) enjoy a **seamless, intuitive, and familiar** experience—bringing Android Studio-style Kotlin navigation, shortcuts, and diagnostics into Orca with zero friction.

Powered by JetBrains Kotlin Language Server (`kotlin-lsp`), this plugin combines:

1. **Custom `.kt` / `.kts` Editor** (offline CodeMirror 6) with **Cmd+Click** go-to-definition, **Find Usages**, **Incoming Callers**, **Implementations**, **Hover types/KDoc**, inline **Diagnostics**, and exact line-jump navigation.
2. **Sidebar Panel & Status Bar** for browsing usages/callers, searching workspace symbols, viewing diagnostics, and monitoring/restarting the LSP daemon.
3. **Bundled MCP Server (`mcp/server.mjs`)** registered via `contributes.mcpServers` so every AI agent launched in Orca automatically gets semantic Kotlin navigation tools — sharing the **exact same warm `kotlin-lsp --multi-client` daemon** per workspace.

## Prerequisites

- [JetBrains `kotlin-lsp`](https://github.com/Kotlin/kotlin-lsp):
  ```bash
  brew install JetBrains/utils/kotlin-lsp
  ```
  *(If an EAP build expires, run `brew upgrade --formula jetbrains/utils/kotlin-lsp`.)*
- A full JDK with `jlink` (e.g., OpenJDK 21 / 17 or Android Studio JBR) — auto-detected for Android Gradle Plugin's `JdkImageTransform`.

## Editor Shortcuts

| Action | Shortcut |
|---|---|
| Go to Definition | `Cmd+Click` (macOS) / `Ctrl+Click`, `F12`, or `Cmd+B` |
| Find Usages / References | `Shift+F12` or `Alt+F7` |
| Go to Implementations | `Cmd+Alt+B` |
| Incoming Call Hierarchy | `Ctrl+Alt+H` |
| Refactor This Menu | `Ctrl+T` (macOS) / `Ctrl+Alt+Shift+T` |
| Refactor: Rename… | `Shift+F6` or `F2` |
| Refactor: Safe Delete… | `Alt+Backspace` / `Alt+Delete` |

## Bundled MCP Tools (for Orca Agents)

- `kotlin_definition` — jump to symbol definition (1-based line/column)
- `kotlin_references` — find all semantic usages across the workspace
- `kotlin_implementations` — find interface/abstract implementations
- `kotlin_call_hierarchy` — inspect incoming callers or outgoing callees
- `kotlin_hover` — get inferred type signature and KDoc
- `kotlin_document_symbols` — list declarations in a file
- `kotlin_workspace_symbols` — search symbols across the workspace
- `kotlin_diagnostics` — read compiler errors and warnings
- `kotlin_lsp_status` — check shared daemon & indexing status

## Development & Loading in Orca

```bash
orca plugin validate . --json
orca plugin test . --json
orca plugin check . --json
orca plugin dev load .
```

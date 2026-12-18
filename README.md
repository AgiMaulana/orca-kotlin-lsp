# Kotlin LSP for Orca

[![Orca Plugin](https://img.shields.io/badge/Orca_Plugin-agimaulana%2Forca--kotlin--lsp-blue)](https://orca.dev/plugins/agimaulana/orca-kotlin-lsp)

![Kotlin LSP for Orca](media/cover.png)

Built to help Android developers moving from Android Studio to [Orca](https://orca.dev) enjoy a **seamless, intuitive, and familiar** experience—bringing Android Studio-style Kotlin navigation, shortcuts, and diagnostics into Orca with zero friction.

**Plugin Home Page:** [orca.dev/plugins/agimaulana/orca-kotlin-lsp](https://orca.dev/plugins/agimaulana/orca-kotlin-lsp)

Powered by JetBrains Kotlin Language Server (`kotlin-lsp`), this plugin combines:

1. **Custom `.kt` / `.kts` Editor** (offline CodeMirror 6) with **Cmd+Click** go-to-definition, **Find Usages**, **Incoming Callers**, **Implementations**, **Hover types/KDoc**, inline **Diagnostics**, and exact line-jump navigation.
2. **Sidebar Panel & Status Bar** for browsing usages/callers, searching workspace symbols, viewing diagnostics, and monitoring/restarting the LSP daemon.
3. **Bundled MCP Server (`mcp/server.mjs`)** registered via `contributes.mcpServers` so every AI agent launched in Orca automatically gets semantic Kotlin navigation tools — sharing the **exact same warm `kotlin-lsp --multi-client` daemon** per workspace.

## Installation

Install directly from the Orca Plugin Directory:
👉 **[https://orca.dev/plugins/agimaulana/orca-kotlin-lsp](https://orca.dev/plugins/agimaulana/orca-kotlin-lsp)**

Once installed and enabled in Orca, the custom Kotlin editor, sidebar panel, status bar item, and bundled `kotlin-lsp` MCP server are all activated automatically.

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

## MCP Server Setup & Tools

### Automatic Setup in Orca (Recommended)

**No manual configuration is required in Orca.** Because this plugin declares `kotlin-lsp` under `contributes.mcpServers` in `orca-plugin.json`, Orca automatically registers and activates the MCP server for agents as soon as the plugin is installed and enabled.

- You can view or manage it inside Orca under **Settings → MCP servers**.
- It automatically connects to (or starts on demand) the same shared `kotlin-lsp --multi-client` daemon per workspace as the editor, so agents reuse the warm Gradle/Kotlin index.

### Manual Setup (Optional — for External MCP Clients)

Because `mcp/server.mjs` is a standalone, zero-dependency stdio MCP server, you can also add it manually to external MCP clients (such as Claude Code, Cursor, or Codex) outside Orca:

```json
{
  "mcpServers": {
    "kotlin-lsp": {
      "command": "node",
      "args": ["/path/to/orca-kotlin-lsp/mcp/server.mjs"]
    }
  }
}
```

Optional environment variables for standalone/manual runs:

| Variable | Description |
|---|---|
| `KOTLIN_LSP_BIN` | Override path to the `kotlin-lsp` binary (auto-detected on `PATH` / Homebrew if unset) |
| `ORCA_KOTLIN_LSP_JDK` | Override full JDK home with `jlink` (falls back to `JAVA_HOME` / auto-detection) |
| `ORCA_KOTLIN_LSP_IDLE_TIMEOUT` | Daemon idle shutdown timeout (default: `10m`) |
| `ORCA_KOTLIN_LSP_CACHE` | Override shared daemon cache directory (default: `~/.cache/orca-kotlin-lsp`) |

### Available MCP Tools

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
